import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScheduleStore, scheduleReceipt, type ScheduleScope } from "./schedules.js";

const owner: ScheduleScope = {
  agent_id: "a", room_id: "!owner-dm:example.org", homeserver: "https://matrix.example.org",
  agent_matrix_id: "@assistant:example.org", owner_matrix_id: "@owner:example.org",
};
const second = { ...owner, agent_id: "b", room_id: "!second-dm:example.org", agent_matrix_id: "@second:example.org", owner_matrix_id: "@second-owner:example.org" };
const request = (number: number) => ({ source_event_id: `$event-${number}`, call_id: `call-${number}` });
const done = { status: "done", message: "Completed", next_check: null, progress: null } as const;
const clock = () => ({ value: Date.parse("2026-11-06T04:00:00Z") });
function open(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY); INSERT OR IGNORE INTO agents VALUES('a'),('b'); CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,text TEXT NOT NULL)");
  return db;
}
function fixture() {
  const db = open(), now = clock(), schedules = new ScheduleStore(db, { now: () => now.value });
  return { db, now, schedules, close() { db.close(); } };
}

test("Agent wakes persist exact deadlines and local confirmations with idempotent tool calls", () => {
  const f = fixture();
  try {
    const original = f.schedules.create(owner, { text: "Review the packing list", delay_seconds: 60 }, request(1));
    assert.equal(original.next_run, f.now.value + 60_000);
    assert.equal(original.next_run_local, "2026-11-06 12:01 Asia/Singapore");
    f.now.value += 120_000;
    const retry = f.schedules.create(owner, { text: "Review the packing list", delay_seconds: 60 }, request(1));
    assert.equal(retry.id, original.id);
    assert.equal(retry.next_run, original.next_run);
    assert.throws(() => f.schedules.create(owner, { text: "Different instruction", delay_seconds: 60 }, request(1)), /different details/);
    const absolute = f.schedules.create(owner, { text: "Check the invoice totals", at: "2026-11-07T19:00:00+08:00", time_zone: "Asia/Singapore" }, request(2));
    assert.equal(absolute.next_run, Date.parse("2026-11-07T11:00:00Z"));
    const receipt = scheduleReceipt(absolute);
    assert.equal(receipt.scheduled_for, "2026-11-07T11:00:00.000Z");
    assert.equal(receipt.local_time, "2026-11-07 19:00 Asia/Singapore");
    assert.ok(!("room_id" in receipt) && !("source_event_id" in receipt));
  } finally { f.close(); }
});

test("schedule input validation rejects ambiguous, invalid, past, oversized, and excessive requests", () => {
  const f = fixture();
  try {
    for (const values of [
      { at: "2026-11-07T19:00:00" }, { at: "2027-02-30T19:00:00+08:00" }, { at: "2026-11-07T25:00:00Z" },
      { at: "2026-11-05T19:00:00Z" }, { at: "2030-11-07T19:00:00Z" }, { delay_seconds: -1 }, { delay_seconds: 1.5 },
      { delay_seconds: 365 * 86400 + 1 }, { delay_seconds: 1, at: "2026-11-07T19:00:00Z" },
    ]) assert.throws(() => f.schedules.create(owner, { text: "Check", ...values }, request(1)));
    assert.throws(() => f.schedules.create(owner, { text: "Check", delay_seconds: 1, time_zone: "CST" }, request(1)), /IANA/);
    assert.throws(() => f.schedules.create(owner, { text: "Check", delay_seconds: 1, time_zone: "Invalid/Place" }, request(1)), /IANA/);
    assert.throws(() => f.schedules.create(owner, { text: "x".repeat(2049) }, request(1)), /maximum/);
    for (let n = 0; n < 20; n++) f.schedules.create(owner, { text: `Check ${n}`, delay_seconds: 60 }, request(n));
    assert.equal(f.schedules.list(owner).length, 20);
    assert.throws(() => f.schedules.create(owner, { text: "Too many", delay_seconds: 60 }, request(21)), /at most 20/);
    assert.equal(f.schedules.create(second, { text: "Separate owner", delay_seconds: 60 }, request(21)).owner_matrix_id, second.owner_matrix_id);
  } finally { f.close(); }
});

