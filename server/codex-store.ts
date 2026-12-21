import { createHash } from "node:crypto";
import type { Delivery } from "./actor-host.js";
import type { FamilyMail } from "./conversation.js";
import type { Store } from "./store.js";
import type { RuntimeAgent } from "./runtime.js";
import { AppError } from "./validation.js";

export type CodexAuthMethod = "siwc" | "codex" | "apiKey";
export type NativeMethod = Exclude<CodexAuthMethod, "siwc">;
export type CodexAccount = { type: string; email?: string | null; planType?: string };
type Conversation = Pick<RuntimeAgent, "id" | "conversationId">;

// Matrix keys hash a JSON route array. This fixed key is outside that namespace.
export const memoryConversationId = createHash("sha256").update("codex:memory").digest("hex");
export type MemoryWake = Delivery<FamilyMail, "codex">;
export const memoryIdleHours = 1;
const hour = 60 * 60_000;
const cooldown = 6 * hour;

/** Only the Host's bindings and credentials live here. Codex owns the actual conversations. */
export class CodexStore {
  constructor(private readonly store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS codex_auth(
        id INTEGER PRIMARY KEY CHECK(id=1), host_id TEXT NOT NULL,
        selected TEXT CHECK(selected IN ('siwc','codex','apiKey')));
      CREATE TABLE IF NOT EXISTS codex_connections(
        method TEXT PRIMARY KEY NOT NULL CHECK(method IN ('siwc','codex','apiKey')),
        secret BLOB NOT NULL, account BLOB);
      CREATE TABLE IF NOT EXISTS codex_threads(
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL CHECK(conversation_id='' OR
          (length(conversation_id)=64 AND conversation_id NOT GLOB '*[^0-9a-f]*')),
        thread_id TEXT UNIQUE NOT NULL CHECK(length(thread_id)>0),
        submitted INTEGER NOT NULL CHECK(submitted IN (0,1)), PRIMARY KEY(agent_id,conversation_id));`);
  }

  get hostId() {
    return this.store.db.prepare("SELECT host_id FROM codex_auth WHERE id=1").get()!.host_id as string;
  }

  get selected() {
    return this.store.db.prepare("SELECT selected FROM codex_auth WHERE id=1").get()!.selected as CodexAuthMethod | null;
  }

  select(method: CodexAuthMethod, account?: CodexAccount) {
    this.store.transaction(() => {
      if (account && method !== "siwc") this.setAccount(method, account);
      this.store.db.prepare("UPDATE codex_auth SET selected=? WHERE id=1").run(method);
    });
  }

  configured(method: NativeMethod) {
    return !!this.store.db.prepare("SELECT 1 FROM codex_connections WHERE method=?").get(method);
  }

  credential(method: CodexAuthMethod) {
    const row = this.store.db.prepare("SELECT secret FROM codex_connections WHERE method=?").get(method);
    if (!row) return;
    try { return this.store.decryptBytes(`codex:${method}`, row.secret as Uint8Array); }
    catch { throw new AppError(503, "Cannot decrypt the saved Codex connection. Restore the matching credentials.key and database."); }
  }

  saveCredential(method: CodexAuthMethod, bytes: Buffer | string | undefined) {
    if (bytes === undefined) {
      this.store.db.prepare("DELETE FROM codex_connections WHERE method=?").run(method);
      return;
    }
    this.store.db.prepare(`INSERT INTO codex_connections(method,secret) VALUES(?,?)
      ON CONFLICT(method) DO UPDATE SET secret=excluded.secret`)
      .run(method, this.store.encrypt(`codex:${method}`, bytes));
  }

  connection(method: NativeMethod): { configured: boolean; account?: CodexAccount } {
    const row = this.store.db.prepare("SELECT account FROM codex_connections WHERE method=?").get(method);
    if (!row?.account) return { configured: !!row };
    const value = this.store.decrypt(`codex:account:${method}`, row.account as Uint8Array);
    return { configured: true, account: JSON.parse(value) };
  }

  setAccount(method: NativeMethod, { type, email, planType }: CodexAccount) {
    if (type !== (method === "codex" ? "chatgpt" : "apiKey") || (email != null && typeof email !== "string") ||
        (planType !== undefined && typeof planType !== "string")) throw new AppError(400, "Invalid Codex account details.");
    const value = JSON.stringify({ type, email, planType });
    if (JSON.stringify(this.connection(method).account) === value) return;
    this.store.db.prepare("UPDATE codex_connections SET account=? WHERE method=?")
      .run(this.store.encrypt(`codex:account:${method}`, value), method);
  }

  thread({ id, conversationId = "" }: Conversation) {
    const row = this.store.db.prepare("SELECT thread_id,submitted FROM codex_threads WHERE agent_id=? AND conversation_id=?")
      .get(id, conversationId);
    if (row) return { threadId: String(row.thread_id), submitted: !!row.submitted };
  }

  isConversation(threadId: string) {
    return !!this.store.db.prepare("SELECT 1 FROM codex_threads WHERE thread_id=?").get(threadId);
  }

  /** Coalesce conversation activity without shortening a previous trigger's cooldown. */
  scheduleMemory(id: string, source: "turn" | "resume" | "restore" = "turn") {
    const { db, host } = this.store;
    this.store.transaction(() => {
      const pending = db.prepare(`SELECT at, json_extract(body,'$.activityAt') AS activity FROM actor_messages
        WHERE actor='codex' AND target=? AND key='memory'`).get(id);
      const now = this.store.now(), earliest = now + memoryIdleHours * hour;
      let activityAt = now;
      if (source !== "turn") {
        if (pending) {
          // Native resume appends thread_settings_applied and restarts the
          // idle clock. It does not count as new conversation content.
          if (source !== "resume" || pending.activity === null || Number(pending.at) >= earliest) return;
          activityAt = Number(pending.activity);
        } else if (this.thread({ id, conversationId: memoryConversationId }) ||
            !db.prepare("SELECT 1 FROM codex_threads WHERE agent_id=? AND submitted=1 LIMIT 1").get(id)) return;
      }
      if (pending) db.prepare("DELETE FROM actor_messages WHERE actor='codex' AND target=? AND key='memory'").run(id);
      host.sendAt("codex", id, "memory", { activityAt }, Math.max(earliest, Number(pending?.at ?? 0)));
    });
  }

  claimMemory(wake: MemoryWake) {
    if (wake.key !== "memory") return;
    return this.store.host.receive(wake, (message) => {
      if ("cooldownFor" in message) return;
      // Reserve the interval before submission. A crash or failed turn cannot
      // turn this marker into another model request.
      this.store.host.sendAt("codex", wake.target, "memory", { cooldownFor: wake.seq }, this.store.now() + cooldown);
      return message;
    });
  }

  /** Extraction can precede the next eligible consolidation. Allow one later pass. */
  memoryTriggered(wake: MemoryWake, activity: { activityAt: number }) {
    if (this.store.now() >= activity.activityAt + cooldown) return;
    this.store.transaction(() => {
      const marker = this.store.db.prepare(`DELETE FROM actor_messages WHERE actor='codex' AND target=? AND key='memory'
        AND json_extract(body,'$.cooldownFor')=? RETURNING at`).get(wake.target, wake.seq);
      if (marker) this.store.host.sendAt("codex", wake.target, "memory", activity, Number(marker.at));
    });
  }

  /** Mark only submitted pre-upgrade threads. Missing Agent history must never fall back to an old copy. */
  markSharedThreads() {
    if (!this.store.db.prepare("SELECT 1 FROM codex_threads WHERE submitted=1 LIMIT 1").get()) return;
    this.store.db.exec(`CREATE TABLE codex_shared_threads(
      thread_id TEXT PRIMARY KEY NOT NULL REFERENCES codex_threads(thread_id) ON DELETE CASCADE);
      INSERT INTO codex_shared_threads SELECT thread_id FROM codex_threads WHERE submitted=1`);
  }

  sharedThread({ id, conversationId = "" }: Conversation) {
    if (!this.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='codex_shared_threads'").get()) return;
    return this.store.db.prepare(`SELECT thread_id FROM codex_threads JOIN codex_shared_threads USING(thread_id)
      WHERE agent_id=? AND conversation_id=? AND submitted=1`).get(id, conversationId)?.thread_id as string | undefined;
  }

  finishThreadImport(agent: Conversation, threadId: string, resumedId = threadId) {
    this.store.transaction(() => {
      if (this.sharedThread(agent) !== threadId) throw new AppError(409, "The saved Codex conversation changed during transfer.");
      this.store.db.prepare("DELETE FROM codex_shared_threads WHERE thread_id=?").run(threadId);
      if (!this.store.db.prepare("SELECT 1 FROM codex_shared_threads LIMIT 1").get())
        this.store.db.exec("DROP TABLE codex_shared_threads");
      if (resumedId !== threadId) this.saveThread(agent, resumedId, true);
    });
  }

  saveThread({ id, conversationId = "" }: Conversation, threadId: string, submitted: boolean) {
    this.store.db.prepare(`INSERT INTO codex_threads(agent_id,conversation_id,thread_id,submitted) VALUES(?,?,?,?)
      ON CONFLICT(agent_id,conversation_id) DO UPDATE SET thread_id=excluded.thread_id,submitted=excluded.submitted`)
      .run(id, conversationId, threadId, +submitted);
  }
}
