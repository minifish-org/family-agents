import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import { matrixId, AppError } from "./validation.js";
import { DatabaseSync } from "node:sqlite";

test("metadata transactions, protected credentials, deduplication and version conflicts", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-store-"));
  const s = new Store(dir);
  try {
    const p = s.addPerson("@owner:example.org", "Owner");
    s.db
      .prepare(
        "INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES(?,?,?,?)",
      )
      .run("a", p.id, "@bot:example.org", "Bot");
    s.setPassword("a", "private-password");
    assert.equal(s.password("a"), "private-password");
    const raw = s.db.prepare("SELECT secret FROM credentials").get()!
      .secret as Uint8Array;
    assert.ok(!Buffer.from(raw).includes(Buffer.from("private-password")));
    assert.equal(statSync(join(dir, "credentials.key")).mode & 0o777, 0o600);
    const settings = s.settings();
    s.saveSettings({ ...settings, homeserver: "https://matrix.example.org" });
    assert.throws(
      () => s.saveSettings(settings),
      (e: unknown) => e instanceof AppError && e.status === 409,
    );
    assert.throws(
      () => s.checkVersion("a", 2),
      (e: unknown) => e instanceof AppError && e.status === 409,
    );
    assert.equal(s.enqueue("a", "$one", "!dm", {}), true);
    assert.equal(s.enqueue("a", "$one", "!dm", {}), false);
    assert.throws(() =>
      s.transaction(() => {
        s.addPerson("@rollback:example.org", "Rollback");
        throw new Error("rollback");
      }),
    );
    assert.equal(s.people().length, 1);
    assert.ok(s.claim(s.pending("a")[0].mail));
    s.close();
    const restored = new Store(dir);
    assert.equal(restored.password("a"), "private-password");
    assert.equal(restored.pending("a").length, 0);
    assert.equal(
      restored.db.prepare("SELECT state FROM inbox").get()!.state,
      "interrupted",
    );
    restored.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("Matrix identities reject incomplete and unsafe input", () => {
  assert.equal(matrixId("@owner:example.org"), "@owner:example.org");
  for (const bad of ["owner", "@a", "@a:bad/path", "@a:bad host"])
    assert.throws(() => matrixId(bad));
});

test("fresh and upgraded settings use Codex and preserve old defaults without applying a Pi model", () => {
  for (const original of ["new", "legacy", "pi", "codex"]) {
    const dir = mkdtempSync(join(tmpdir(), "family-settings-"));
    if (original !== "new") {
      const legacy = new DatabaseSync(join(dir, "application.sqlite"));
      legacy.exec(`CREATE TABLE settings(id INTEGER PRIMARY KEY,version INTEGER NOT NULL,homeserver TEXT NOT NULL,
        provider TEXT NOT NULL,model TEXT NOT NULL,thinking_level TEXT NOT NULL);
        INSERT INTO settings VALUES(1,12,'https://matrix.example.org','original-provider','original-model','high');`);
      if (original !== "legacy") {
        legacy.exec(`ALTER TABLE settings ADD COLUMN runtime TEXT NOT NULL DEFAULT 'pi';
          CREATE TABLE runtime_defaults(runtime TEXT PRIMARY KEY,provider TEXT,model TEXT,thinking_level TEXT);
          INSERT INTO runtime_defaults VALUES('pi','original-provider','original-model','high');
          INSERT INTO runtime_defaults VALUES('codex','codex','saved-codex','medium');`);
        if (original === "codex") legacy.exec("UPDATE settings SET runtime='codex',provider='codex',model='saved-codex',thinking_level='medium'");
      }
      legacy.close();
    }
    let store = new Store(dir);
    try {
      const settings = store.settings();
      assert.ok(!("provider" in settings));
      assert.equal(store.db.prepare("SELECT provider FROM settings WHERE id=1").get()!.provider, "codex");
      assert.equal(settings.homeserver, original === "new" ? "" : "https://matrix.example.org");
      assert.equal(settings.model, original === "codex" ? "saved-codex" : "");
      assert.equal(settings.thinking_level, original === "codex" ? "medium" : "");
      assert.equal(settings.version, original === "new" ? 1 : original === "codex" ? 12 : 13);
      const person = store.addPerson("@owner:example.org", "Owner");
      store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES('a',?,'@bot:example.org','Bot')").run(person.id);
      store.setPassword("a", "original-password");
      const saved = store.saveSettings({...settings, model: "discovered-model", thinking_level: "medium"});
      store.close();
      store = new Store(dir);
      assert.deepEqual(store.settings(), saved);
      assert.equal(store.password("a"), "original-password");
      assert.equal(store.agent("a").person_id, person.id);
      if (original !== "new")
        assert.equal(store.db.prepare("SELECT model FROM runtime_defaults WHERE runtime='pi'").get()!.model, "original-model");
    } finally { store.close(); rmSync(dir, {recursive: true, force: true}); }
  }
});

test("thread mappings share the Agent lifecycle transaction and cannot outlive their owner", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-mappings-"));
  const store = new Store(dir);
  const main = { id: "a" }, topic = { id: "a", conversationId: "1".repeat(64) };
  try {
    const owner = store.addPerson("@owner:test", "Owner");
    store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES('a',?,'@bot:test','Bot')").run(owner.id);
    store.codex.saveThread(main, "main", true);
    store.codex.saveThread(topic, "topic", true);
    assert.throws(() => store.transaction(() => {
      store.db.exec("DELETE FROM agents WHERE id='a'");
      assert.equal(store.codex.thread(main), undefined);
      assert.equal(store.codex.thread(topic), undefined);
      throw new Error("rollback");
    }), /rollback/);
    assert.equal(store.codex.thread(main)?.threadId, "main");
    assert.equal(store.codex.thread(topic)?.threadId, "topic");
    store.db.exec("DELETE FROM agents WHERE id='a'");
    assert.equal(store.codex.thread(main), undefined);
    assert.equal(store.codex.thread(topic), undefined);
    assert.throws(() => store.codex.saveThread(main, "late", true), /FOREIGN KEY/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a memory claim survives restart without replay and an old result cannot replace new activity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-memory-claim-"));
  const hour = 3_600_000;
  let now = 0;
  let store = new Store(dir, () => now);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = store.addPerson("@owner:test", "Owner");
  store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES('a',?,'@bot:test','Bot')").run(owner.id);
  const key = { id: "a" };
  store.codex.saveThread(key, "empty", false);
  store.codex.scheduleMemory("a", "restore");
  assert.equal(store.db.prepare("SELECT 1 FROM actor_messages").get(), undefined);
  store.codex.saveThread(key, "existing", true);
  store.codex.scheduleMemory("a", "resume");
  now = hour;
  const [first] = store.host.ready("codex");
  assert.deepEqual(store.codex.claimMemory(first), { activityAt: 0 });
  store.close();
  store = new Store(dir, () => now);
  store.codex.scheduleMemory("a", "resume");
  now = 7 * hour;
  const [cooldown] = store.host.ready("codex");
  assert.equal(store.codex.claimMemory(cooldown), undefined, "no acknowledgement before the crash");
  assert.equal(store.host.ready("codex").length, 0);
  store.codex.scheduleMemory("a");
  now += hour;
  const [second] = store.host.ready("codex");
  const activity = store.codex.claimMemory(second)!;
  now += hour;
  store.codex.scheduleMemory("a");
  store.codex.memoryTriggered(second, activity);
  now = 14 * hour - 1;
  assert.equal(store.host.ready("codex").length, 0, "foreground activity respects the existing cooldown");
  now++;
  const [latest] = store.host.ready("codex");
  assert.deepEqual(latest.message, { activityAt: 9 * hour });
  assert.equal(store.codex.claimMemory(second), undefined);
  assert.deepEqual(store.codex.claimMemory(latest), latest.message);
});