test("all routing identity fields scope listing, lookup, cancellation, claims, and idempotency", () => {
  const f = fixture();
  try {
    const schedule = f.schedules.create(owner, { text: "Private instructions", delay_seconds: 1 }, request(1));
    f.now.value += 2000;
    for (const scope of [second, { ...owner, room_id: "!other:example.org" }, { ...owner, homeserver: "https://elsewhere.example.org" },
      { ...owner, owner_matrix_id: "@another:example.org" }, { ...owner, agent_matrix_id: "@another-bot:example.org" }]) {
      assert.deepEqual(f.schedules.list(scope), []);
      assert.equal(f.schedules.get(scope, schedule.id), null);
      assert.equal(f.schedules.cancel(scope, schedule.id), null);
      assert.equal(f.schedules.claim(schedule.id, scope), null);
      if (scope.agent_id === owner.agent_id)
        assert.throws(() => f.schedules.create(scope, { text: "Private instructions", delay_seconds: 1 }, request(1)), /different details/);
    }
    assert.equal(f.schedules.get(owner, schedule.id)!.state, "pending");
    assert.equal(f.schedules.cancel(owner, schedule.id)!.state, "cancelled");
    assert.equal(f.schedules.claim(schedule.id, owner), null);
    assert.deepEqual(f.schedules.list(owner), []);
  } finally { f.close(); }
});

test("an immediate wake can continue silently, change its delay, report progress and stop", () => {
  const f = fixture();
  try {
    const task = f.schedules.create(owner, { text: "Prepare a summary in stages" }, request(1));
    assert.equal(task.next_run, f.now.value);
    assert.equal(task.source, "owner");
    assert.equal(f.schedules.due().length, 1);
    const first = f.schedules.claim(task.id, owner)!;
    assert.equal(f.schedules.claim(task.id, owner), null);
    assert.equal(f.schedules.complete(first, () => assert.fail(), {
      status: "continue", next_check: 0, progress: "Outline ready", message: null,
    }), true);
    f.now.value++;
    const second = f.schedules.claim(task.id, owner)!;
    assert.notEqual(second.txn_id, first.txn_id);
    assert.equal(second.schedule.progress, "Outline ready");
    f.now.value += 15_000;
    const queued: string[] = [];
    const enqueue = (_: string, message: string) => queued.push(message);
    assert.equal(f.schedules.complete(second, enqueue, {
      status: "continue", next_check: 43, progress: "Drafted", message: "Draft ready",
    }), true);
    assert.equal(f.schedules.get(owner, task.id)!.next_run, f.now.value + 43_000);
    assert.deepEqual(f.schedules.due(), []);
    f.now.value += 3 * 86_400_000;
    const [wake] = f.schedules.due();
    assert.equal(wake.id, task.id);
    const last = f.schedules.claim(task.id, owner)!;
    assert.equal(f.schedules.complete(last, enqueue, done), true);
    assert.equal(f.schedules.complete(last, enqueue, done), false);
    assert.equal(f.schedules.get(owner, task.id)!.state, "done");
    assert.deepEqual(queued, ["Draft ready", "Completed"]);
    assert.equal(f.schedules.due().length, 0);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM schedule_runs").get()!.n, 3);
  } finally { f.close(); }
});

test("an immediate edit after a completed check cannot reuse its transaction ID", () => {
  const f = fixture();
  try {
    const task = f.schedules.create(owner, { text: "Review the next section" }, request(1));
    const original = f.schedules.claim(task.id, owner)!;
    f.schedules.complete(original, () => assert.fail(), { status: "continue", progress: "Started", message: null, next_check: 40 });
    const edited = f.schedules.update(owner, task.id, task.version, { delay_seconds: 0 });
    assert.equal(edited.next_run, f.now.value + 1);
    f.now.value++;
    const current = f.schedules.claim(task.id, owner)!;
    assert.notEqual(current.txn_id, original.txn_id);
    assert.equal(f.schedules.complete(original, () => assert.fail(), done), false);
    assert.equal(f.schedules.complete(current, () => {}, done), true);
  } finally { f.close(); }
});

