import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import {
  randomUUID,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

import { AppError } from "./validation.js";
import { ActorHost, transaction, type Delivery } from "./actor-host.js";
import type { Route, FamilyMail } from "./conversation.js";
import { ScheduleStore, familyTimeZone } from "./schedules.js";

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
  readonly schedules: ScheduleStore;

  constructor(public dir: string, readonly now: () => number = Date.now) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const keyPath = join(dir, "credentials.key");
    if (!existsSync(keyPath))
      writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: "wx" });
    this.key = readFileSync(keyPath);
    chmodSync(keyPath, 0o600);
    this.db = new DatabaseSync(join(dir, "application.sqlite"));
    chmodSync(join(dir, "application.sqlite"), 0o600);
    try {
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
      const migrated = this.transaction(() => {
        const version = Number(this.db.prepare("PRAGMA user_version").get()!.user_version);
        if (version > 1) throw new Error("This database requires a newer version of Family Agents.");
        this.schema();
        const host = new ActorHost<FamilyMail>(this.db, now);
        const schedules = new ScheduleStore(this.db, { now, defaultTimeZone: familyTimeZone() }, host);
        if (version === 0) {
          this.migrateMessages(host);
          this.db.exec("PRAGMA user_version=1");
        }
        return { host, schedules };
      });
      this.host = migrated.host;
      this.schedules = migrated.schedules;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private schema() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY,matrix_id TEXT UNIQUE NOT NULL,display_name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,person_id TEXT NOT NULL REFERENCES people(id),matrix_id TEXT UNIQUE NOT NULL,display_name TEXT NOT NULL,avatar TEXT,instructions TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Stopped',error TEXT,version INTEGER NOT NULL DEFAULT 1,desired INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS credentials(agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,secret BLOB NOT NULL);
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
  agents(person?: string) {
    return (person
      ? this.db
          .prepare("SELECT * FROM agents WHERE person_id=? ORDER BY rowid")
          .all(person)
      : this.db
          .prepare("SELECT * FROM agents ORDER BY rowid")
          .all()) as unknown as Agent[];
  }
  agent(id: string) {
    const a = this.db
      .prepare("SELECT * FROM agents WHERE id=?")
      .get(id) as unknown as Agent;
    if (!a) throw new AppError(404, "Agent not found.");
    return a;
  }
  checkVersion(id: string, version: unknown) {
    const a = this.agent(id);
    if (a.version !== version)
      throw new AppError(
        409,
        "This Agent changed in another browser. Reload before saving.",
      );
    return a;
  }
  password(id: string): string {
    const row = this.db
      .prepare("SELECT secret FROM credentials WHERE agent_id=?")
      .get(id) as { secret: Uint8Array } | undefined;
    if (!row) return "";
    const b = Buffer.from(row.secret);
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAAD(Buffer.from(id));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString();
  }
  setPassword(id: string, password: string) {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, nonce);
    c.setAAD(Buffer.from(id));
    const data = Buffer.concat([
      nonce,
      c.update(password),
      c.final(),
      c.getAuthTag(),
    ]);
    this.db
      .prepare(
        "INSERT INTO credentials VALUES(?,?) ON CONFLICT(agent_id) DO UPDATE SET secret=excluded.secret",
      )
      .run(id, data);
  }
  status(id: string, status: string, error: string | null = null) {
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

  isolate(id: string) {
    this.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO matrix_resets VALUES(?)").run(id);
      this.schedules.cancelAgent(id);
      this.host.stop("agent", id);
      this.host.stop("matrix", id);
      this.db.prepare("DELETE FROM inbox WHERE agent_id=?").run(id);
      this.db.prepare("DELETE FROM outbox WHERE agent_id=?").run(id);
    });
  }

  enqueue(id: string, event: string, room: string, payload: unknown, state: "queued" | "rejected" = "queued") {
    return this.transaction(() => {
      const result = this.db.prepare("INSERT OR IGNORE INTO inbox VALUES(?,?,?,?,?,?)")
        .run(id, event, room, JSON.stringify(payload), state, this.now());
      if (result.changes && state === "queued") this.host.send("agent", id, event, this.scope(id, room));
      return !!result.changes;
    });
  }

  incoming(mail: Incoming["mail"]): Incoming | undefined {
    const row = this.db.prepare("SELECT room_id,payload FROM inbox WHERE agent_id=? AND event_id=? AND state='queued'")
      .get(mail.target, mail.key);
    if (row) return { mail, event_id: mail.key, room_id: String(row.room_id), payload: String(row.payload) };
  }

  pending(id: string) {
    return this.host.ready("agent", id).map((mail) => this.incoming(mail)!);
  }

  claim(mail: Incoming["mail"], state: "running" | "done" | "obsolete" = "running") {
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

  sent(mail: Delivery<FamilyMail, "matrix">) {
    this.host.receive(mail, () => {
      this.db.prepare("UPDATE outbox SET sent=1 WHERE agent_id=? AND id=?").run(mail.target, mail.key);
    });
  }
  close() {
    this.db.close();
  }
}
