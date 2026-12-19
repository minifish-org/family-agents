import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readChatGptState, validHostId } from "./chatgpt-auth.js";
import { nativeMethod } from "./codex-auth-state.js";
import type { CodexAccount, CodexAuthMethod, CodexStore, NativeMethod } from "./codex-store.js";
import type { Store } from "./store.js";

const agentId = /^[a-zA-Z0-9_-]+$/;
const conversationId = /^[0-9a-f]{64}$/;
const fingerprint = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

// Do not follow a link through an Agent directory, a mapping or a credential file.
function legacyPath(dir: string, relative: string, directory = false) {
  let path = dir;
  const parts = ["codex", ...relative.split("/")];
  for (const [index, part] of parts.entries()) {
    if (!/^[a-zA-Z0-9_-]+(?:\.json)?$/.test(part)) throw new Error();
    path = join(path, part);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (process.getuid && info.uid !== process.getuid()) throw new Error();
    if (directory || index < parts.length - 1) {
      if (!info.isDirectory()) throw new Error();
    } else if (!info.isFile() || info.nlink !== 1) throw new Error();
  }
  return path;
}

/** Stage all reads before the schema transaction. No native history or device store is opened. */
export function prepareCodexMigration(store: Store) {
  const files = new Map<string, Buffer>();
  const read = (relative: string) => {
    const path = legacyPath(store.dir, relative);
    if (!path) return;
    const bytes = readFileSync(path);
    files.set(relative, fingerprint(bytes));
    return bytes;
  };
  const threads: { id: string; conversationId?: string; threadId: string; submitted: boolean }[] = [];
  const loadThread = (id: string, conversationId?: string) => {
    const bytes = read(`agents/${id}/${conversationId ? `threads/${conversationId}/` : ""}thread.json`);
    if (!bytes) return;
    const value = JSON.parse(bytes.toString());
    if (value.version !== 1 || value.conversationId !== conversationId || typeof value.threadId !== "string" ||
      !value.threadId || (value.submitted !== undefined && typeof value.submitted !== "boolean")) throw new Error();
    threads.push({ id, conversationId, threadId: value.threadId, submitted: value.submitted !== false });
  };

  let hostId: string, selected: CodexAuthMethod | null = null;
  let accounts: Partial<Record<NativeMethod, CodexAccount>> = {};
  const credentials = new Map<CodexAuthMethod, Buffer>();
  try {
    const siwc = read("siwc/credentials.json");
    const identity = read("siwc/host-id");
    if (siwc && !identity) throw new Error();
    hostId = identity ? identity.toString().trim() : `urn:uuid:${randomUUID()}`;
    if (!validHostId(hostId)) throw new Error();
    if (siwc) {
      readChatGptState(siwc);
      credentials.set("siwc", siwc);
    }
    const state = read("auth-connections/state.json");
    if (state) {
      const value = JSON.parse(state.toString());
      if (value.version !== 1 || !["siwc", "codex", "apiKey"].includes(value.selected)) throw new Error();
      selected = value.selected;
      if (value.accounts && (typeof value.accounts !== "object" || Array.isArray(value.accounts))) throw new Error();
      accounts = value.accounts ?? {};
    }
    for (const method of ["codex", "apiKey"] as const) {
      const bytes = read(`auth-connections/${method}.json`);
      if (!bytes) continue;
      if (nativeMethod(bytes) !== method) throw new Error();
      credentials.set(method, bytes);
    }
  } catch { throw new Error("Cannot migrate the saved Codex connections. Check the private login files and host ID."); }

  try {
    if (store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agents'").get()) {
      for (const row of store.db.prepare("SELECT id FROM agents").all()) {
        const id = String(row.id);
        if (!agentId.test(id)) throw new Error();
        loadThread(id);
        const path = legacyPath(store.dir, `agents/${id}/threads`, true);
        if (path) for (const key of readdirSync(path)) if (conversationId.test(key)) loadThread(id, key);
      }
    }
  } catch { throw new Error("Cannot migrate a saved Codex conversation mapping. Check the private thread files and directories."); }

  return (codex: CodexStore) => {
    store.db.prepare("INSERT INTO codex_auth(id,host_id,selected) VALUES(1,?,?)").run(hostId, selected);
    for (const [method, bytes] of credentials) {
      codex.saveCredential(method, bytes);
      if (method !== "siwc" && accounts[method]) codex.setAccount(method, accounts[method]);
    }
    for (const thread of threads) codex.saveThread(thread, thread.threadId, thread.submitted);
    if (files.size) {
      store.db.exec("CREATE TABLE codex_import_files(path TEXT PRIMARY KEY, digest BLOB NOT NULL)");
      const record = store.db.prepare("INSERT INTO codex_import_files VALUES(?,?)");
      for (const [path, digest] of files) record.run(path, digest);
    }
  };
}

/** A crash after commit can only repeat cleanup. Never import a signed-out connection again. */
export function finishCodexMigration(store: Store) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='codex_import_files'").get()) return;
  try {
    for (const row of store.db.prepare("SELECT path,digest FROM codex_import_files").all()) {
      const relative = String(row.path);
      if (!/^(?:siwc\/(?:host-id|credentials\.json)|auth-connections\/(?:state|codex|apiKey)\.json|agents\/[a-zA-Z0-9_-]+\/(?:threads\/[0-9a-f]{64}\/)?thread\.json)$/.test(relative)) throw new Error();
      const path = legacyPath(store.dir, relative);
      if (!path) continue;
      if (!fingerprint(readFileSync(path)).equals(row.digest as Uint8Array)) throw new Error();
      unlinkSync(path);
    }
    store.db.exec("DROP TABLE codex_import_files");
  } catch { throw new Error("The Codex import committed. Check the original files and permissions before retrying cleanup."); }
}
