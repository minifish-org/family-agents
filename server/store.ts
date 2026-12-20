import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  randomUUID,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";

import { AppError } from "./validation.js";
import { ActorHost, transaction, type Delivery } from "./actor-host.js";
import type { Route, FamilyMail } from "./conversation.js";
import { ScheduleStore, familyTimeZone } from "./schedules.js";
import { CodexStore } from "./codex-store.js";
import { prepareCodexMigration, finishCodexMigration } from "./codex-migration.js";

const schemaVersion = 10;

export interface Person {
  id: string;
  matrix_id: string;
  display_name: string;
}
export interface Agent {
  id: string;
  person_id: string;
  matrix_id: string;
  display_name: string;
  avatar: string | null;
  instructions: string;
  status: string;
  error: string | null;
  version: number;
  desired: number;
}
export type Transport = Readonly<{
  state: "running" | "reconnecting" | "error" | "stopped";
  error: string | null;
}>;

export interface Settings {
  version: number;
  homeserver: string;
  model: string;
  thinking_level: string;
}

export type Incoming = { mail: Delivery<FamilyMail, "agent">; event_id: string; room_id: string; payload: string };

export class Store {
  db: DatabaseSync;
  private key: Buffer;
  readonly host: ActorHost<FamilyMail>;
  private transport?: ReadonlyMap<string, Transport>;
  private deliveryErrors?: ReadonlyMap<string, string>;
  readonly schedules: ScheduleStore;
  readonly codex: CodexStore;

