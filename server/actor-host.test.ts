import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ActorHost, SerialMailbox, transaction } from "./actor-host.js";

type Mail = { counter: { add: number }; log: { value: number } };

test("a command's immediate mail boundary excludes later arrivals and reused keys", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const host = new ActorHost<Mail>(db, () => 10);
    host.send("counter", "a", "old", { add: 1 });
    const end = host.lastSequence("counter", "a");
    host.send("counter", "b", "other", { add: 2 });
    host.sendAt("counter", "a", "future", { add: 3 }, 20);
    assert.equal(host.lastSequence("counter", "a"), end);
    assert.equal(host.lastSequence("counter", "empty"), 0);
    host.send("counter", "a", "new", { add: 4 });
    const snapshot = host.ready("counter", "a", -1, end);
    assert.deepEqual(snapshot.map((mail) => mail.key), ["old"]);
    host.receive(snapshot[0], () => true);
    host.send("counter", "a", "old", { add: 5 });
    assert.deepEqual(host.ready("counter", "a", -1, end), []);
  } finally { db.close(); }
});

test("the host keeps one activation through overlapping signals and retires it after failure or drain", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const host = new ActorHost<Mail>(db);
    const gate = Promise.withResolvers<void>();
    let created = 0;
    class Counter {
      instance = ++created;
      async receive(message: string) {
        if (message === "signal") await gate.promise;
        if (message === "fail") throw new Error("fixture failure");
        return this.instance;
      }
    }
    const actors = host.activations<string, Counter>(() => new Counter());
    const signal = actors.send("a", "signal");
    assert.equal(await actors.send("a", "next"), 1);
    assert.equal(await actors.send("b", "other"), 2);
    assert.equal(actors.get("b"), undefined);
    await assert.rejects(actors.send("a", "fail"), /fixture failure/);
    assert.equal(actors.get("a")?.instance, 1);
    const draining = host.drain();
    gate.resolve();
    await draining;
    assert.equal(await signal, 1);
    assert.equal(actors.get("a"), undefined);
    assert.equal(await actors.send("a", "fresh"), 3);
    await assert.rejects(actors.send("b", "fail"), /fixture failure/);
    assert.equal(actors.get("b"), undefined);
  } finally { db.close(); }
});

test("serial mail coalesces adjacent waiting messages and continues after a failed command", async () => {
  const seen: string[] = [];
  const mailbox = new SerialMailbox<string>(async (message) => {
    seen.push(message);
    if (message === "fail") throw new Error("fixture failure");
    return message;
  }, (last, next) => last.startsWith("wake") && next.startsWith("wake") ? next : undefined);
  const first = mailbox.send("wake1");
  const second = mailbox.send("wake2");
  assert.equal(mailbox.send("wake3"), second);
  const failure = assert.rejects(mailbox.send("fail"), /fixture failure/);
  const last = mailbox.send("wake4");
  assert.equal(mailbox.current, first);
  assert.equal(mailbox.waiting((m) => m.startsWith("wake")), "wake3");
  assert.deepEqual(await Promise.all([first, second, failure, last]), ["wake1", "wake3", undefined, "wake4"]);
  assert.deepEqual(seen, ["wake1", "wake3", "fail", "wake4"]);
  assert.equal(mailbox.current, undefined);
});

test("actors receive isolated snapshots in order, reject duplicate keys and ignore retired deliveries", () => {
  const db = new DatabaseSync(":memory:");
  try {
    let now = 10;
    const host = new ActorHost<Mail>(db, () => now);
    const body = { add: 2 };
    assert.ok(host.send("counter", "a", "first", body));
    assert.equal(host.send("counter", "a", "first", body), false);
    body.add = 15;
    assert.throws(() => host.send("counter", "a", "first", body), /Conflicting/);
    host.send("counter", "b", "first", body);
    host.sendAt("counter", "a", "later", { add: 3 }, 11);
    host.send("counter", "a", "second", { add: 4 });
    const [first, second] = host.ready("counter", "a");
    assert.deepEqual([first.key, second.key], ["first", "second"]);
    first.message.add = 16;
    assert.equal(host.receive(first, ({ add }) => add), 2);
    host.receive(first, () => assert.fail("duplicate delivery"));
    assert.equal(host.ready("counter", "b")[0].message.add, 15);
    assert.deepEqual(host.ready("counter", "a").map((m) => m.key), ["second"]);
    now++;
    assert.deepEqual(host.ready("counter", "a").map((m) => m.key), ["second", "later"]);
    host.stop("counter", "a");
    host.send("counter", "a", "second", { add: 9 });
    host.receive(second, () => assert.fail("stale delivery after recreation"));
    assert.equal(host.ready("counter", "a")[0].message.add, 9);
    assert.equal(host.ready("counter", "b").length, 1);
  } finally { db.close(); }
});

