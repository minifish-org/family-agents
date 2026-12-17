import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppError } from "./validation.js";

const unsafe = () => new AppError(400, "The private Codex directory is unsafe or unavailable. Check its permissions and remove links.");

/** Check each component before creating children or changing permissions. */
export function privateDirectory(parent: string, ...parts: string[]) {
  try {
    let path = resolve(parent);
    if (realpathSync(path) !== path) throw unsafe();
    for (const part of parts) {
      path = join(path, part);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) mkdirSync(path, { mode: 0o700 });
      else if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw unsafe();
      else if ((info.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
    }
    return path;
  } catch { throw unsafe(); }
}

/** Text patches cannot create links. Reject aliases and injected project configuration before reuse. */
export function conversationWorkspace(directory: string) {
  const cwd = privateDirectory(directory, "workspace");
  try {
    const pending = [cwd];
    while (pending.length) {
      const parent = pending.pop()!;
      for (const name of readdirSync(parent)) {
        const path = join(parent, name), info = lstatSync(path);
        if (parent === cwd && [".codex", ".agents", ".git", "AGENTS.md", "AGENTS.override.md"].includes(name)) throw unsafe();
        if (info.isDirectory()) pending.push(path);
        else if (!info.isFile() || info.nlink !== 1) throw unsafe();
      }
    }
    return cwd;
  } catch { throw unsafe(); }
}

// The process and scheduled checks keep the deny-all profile. Only the
// verified conversation root may receive native text patches. Image-capable
// connections must deny local reads regardless of filename or extension.
export function workspacePermissions(images: boolean) {
  return {
    family_agent: {
      network: { enabled: false },
      filesystem: {
        ":root": "deny",
        // Codex expands deny globs to a finite depth on Linux. A component
        // needs at least one byte, so PATH_MAX covers every absolute path.
        ...(images ? { glob_scan_max_depth: 4096 } : {}),
        ":workspace_roots": {
          ".": "write", "AGENTS.md": "deny", "AGENTS.override.md": "deny",
          ...(images ? { "**/*": "deny" } : {}),
        },
      },
    },
  };
}
