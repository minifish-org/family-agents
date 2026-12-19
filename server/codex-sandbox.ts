import { accessSync, constants, existsSync, lstatSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { AppError } from "./validation.js";

// Keep the command profile read-only. Native image inputs use the same file
// permissions, so even a writable scratch path could become an upload source.
const executable = "/opt/codex/bin/codex";
export const agentFilesystem = `permissions.family_agent.filesystem={":minimal"="read","${executable}"="read","/opt/codex/codex-path/rg"="read"}`;
export const agentPath = "/usr/local/bin:/usr/bin:/bin:/opt/codex/codex-path";
const runtime = ["bin/codex", "bin/codex-exec-server", "bin/codex-code-mode-host",
  "codex-package.json", "codex-resources/bwrap", "codex-path/rg"];

function distribution(binary: string) {
  try {
    if (process.platform !== "linux") throw new Error();
    const entry = binary.includes("/") ? binary : (process.env.PATH ?? "").split(delimiter)
      .map((dir) => join(dir, binary)).find((path) => existsSync(path));
    if (!entry) throw new Error();
    const resolved = realpathSync(entry);
    const root = dirname(dirname(resolved));
    if (resolved !== join(root, "bin", "codex")) throw new Error();
    for (const file of runtime) {
      const path = join(root, file);
      if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error();
      accessSync(path, file.endsWith(".json") ? constants.R_OK : constants.X_OK);
    }
    return root;
  } catch {
    throw new AppError(503, "Agent Shell requires the official Linux Codex distribution. Check CODEX_BIN.");
  }
}

/**
 * Codex's native memory consolidator replaces the conversation profile with a
 * read-all, memory-root-write sandbox. Give the whole App Server a private view
 * first. Its own nested sandboxes isolate commands from the network and from
 * process credentials. Only the App Server needs HTTPS and the loopback bridge.
 */
export function agentSandbox(binary: string, home: string, hostHome: string, args: string[]) {
  const root = distribution(binary);
  const system = ["/usr/bin", "/usr/lib", "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/ssl/certs"];
  const optional = ["/usr/sbin", "/usr/lib64", "/usr/local/bin/node", "/usr/share/zoneinfo", "/usr/share/ca-certificates",
    "/usr/share/git-core", "/etc/localtime", "/etc/ld.so.cache", "/etc/ssl/openssl.cnf"];
  // Never put the private homes under :minimal, even in an unusual installation.
  if (/^\/(usr|etc|bin|sbin|lib|lib64|dev|proc|opt\/codex)\//.test(home))
    throw new AppError(503, "Keep Family Agents data outside system runtime directories.");
  return {
    binary: join(root, "codex-resources/bwrap"),
    args: [
      "--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL",
      ...system.flatMap((path) => ["--ro-bind", path, path]),
      ...optional.flatMap((path) => ["--ro-bind-try", path, path]),
      ...["bin", "sbin", "lib", "lib64"].flatMap((name) => ["--symlink", "usr/" + name, "/" + name]),
      "--proc", "/proc", "--dev", "/dev", "--size", "134217728", "--tmpfs", "/tmp",
      ...runtime.flatMap((path) => ["--ro-bind", join(root, path), join("/opt/codex", path)]),
      "--bind", home, home, "--bind", hostHome, hostHome,
      // Mirror only empty directory names for Matrix thread working directories.
      "--ro-bind", join(hostHome, "threads"), join(dirname(home), "threads"),
      "--chdir", hostHome, "--", executable, ...args,
    ],
  };
}