test("state, lifecycle, consumption, child mail and scheduled messages roll back together", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const host = new ActorHost<Mail>(db, () => 10);
    db.exec("CREATE TABLE counters(id TEXT PRIMARY KEY, value INTEGER); INSERT INTO counters VALUES('a',0),('b',5)");
    host.send("counter", "a", "go", { add: 1 });
    host.send("counter", "b", "go", { add: 7 });
    const [mail] = host.ready("counter", "a");
    const transition = ({ add }: { add: number }) => {
      db.prepare("UPDATE counters SET value=value+? WHERE id=?").run(add, mail.target);
      host.stop("counter", "b");
      host.send("log", "child", "a", { value: add });
      host.sendAt("counter", "a", "next", { add }, 20);
    };
    assert.throws(() => host.receive(mail, (msg) => { transition(msg); throw new Error("fault"); }), /fault/);
    assert.throws(() => host.receive(mail, () => Promise.resolve()), /synchronous/);
    assert.equal(db.isTransaction, false);
    assert.equal(host.ready("counter").length, 2);
    assert.equal(host.ready("log").length, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM actor_messages").get()!.n, 2);
    assert.equal(db.prepare("SELECT value FROM counters WHERE id='a'").get()!.value, 0);
    host.receive(mail, transition);
    assert.equal(host.ready("counter").length, 0);
    assert.equal(host.ready("log", "child").length, 1);
    assert.deepEqual(db.prepare("SELECT value FROM counters ORDER BY id").all().map((row) => row.value), [1, 5]);
    assert.throws(() => transaction(db, () => {
      host.receive(host.ready("log")[0], () => true);
      throw new Error("parent failed");
    }), /parent failed/);
    assert.equal(host.ready("log").length, 1);
  } finally { db.close(); }
});

for (const timing of ["before", "after"]) {
  test(`a process killed ${timing} commit leaves exactly one recoverable transition`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "family-actor-crash-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "app.sqlite");
    const child = spawnSync(process.execPath, ["--import=tsx", "--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      import { ActorHost } from "./server/actor-host.ts";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE counters(value INTEGER); INSERT INTO counters VALUES(0)");
      const host = new ActorHost(db, () => 10);
      host.send("counter", "a", "increment", { add: 1 });
      host.receive(host.ready("counter")[0], ({ add }) => {
        db.prepare("UPDATE counters SET value=value+?").run(add);
        host.sendAt("log", "child", "report", { value: add }, 42);
        if (process.argv[2] === "before") process.kill(process.pid, "SIGKILL");
      });
      process.kill(process.pid, "SIGKILL");
    `, path, timing], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.equal(child.error, undefined);
    const db = new DatabaseSync(path);
    try {
      let now = 41;
      const host = new ActorHost<Mail>(db, () => now);
      assert.equal(db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
      assert.equal(db.prepare("SELECT value FROM counters").get()!.value, timing === "before" ? 0 : 1);
      assert.equal(host.ready("counter").length, timing === "before" ? 1 : 0);
      assert.equal(host.ready("log").length, 0);
      now++;
      assert.equal(host.ready("log").length, timing === "before" ? 0 : 1);
      for (const mail of host.ready("counter")) host.receive(mail, ({ add }) => {
        db.prepare("UPDATE counters SET value=value+?").run(add);
        host.send("log", "child", "report", { value: add });
      });
      assert.equal(db.prepare("SELECT value FROM counters").get()!.value, 1);
      assert.equal(host.ready("log", "child").length, 1);
      assert.equal(host.ready("counter").length, 0);
    } finally { db.close(); }
  });
}

test("a receive step can post to itself but cannot reenter or start asynchronous work", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const host = new ActorHost<Mail>(db);
    host.send("counter", "a", "first", { add: 1 });
    const [first] = host.ready("counter");
    let ran = false;
    assert.throws(() => host.receive(first, async () => { ran = true; }), /synchronous/);
    assert.throws(() => transaction(db, async () => { ran = true; }), /synchronous/);
    assert.equal(ran, false);
    host.receive(first, (message) => {
      host.send("counter", "a", "second", { add: message.add + 1 });
      const [next] = host.ready("counter");
      assert.throws(() => host.receive(next, () => { ran = true; }), /reentering/);
      assert.equal(ran, false);
    });
    assert.equal(host.receive(host.ready("counter")[0], ({ add }) => add), 2);
    assert.equal(host.ready("counter").length, 0);
  } finally { db.close(); }
});