test("restart retains a committed next wake and never reruns an uncertain Agent turn", () => {
  const directory = mkdtempSync(join(tmpdir(), "family-schedules-")), path = join(directory, "application.sqlite"), now = clock();
  let db = open(path);
  try {
    let schedules = new ScheduleStore(db, { now: () => now.value });
    const first = schedules.create(owner, { text: "Prepare a draft", delay_seconds: 0 }, request(1));
    const other = schedules.create(owner, { text: "Check the draft" }, request(2));
    const active = schedules.claim(first.id, owner)!, finished = schedules.claim(other.id, owner)!;
    schedules.complete(finished, () => assert.fail(), { status: "continue", next_check: 53, progress: "Partial", message: null });
    db.close(); db = open(path); schedules = new ScheduleStore(db, { now: () => now.value });
    assert.equal(schedules.get(owner, first.id)!.state, "needs_attention");
    assert.match(schedules.get(owner, first.id)!.last_error!, /not rerun automatically/);
    assert.equal(schedules.complete(active, () => assert.fail(), done), false);
    assert.equal(schedules.claim(first.id, owner), null);
    assert.equal(schedules.get(owner, other.id)!.next_run, now.value + 53_000);
    assert.deepEqual(schedules.due(), []);
    now.value += 53_000;
    assert.deepEqual(schedules.due().map((job) => job.id), [other.id]);
    const next = schedules.claim(other.id, owner)!;
    assert.equal(next.schedule.progress, "Partial");
    assert.equal(schedules.fail(next, "Review access."), true);
    assert.deepEqual(schedules.due(), []);
    const resumed = schedules.update(owner, other.id, 1, {});
    now.value++;
    const retry = schedules.claim(resumed.id, owner)!;
    assert.notEqual(retry.txn_id, next.txn_id);
    assert.equal(schedules.complete(next, () => assert.fail(), done), false);
    assert.equal(schedules.complete(retry, () => {}, done), true);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("the Agent can choose either side of a daylight saving time fold with explicit offsets", () => {
  const f = fixture();
  try {
    f.now.value = Date.parse("2026-11-01T00:00:00Z");
    const goal = { text: "Compare both readings", time_zone: "America/New_York" };
    const first = f.schedules.create(owner, { ...goal, at: "2026-11-01T01:30:00-04:00" }, request(1));
    const second = f.schedules.create(owner, { ...goal, at: "2026-11-01T01:30:00-05:00" }, request(2));
    assert.equal(first.next_run_local, second.next_run_local);
    assert.equal(second.next_run - first.next_run, 3_600_000);
    assert.equal(scheduleReceipt(second).scheduled_for, "2026-11-01T06:30:00.000Z");
  } finally { f.close(); }
});

test("due batches use the current Matrix identity and invalid rooms can be held without blocking other jobs", () => {
  const f = fixture();
  try {
    const oldIdentity = { ...owner, homeserver: "https://old.example.org" };
    const anotherRoom = { ...owner, room_id: "!other-owner-dm:example.org" };
    f.schedules.create(oldIdentity, { text: "Old server", delay_seconds: 1 }, request(1));
    f.schedules.create(second, { text: "Another account", delay_seconds: 1 }, request(2));
    const invalidRoom = f.schedules.create(owner, { text: "Review the room", delay_seconds: 1 }, request(3));
    const validRoom = f.schedules.create(anotherRoom, { text: "Still deliver", delay_seconds: 1 }, request(4));
    f.now.value += 1000;
    assert.deepEqual(new Set(f.schedules.due(20, owner).map((job) => job.id)), new Set([invalidRoom.id, validRoom.id]));
    assert.equal(f.schedules.hold(second, invalidRoom.id, "Invalid room"), false);
    assert.equal(f.schedules.hold(owner, invalidRoom.id, "The original room is no longer an encrypted owner-only direct message."), true);
    assert.deepEqual(f.schedules.due(20, owner).map((job) => job.id), [validRoom.id]);
    assert.equal(f.schedules.get(owner, invalidRoom.id)!.state, "needs_attention");
    assert.equal(f.schedules.claim(invalidRoom.id, owner), null);
    assert.equal(f.schedules.hold(owner, invalidRoom.id, "No second change"), false);
  } finally { f.close(); }
});

test("Agent identity cancellation invalidates all old claims and releases quota without affecting another owner", () => {
  const f = fixture();
  try {
    const jobs = Array.from({ length: 20 }, (_, index) => f.schedules.create(owner, { text: `Old identity ${index}`, delay_seconds: 1 }, request(index)));
    const retained = f.schedules.create(second, { text: "Another owner", delay_seconds: 1 }, request(1));
    f.now.value += 1000;
    const active = f.schedules.claim(jobs[0].id, owner)!;
    f.schedules.hold(owner, jobs[1].id, "Room needs review");
    assert.throws(() => f.schedules.create(owner, { text: "Before reset", delay_seconds: 1 }, request(21)), /at most 20/);
    assert.equal(f.schedules.cancelAgent(owner.agent_id), 20);
    assert.equal(f.schedules.cancelAgent(owner.agent_id), 0);
    assert.deepEqual(f.schedules.list(owner), []);
    assert.equal(f.schedules.complete(active, () => { assert.fail("An old identity cannot deliver"); }, done), false);
    assert.equal(f.schedules.get(second, retained.id)!.state, "pending");
    assert.equal(f.schedules.get(owner, jobs[1].id)!.last_error, null);
    const replacement = f.schedules.create({ ...owner, owner_matrix_id: "@new-owner:example.org" }, { text: "New owner", delay_seconds: 1 }, request(21));
    assert.equal(replacement.state, "pending");
    assert.deepEqual(f.schedules.list(owner), []);
  } finally { f.close(); }
});

test("opening an existing scheduler preserves IDs, original deadlines, routes and previous transactions while pausing interrupted work", () => {
  const db = open(), now = clock();
  try {
    db.exec(`CREATE TABLE schedules(
      id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,room_id TEXT NOT NULL,
      homeserver TEXT NOT NULL,agent_matrix_id TEXT NOT NULL,owner_matrix_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('reminder','briefing')),text TEXT NOT NULL,time_zone TEXT NOT NULL,time TEXT,
      next_run INTEGER NOT NULL,state TEXT NOT NULL,active_run TEXT,last_error TEXT,
      source_event_id TEXT NOT NULL,call_id TEXT NOT NULL,request_hash TEXT NOT NULL,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(agent_id,source_event_id,call_id));
      CREATE TABLE schedule_runs(id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        occurrence_at INTEGER NOT NULL,txn_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL,
        error TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(schedule_id,occurrence_at));`);
    for (const kind of ["reminder", "briefing"]) {
      db.prepare("INSERT INTO schedules VALUES(?,?,?,?,?,?,?,?,?,?,?,'running',?,NULL,?,?,?,?,?)").run(
        kind, owner.agent_id, owner.room_id, owner.homeserver, owner.agent_matrix_id, owner.owner_matrix_id,
        kind, "Original goal", "Asia/Singapore", kind === "briefing" ? "12:00" : null, now.value,
        kind + "-run", "$" + kind, "1", "hash", now.value, now.value,
      );
      db.prepare("INSERT INTO schedule_runs VALUES(?,?,?,?,'running',NULL,?,?)").run(
        kind + "-run", kind, now.value, "txn-" + kind, now.value, now.value,
      );
    }
    const store = new ScheduleStore(db, { now: () => now.value });
    store.init();
    const reminder = store.get(owner, "reminder")!, briefing = store.get(owner, "briefing")!;
    assert.equal(reminder.source, null);
    assert.equal(reminder.next_run, now.value);
    assert.equal(reminder.state, "needs_attention");
    assert.equal(briefing.timing_hint, "Daily at 12:00 in Asia/Singapore");
    assert.equal(briefing.source, "web");
    assert.equal(briefing.state, "needs_attention");
    assert.equal(store.claim(briefing.id, owner), null);
    assert.equal(store.claim(reminder.id, owner), null);
    assert.throws(() => store.update(owner, reminder.id, 1, { text: "Unsafe promotion" }), /only be cancelled/);
    assert.equal(db.prepare("SELECT txn_id FROM schedule_runs WHERE id='reminder-run'").get()!.txn_id, "txn-reminder");
    assert.equal(store.cancel(owner, reminder.id, 1)!.state, "cancelled");
    assert.equal(store.update(owner, briefing.id, 1, { delay_seconds: 7200 }).next_run_local, "2026-11-06 14:00 Asia/Singapore");
    assert.equal(db.prepare("SELECT state FROM schedule_runs WHERE id='briefing-run'").get()!.state, "needs_attention");
  } finally { db.close(); }
});

test("timing, execution and source combinations reject inconsistent or unbounded arguments", () => {
  const f = fixture();
  try {
    const base = { text: "Task", delay_seconds: 60 } as const;
    for (const patch of [
      { schedule: "once" }, { action: "message" }, { source: "gmail" }, { source: null }, { source: "shell" },
      { time: "08:00" }, { gmail_query: "in:inbox" }, { interval_minutes: 10 }, { gmail_empty_delay_seconds: 300 },
      { time_zone: null }, { at: null }, { delay_seconds: null }, { delay_seconds: "5" }, { delay_seconds: 0.4 }, { delay_seconds: Infinity },
    ]) assert.throws(() => f.schedules.create(owner, { ...base, ...patch } as any, request(1)));
    assert.equal(f.schedules.list(owner).length, 0);
    const task = f.schedules.create(owner, base, request(1));
    for (const patch of [{}, { complete: true, text: "Changed" }, { complete: false }, { owner_update: "" }, { schedule: "daily" }, { action: "agent", source: "bad" }])
      assert.throws(() => f.schedules.update(owner, task.id, 1, patch as any));
    assert.deepEqual(f.schedules.get(owner, task.id), task);
    const changed = f.schedules.update(owner, task.id, 1, { at: "2026-11-06T14:00:00+08:00" });
    f.now.value = changed.next_run;
    assert.equal(f.schedules.claim(task.id, owner, 1), null, "a previous version cannot run after an edit");
    const claim = f.schedules.claim(task.id, owner, changed.version)!;
    assert.throws(() => f.schedules.update(owner, task.id, changed.version, { text: "Too late" }), /running/);
    f.schedules.complete(claim, () => {}, done);
    assert.equal(f.schedules.get(owner, task.id)!.state, "done");
  } finally { f.close(); }
});

test("completion, progress, next time and optional delivery commit under one valid lease", () => {
  const f = fixture();
  try {
    const task = f.schedules.create(owner, {
      source: "web", text: "Track the public release", delay_seconds: 1,
      completion_criteria: "A stable release exists",
    }, request(1));
    f.now.value = task.next_run;
    const claim = f.schedules.claim(task.id, owner)!;
    const next = f.now.value + 2 * 86400_000;
    const result = { status: "continue", progress: "Beta announced", next_check: new Date(next).toISOString(), message: "Beta" } as const;
    assert.equal(f.schedules.complete({ ...claim, txn_id: "stale" }, () => assert.fail(), result), false);
    for (const time of ["invalid", "2026-12-10T10:00:00", "2027-02-30T12:00:00Z", new Date(f.now.value + 59_000).toISOString(), 3599, -1, 0.5, 31_536_001,
      new Date(f.now.value + 366 * 86400_000).toISOString()]) {
      assert.throws(() => f.schedules.complete(claim, () => assert.fail(), { ...result, next_check: time }));
    }
    assert.throws(() => f.schedules.complete(claim, (txn, message) => {
      f.db.prepare("INSERT INTO outbox VALUES(?,?)").run(txn, message);
      throw new Error("Enqueue failed");
    }, result), /Enqueue failed/);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM outbox").get()!.n, 0);
    assert.equal(f.schedules.get(owner, task.id)!.progress, null);
    assert.equal(f.schedules.get(owner, task.id)!.state, "running");
    assert.equal(f.schedules.complete(claim, (txn, message) => f.db.prepare("INSERT INTO outbox VALUES(?,?)").run(txn, message), result), true);
    const updated = f.schedules.get(owner, task.id)!;
    assert.equal(updated.progress, "Beta announced");
    assert.equal(updated.next_run, next);
    assert.equal(updated.state, "pending");
    assert.equal(updated.text, task.text);
    assert.equal(f.schedules.complete(claim, () => assert.fail(), result), false);
    f.now.value = next;
    const second = f.schedules.claim(task.id, owner)!;
    assert.notEqual(second.txn_id, claim.txn_id);
    f.schedules.cancel(owner, task.id);
    assert.equal(f.schedules.complete(second, () => assert.fail(), result), false);
    assert.equal(f.schedules.get(owner, task.id)!.state, "cancelled");
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM schedule_runs").get()!.n, 2);
  } finally { f.close(); }
});
