import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { chmod, copyFile, open, rename, unlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { agentDirectory, privateDirectory } from "./codex-client.js";
import type { Thread } from "./generated/codex/v2/Thread.js";
import type { RuntimeAgent } from "./runtime.js";
import { AppError } from "./validation.js";

export function conversationDirectory(dataDir: string, { id, conversationId }: RuntimeAgent) {
  const root = agentDirectory(dataDir, id);
  if (conversationId === undefined) return root;
  if (typeof conversationId !== "string" || !/^[0-9a-f]{64}$/.test(conversationId))
    throw new AppError(400, "Invalid conversation ID.");
  privateDirectory(root, "host-home", "threads", conversationId);
  return privateDirectory(root, "threads", conversationId);
}

export function verifyThread(thread: Thread, id: string, dir: string) {
  // Compare the former scratch path as metadata only. Never open or create it.
  if (thread?.id !== id || thread.parentThreadId !== null || (thread.cwd !== dir && thread.cwd !== join(dir, "workspace")))
    throw new AppError(400, "The saved Codex thread does not belong to this conversation.");
}

function regularFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1 || !info.size || realpathSync.native(path) !== path ||
      (process.getuid && info.uid !== process.getuid())) throw new Error();
  return true;
}

async function digest(path: string) {
  const hash = createHash("sha256");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { for await (const chunk of file.createReadStream()) hash.update(chunk); }
  finally { await file.close(); }
  return hash.digest();
}

/** Import only a validated, explicitly mapped native rollout. Keep the shared source untouched. */
export async function copySharedThread(sourceHome: string, agentHome: string, thread: Pick<Thread, "path" | "id">) {
  const source = thread.path;
  try {
    if (!source) throw new Error();
    const path = relative(sourceHome, source);
    const match = /^sessions\/(\d{4})\/(\d{2})\/(\d{2})\/(rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]+)\.jsonl(?:\.zst)?)$/.exec(path);
    if (!match || match[5] !== thread.id || join(sourceHome, path) !== source || !regularFile(source)) throw new Error();
    const [, year, month, day, file] = match;
    const dir = privateDirectory(agentHome, "sessions", year, month, day);
    const target = join(dir, file);
    if (regularFile(target)) {
      // A crash between the atomic rename and the SQLite commit can leave a complete copy.
      if (!(await digest(source)).equals(await digest(target))) throw new Error();
      return;
    }
    const temporary = join(dir, "." + randomUUID() + ".tmp");
    try {
      await copyFile(source, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      await chmod(temporary, 0o600);
      await rename(temporary, target);
    } finally { await unlink(temporary).catch(() => {}); }
  } catch {
    throw new AppError(503, "Cannot transfer the saved Codex conversation. Check the private native history and restore the original backup if needed.");
  }
}
