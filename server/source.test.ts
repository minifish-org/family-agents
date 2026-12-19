import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("the source download excludes local configuration, data, build output and links", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "family-source-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["data", "deploy", "server", "gateway/target", "dist", "web/public/assets"])
    mkdirSync(join(cwd, dir), { recursive: true });
  const included = [
    "ARCHITECTURE.md", "deploy/agent-seccomp.json", "deploy/compose.yaml", "deploy/family-agents.apparmor",
    "server/actor-host.ts", "server/app.ts", "server/codex-sandbox.ts",
  ];
  for (const file of [
    ...included, "data/credentials.key", "deploy/.env", "deploy/local.json", "deploy/service.env",
    "server/auth.json", "gateway/target/build.rs", "web/public/assets/config.json",
  ]) writeFileSync(join(cwd, file), "fixture");
  const build = () => execFileSync(process.execPath, [resolve("scripts/source.mjs")], { cwd, stdio: "pipe" });
  build();
  const list = execFileSync("tar", ["-tzf", "dist/source.tar.gz"], { cwd, encoding: "utf8" });
  assert.deepEqual(list.trim().split("\n"), included);
  symlinkSync("../data/credentials.key", join(cwd, "server/link.ts"));
  assert.throws(build, /Refusing to package/);
});