  constructor(public dir: string, readonly now: () => number = Date.now) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.db = new DatabaseSync(join(dir, "application.sqlite"));
    try {
      chmodSync(join(dir, "application.sqlite"), 0o600);
      const version = Number(this.db.prepare("PRAGMA user_version").get()!.user_version);
      if (version > schemaVersion) throw new Error("This database requires a newer version of Family Agents.");
      this.key = this.credentialKey();
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
      const importCodex = version < 8 ? prepareCodexMigration(this) : undefined;
      const migrated = this.transaction(() => {
        this.schema();
        const codex = new CodexStore(this);
        // Never import old files with a different key from the one protecting this database.
        const sample = this.db.prepare(`SELECT agent_id AS context,secret FROM credentials
          UNION ALL SELECT 'mailbox:' || person_id,mailbox FROM gmail_connections
          UNION ALL SELECT 'codex:' || method,secret FROM codex_connections LIMIT 1`).get();
        if (sample) {
          try { this.decryptBytes(String(sample.context), sample.secret as Uint8Array); }
          catch { throw new Error("Cannot decrypt saved credentials. Restore the matching credentials.key and database."); }
        }
        importCodex?.(codex);
        if (version < 10) codex.markSharedThreads();
        const host = new ActorHost<FamilyMail>(this.db, now);
        const schedules = new ScheduleStore(this.db, {
          now, defaultTimeZone: familyTimeZone(), toolBinding: (scope) => this.gmailBinding(scope),
        }, host);
        if (version === 0) this.migrateMessages(host);
        if (version < schemaVersion) this.db.exec(`PRAGMA user_version=${schemaVersion}`);
        return { host, schedules, codex };
      });
      this.host = migrated.host;
      this.schedules = migrated.schedules;
      this.codex = migrated.codex;
      finishCodexMigration(this);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private credentialKey() {
    const path = join(this.dir, "credentials.key");
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) {
      for (const table of ["credentials", "gmail_connections", "codex_connections"]) {
        if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) &&
            this.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
          throw new Error("Restore the matching credentials.key before opening this database.");
      }
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
    } else if (!info.isFile() || info.nlink !== 1 || info.size !== 32) {
      throw new Error("Invalid credentials.key. Restore the matching key from backup.");
    }
    chmodSync(path, 0o600);
    return readFileSync(path);
  }

  private schema() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY,matrix_id TEXT UNIQUE NOT NULL,display_name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,person_id TEXT NOT NULL REFERENCES people(id),matrix_id TEXT UNIQUE NOT NULL,display_name TEXT NOT NULL,avatar TEXT,instructions TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Stopped',error TEXT,version INTEGER NOT NULL DEFAULT 1,desired INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS credentials(agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS gmail_connections(
        person_id TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
        agent_id TEXT UNIQUE NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        homeserver TEXT NOT NULL,agent_matrix_id TEXT NOT NULL,owner_matrix_id TEXT NOT NULL,room_id TEXT NOT NULL,
        binding TEXT UNIQUE NOT NULL,mailbox BLOB NOT NULL,secret BLOB);
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,homeserver TEXT NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,thinking_level TEXT NOT NULL);
      INSERT OR IGNORE INTO settings(id,version,homeserver,provider,model,thinking_level) VALUES(1,1,'','codex','','');
      CREATE TABLE IF NOT EXISTS inbox(agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,event_id TEXT NOT NULL,room_id TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',created INTEGER NOT NULL,PRIMARY KEY(agent_id,event_id));
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,room_id TEXT NOT NULL,payload TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS matrix_resets(agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE);
      UPDATE agents SET status='Stopped',error=NULL;
      UPDATE inbox SET state='interrupted' WHERE state='running';`);
    // Keep previous defaults on disk. A Pi installation must explicitly select a Codex model.
    const saved = this.db.prepare("SELECT * FROM settings WHERE id=1").get()!;
    if (saved.runtime === "pi" || saved.provider !== "codex") {
      this.db.exec(`CREATE TABLE IF NOT EXISTS runtime_defaults(
          runtime TEXT PRIMARY KEY,provider TEXT NOT NULL,model TEXT NOT NULL,thinking_level TEXT NOT NULL);
          INSERT OR IGNORE INTO runtime_defaults SELECT 'pi',provider,model,thinking_level FROM settings WHERE id=1;
          UPDATE settings SET version=version+1,provider='codex',model='',thinking_level=''
            ${"runtime" in saved ? ",runtime='codex'" : ""} WHERE id=1;`);
    }
  }

  private migrateMessages(host: ActorHost<FamilyMail>) {
    // Pre-actor rows use the installation's current identity. Keep payloads and transaction IDs byte-for-byte.
    for (const [actor, table, key, pending] of [
      ["agent", "inbox", "event_id", "state='queued'"],
      ["matrix", "outbox", "id", "sent=0"],
    ] as const) {
      for (const row of this.db.prepare(`SELECT agent_id,room_id,${key} AS key FROM ${table}
        WHERE ${pending} ORDER BY created,rowid`).iterate()) {
        const route = this.scope(String(row.agent_id), String(row.room_id));
        host.send(actor, route.agent_id, String(row.key), route);
      }
    }
  }

  transaction<T>(fn: () => T): T {
    return transaction(this.db, fn);
  }
  people() {
    return this.db
      .prepare("SELECT * FROM people ORDER BY rowid")
      .all() as unknown as Person[];
  }
  person(id: string) {
    const p = this.db
      .prepare("SELECT * FROM people WHERE id=?")
      .get(id) as unknown as Person;
    if (!p) throw new AppError(404, "Person not found.");
    return p;
  }
  addPerson(mxid: string, name: string) {
    const p = { id: randomUUID(), matrix_id: mxid, display_name: name };
    this.db
      .prepare("INSERT INTO people VALUES(?,?,?)")
      .run(p.id, p.matrix_id, p.display_name);
    return p;
  }
  /** Matrix owns both live maps. Reading panel health must never change the stored runtime diagnosis. */
  observeMatrix(transport: ReadonlyMap<string, Transport>, deliveryErrors: ReadonlyMap<string, string>) {
    this.transport = transport;
    this.deliveryErrors = deliveryErrors;
  }

  private project(agent: Agent): Agent {
    if (!agent.desired) return { ...agent, status: "Stopped", error: null };
    const transport = this.transport?.get(agent.id);
    if (this.transport && !transport && agent.status === "Running") return { ...agent, status: "Stopped" };
    if (transport && transport.state !== "running")
      return { ...agent, status: transport.state === "error" ? "Error" : "Stopped", error: transport.error ?? agent.error };
    const delivery = this.deliveryErrors?.get(agent.id);
    if (delivery && agent.status !== "Error")
      return { ...agent, status: "Error", error: `Reply delivery pending: ${delivery}` };
    return agent;
  }

  agents(person?: string) {
    const rows = (person
      ? this.db
          .prepare("SELECT * FROM agents WHERE person_id=? ORDER BY rowid")
          .all(person)
      : this.db
          .prepare("SELECT * FROM agents ORDER BY rowid")
          .all()) as unknown as Agent[];
    return rows.map((agent) => this.project(agent));
  }
  agent(id: string) {
    const a = this.db
      .prepare("SELECT * FROM agents WHERE id=?")
      .get(id) as unknown as Agent;
    if (!a) throw new AppError(404, "Agent not found.");
    return this.project(a);
  }
  checkVersion(id: string, version: unknown) {
    const a = this.agent(id);
    if (a.version !== version)
      throw new AppError(
        409,
        "This Agent changed. Reload before saving.",
      );
    return a;
  }
  password(id: string): string {
    const row = this.db
      .prepare("SELECT secret FROM credentials WHERE agent_id=?")
      .get(id) as { secret: Uint8Array } | undefined;
    return row ? this.decrypt(id, row.secret) : "";
  }
  decrypt(id: string, secret: Uint8Array) {
    return this.decryptBytes(id, secret).toString();
  }
  decryptBytes(id: string, secret: Uint8Array) {
    const b = Buffer.from(secret);
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAAD(Buffer.from(id));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]);
  }
  encrypt(id: string, value: string | Buffer) {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, nonce);
    c.setAAD(Buffer.from(id));
    return Buffer.concat([
      nonce,
      c.update(value),
      c.final(),
      c.getAuthTag(),
    ]);
  }
  setPassword(id: string, password: string) {
    this.db
      .prepare(
        "INSERT INTO credentials VALUES(?,?) ON CONFLICT(agent_id) DO UPDATE SET secret=excluded.secret",
      )
      .run(id, this.encrypt(id, password));
  }
  gmailBinding(route: Route) {
    const row = this.db.prepare(`SELECT g.binding FROM gmail_connections g JOIN agents a
      ON a.id=g.agent_id AND a.person_id=g.person_id JOIN people p ON p.id=g.person_id JOIN settings s ON s.id=1
      WHERE a.id=? AND a.desired=1 AND g.secret IS NOT NULL AND g.room_id=?
      AND g.homeserver=s.homeserver AND g.homeserver=? AND g.agent_matrix_id=a.matrix_id AND g.agent_matrix_id=?
      AND g.owner_matrix_id=p.matrix_id AND g.owner_matrix_id=?`)
      .get(route.agent_id, route.room_id, route.homeserver, route.agent_matrix_id, route.owner_matrix_id);
    return row?.binding as string | undefined;
  }
  runtimeStatus(id: string, status: string, error: string | null = null) {
    this.db
      .prepare("UPDATE agents SET status=?,error=? WHERE id=?")
      .run(status, error, id);
  }
  settings() {
    return this.db.prepare("SELECT version,homeserver,model,thinking_level FROM settings WHERE id=1").get() as unknown as Settings;
  }
  saveSettings(s: Settings) {
    const result = this.db.prepare(
      "UPDATE settings SET version=version+1,homeserver=?,provider='codex',model=?,thinking_level=? WHERE id=1 AND version=?",
    ).run(s.homeserver, s.model, s.thinking_level, s.version);
    if (!result.changes)
      throw new AppError(409, "Settings changed in another browser. Reload before saving.");
    return this.settings();
  }
  scope(id: string, room_id: string): Route {
    const row = this.db.prepare(`SELECT s.homeserver, a.matrix_id AS agent_matrix_id, p.matrix_id AS owner_matrix_id
      FROM agents a JOIN people p ON p.id=a.person_id JOIN settings s ON s.id=1 WHERE a.id=?`).get(id);
    if (!row) throw new AppError(404, "Agent not found.");
    return { agent_id: id, room_id, ...row } as Route;
  }

  current(route: Route): boolean {
    return !!this.db.prepare(`SELECT 1 FROM agents a JOIN people p ON p.id=a.person_id JOIN settings s ON s.id=1
      WHERE a.id=? AND a.desired=1 AND s.homeserver=? AND a.matrix_id=? AND p.matrix_id=?`)
      .get(route.agent_id, route.homeserver, route.agent_matrix_id, route.owner_matrix_id);
  }

  retireMail(id: string) {
    this.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO matrix_resets VALUES(?)").run(id);
      this.host.stop("agent", id);
      this.host.stop("matrix", id);
      this.db.prepare("DELETE FROM inbox WHERE agent_id=?").run(id);
      this.db.prepare("DELETE FROM outbox WHERE agent_id=?").run(id);
    });
  }

  enqueue(id: string, event: string, room: string, payload: unknown, state: "queued" | "rejected" | "done" = "queued") {
    return this.transaction(() => {
      const result = this.db.prepare("INSERT OR IGNORE INTO inbox VALUES(?,?,?,?,?,?)")
        .run(id, event, room, JSON.stringify(payload), state, this.now());
      if (result.changes && state === "queued") this.host.send("agent", id, event, this.scope(id, room));
      return !!result.changes;
    });
  }

  threadSource(route: Route, event: string) {
    return this.db.prepare(`SELECT json_extract(payload, '$.thread_root_id') AS root,
      json_extract(payload, '$.thread_root_body') AS body FROM inbox WHERE agent_id=? AND room_id=? AND event_id=?`)
      .get(route.agent_id, route.room_id, event);
  }

  incoming(mail: Incoming["mail"]): Incoming | undefined {
    const row = this.db.prepare("SELECT room_id,payload FROM inbox WHERE agent_id=? AND event_id=? AND state='queued'")
      .get(mail.target, mail.key);
    if (row) return { mail, event_id: mail.key, room_id: String(row.room_id), payload: String(row.payload) };
  }

  pending(id: string) {
    return this.host.ready("agent", id).map((mail) => this.incoming(mail)!);
  }

  claim(mail: Incoming["mail"], state: "running" | "done" | "obsolete" | "rejected" = "running") {
    return this.host.receive(mail, () => {
      const row = this.db.prepare("UPDATE inbox SET state=? WHERE agent_id=? AND event_id=? AND state='queued'")
        .run(state, mail.target, mail.key);
      if (!row.changes) throw new Error("The owner event is no longer queued.");
      return true;
    });
  }

  finish(id: string, event: string, state: "done" | "failed" | "obsolete" | "interrupted") {
    const row = this.db.prepare("UPDATE inbox SET state=? WHERE agent_id=? AND event_id=? AND state='running'")
      .run(state, id, event);
    if (!row.changes) throw new Error("The owner event is no longer active.");
  }

  addOutbox(id: string, room: string, payload: unknown, txn: string = randomUUID()) {
    return this.transaction(() => {
      this.db.prepare("INSERT INTO outbox VALUES(?,?,?,?,0,?)")
        .run(txn, id, room, JSON.stringify(payload), this.now());
      this.host.send("matrix", id, txn, this.scope(id, room));
      return txn;
    });
  }

  outbox(id: string, limit = -1) {
    return this.host.ready("matrix", id, limit).map((mail) => {
      const row = this.db.prepare("SELECT room_id,payload FROM outbox WHERE agent_id=? AND id=? AND sent=0")
        .get(id, mail.key)!;
      return { mail, id: mail.key, room_id: String(row.room_id), payload: String(row.payload) };
    });
  }

  sent(mail: Delivery<FamilyMail, "matrix">, proposal = false) {
    this.host.receive(mail, () => {
      this.db.prepare("UPDATE outbox SET sent=1 WHERE agent_id=? AND id=?").run(mail.target, mail.key);
      // A message already in the inbox when the proposal was delivered cannot approve it.
      if (proposal) this.db.prepare(`UPDATE outbox SET payload=json_set(payload,'$.instruction_proposal.delivered',1)
        WHERE agent_id=? AND id=? AND json_extract(payload,'$.instruction_proposal.event')=(
          SELECT i.event_id FROM inbox i WHERE i.agent_id=outbox.agent_id AND i.room_id=outbox.room_id
            AND json_extract(i.payload,'$.thread_root_id') IS json_extract(outbox.payload,'$.thread_root_id')
          ORDER BY i.rowid DESC LIMIT 1)`).run(mail.target, mail.key);
    });
  }
  close() {
    this.db.close();
  }
}
