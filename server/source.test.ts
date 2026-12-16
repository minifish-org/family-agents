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
  for (const file of [
    "ARCHITECTURE.md", "deploy/compose.yaml", "server/actor-host.ts", "server/app.ts", "data/credentials.key", "deploy/.env",
    "deploy/service.env", "server/auth.json", "gateway/target/build.rs", "web/public/assets/config.json",
  ]) writeFileSync(join(cwd, file), "fixture");
  const build = () => execFileSync(process.execPath, [resolve("scripts/source.mjs")], { cwd, stdio: "pipe" });
  build();
  const list = execFileSync("tar", ["-tzf", "dist/source.tar.gz"], { cwd, encoding: "utf8" });
  assert.deepEqual(list.trim().split("\n"), ["ARCHITECTURE.md", "deploy/compose.yaml", "server/actor-host.ts", "server/app.ts"]);
  symlinkSync("../data/credentials.key", join(cwd, "server/link.ts"));
  assert.throws(build, /Refusing to package/);
});
