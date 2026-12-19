import { execFileSync } from "node:child_process";
import { existsSync, globSync, lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

// A downloaded source archive can be rebuilt without a Git checkout. Keep
// deployment inputs explicit even there: a local env file must never ship.
const inputs = [
  ".gitignore",
  "AGENTS.md",
  "ARCHITECTURE.md",
  "LICENSE",
  "PLAN.md",
  "README.md",
  "VALIDATION.md",
  "Makefile",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.server.json",
  "vite.config.ts",
  "deploy/.dockerignore",
  "deploy/Dockerfile",
  "deploy/agent-seccomp.json",
  "deploy/compose.yaml",
  "deploy/family-agents.apparmor",
  "deploy/stage-runtime.sh",
  "gateway/Cargo.toml",
  "gateway/Cargo.lock",
  "gateway/PROTOCOL.md",
  "gateway/src/**/*.rs",
  "scripts/*.mjs",
  "server/*.ts",
  "server/generated/codex/VERSION",
  "server/generated/codex/**/*.ts",
  "web/*.tsx",
  "web/*.ts",
  "web/*.css",
  "web/index.html",
  "web/icon.svg",
  "web/public/assets/app-icon-*.png",
  "web/public/assets/manifest.webmanifest",
];
const tracked = existsSync(".git")
  ? new Set(execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0"))
  : undefined;
const files = globSync(inputs).filter((file) => !tracked || tracked.has(file)).sort();
for (const file of files) {
  if (!lstatSync(file).isFile() || realpathSync(file) !== resolve(file))
    throw new Error(`Refusing to package a link or special file: ${file}`);
}
execFileSync("tar", ["-czf", "dist/source.tar.gz", "--no-recursion", "--numeric-owner", "--", ...files]);
