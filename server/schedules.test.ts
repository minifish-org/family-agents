import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScheduleStore, scheduleReceipt, scheduleLocalTime, type ScheduleScope } from "./schedules.js";

const owner: ScheduleScope = {
  agent_id: "a", room_id: "!owner-dm:example.org", homeserver: "https://matrix.example.org",
  agent_matrix_id: "@assistant:example.org", owner_matrix_id: "@owner:example.org",
};
const second = { ...owner, agent_id: "b", room_id: "!second-dm:example.org", agent_matrix_id: "@second:example.org", owner_matrix_id: "@second-owner:example.org" };
const request = (number: number) => ({ source_event_id: `$event-${number}`, call_id: `call-${number}` });
const criteria = { completion_criteria: "The requested check has been performed." };
const done = (id: string) => ({
  tasks: [{ id, status: "done" as const, message: "Completed", progress: null, next_check: null }],
});

function take(store: ScheduleStore, id = owner.agent_id) {
  const wake = store.due().find((item) => item.target === id)!;
  return store.claim(wake, store.pending(wake));
}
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

test("Agent wakes persist aligned deadlines and local confirmations with idempotent tool calls", () => {
  const f = fixture();
  try {
    const original = f.schedules.create(owner, { ...criteria, text: "Review the packing list", delay_seconds: 60 }, request(1));
    assert.equal(original.next_run, f.now.value + 70 * 60_000);
    assert.equal(scheduleReceipt(original, f.schedules.nextWake("a")).local_time, "2026-11-06 13:10 Asia/Singapore");
    f.now.value += 120_000;
    const retry = f.schedules.create(owner, { ...criteria, text: "Review the packing list", delay_seconds: 60 }, request(1));
    assert.equal(retry.id, original.id);
    assert.equal(retry.next_run, original.next_run);
    assert.throws(() => f.schedules.create(owner, { ...criteria, text: "Different instruction", delay_seconds: 60 }, request(1)), /different details/);
    const absolute = f.schedules.create(owner, { ...criteria, text: "Check the invoice totals", at: "2026-11-07T19:00:00+08:00", time_zone: "Asia/Singapore" }, request(2));
    assert.equal(absolute.next_run, Date.parse("2026-11-07T11:00:00Z"));
    const receipt = scheduleReceipt(absolute, f.schedules.nextWake("a"));
    assert.equal(receipt.next_check, "2026-11-07T11:00:00.000Z");
    assert.equal(receipt.agent_wake, new Date(original.next_run).toISOString());
    assert.equal(receipt.local_time, "2026-11-07 19:00 Asia/Singapore");
    assert.deepEqual(f.schedules.due(), []);
    f.now.value = original.next_run;
    assert.deepEqual(f.schedules.due().map((wake) => wake.target), ["a"]);
    assert.ok(!("room_id" in receipt) && !("source_event_id" in receipt));
  } finally { f.close(); }
});

test("checks wait 61 minutes and round forward to the first local ten-minute boundary", () => {
  const f = fixture();
  try {
    const create = (id: number, timing = {}) =>
      f.schedules.create(owner, { ...criteria, text: "Check the report", ...timing }, request(id));
    f.now.value = Date.parse("2026-11-06T08:09:00+08:00");
    const exact = create(1);
    assert.equal(exact.next_run, Date.parse("2026-11-06T09:10:00+08:00"));
    f.now.value++;
    for (const [index, timing] of [{}, { delay_seconds: 0 }, { delay_seconds: 3600 }, { at: "2026-11-06T09:10:00+08:00" }].entries())
      assert.equal(create(index + 2, timing).next_run, Date.parse("2026-11-06T09:20:00+08:00"));
    const edit = f.schedules.update(owner, exact.id, exact.version, { at: "2026-11-06T23:50:00.001+08:00" });
    assert.equal(edit.next_run, Date.parse("2026-11-07T00:00:00+08:00"));
    const nepal = create(6, { at: "2026-11-06T16:00:00Z", time_zone: "Asia/Kathmandu" });
    assert.equal(nepal.next_run, Date.parse("2026-11-06T16:05:00Z"));
    assert.equal(scheduleReceipt(nepal, null).local_time, "2026-11-06 21:50 " + nepal.time_zone);
    const moved = f.schedules.update(owner, nepal.id, nepal.version, { time_zone: "UTC" });
    assert.equal(moved.next_run, Date.parse("2026-11-06T16:10:00Z"));
  } finally { f.close(); }
});

test("a wake defers nearby checks for this Agent only and the immediate review can extend the wait", () => {
  const f = fixture();
  try {
    const { schedules } = f;
    const at = (time: string) => Date.parse("2026-11-07T" + time + "+08:00");
    const check = (scope: ScheduleScope, id: number, time: string) => schedules.create(scope,
      { ...criteria, text: "Review report " + id, at: new Date(at(time)).toISOString() }, request(id));
    const first = check(owner, 1, "08:00");
    const neighbor = check(owner, 2, "08:10");
    const later = check(owner, 3, "13:00");
    const independent = check(second, 4, "08:10");
    f.now.value = first.next_run;
    const claims = take(schedules);
    assert.deepEqual(claims.map(c => c.schedule.id), [first.id]);
    f.now.value = at("08:01");
    schedules.complete(claims, () => assert.fail(), done(first.id));
    assert.equal(schedules.nextWake("a"), f.now.value);
    assert.equal(schedules.get(owner, neighbor.id)?.next_run, at("09:10"));
    const review = take(schedules);
    assert.deepEqual(review.map(c => c.schedule.verification_run_id), [claims[0].run_id]);
    f.now.value = at("08:09:00.001");
    schedules.complete(review, () => {}, done(first.id));
    const saved = schedules.get(owner, neighbor.id)!;
    assert.equal(saved.next_run, at("09:20"));
    assert.equal(schedules.nextWake("a"), saved.next_run);
    assert.equal(schedules.nextWake("b"), independent.next_run);
    assert.deepEqual(schedules.get(owner, later.id), later);
    f.now.value = saved.next_run - 1;
    assert.deepEqual(schedules.due().map(w => w.target), ["b"]);
    f.now.value++;
    assert.deepEqual(take(schedules).map(c => c.schedule.id), [neighbor.id]);
  } finally { f.close(); }
});

test("schedule input validation rejects ambiguous, invalid, past, oversized, and excessive requests", () => {
  const f = fixture();
  try {
    for (const values of [
      { at: "2026-11-07T19:00:00" }, { at: "2027-02-30T19:00:00+08:00" }, { at: "2026-11-07T25:00:00Z" },
      { at: "2026-11-05T19:00:00Z" }, { delay_seconds: -1 }, { delay_seconds: 1.5 },
      { delay_seconds: 8_640_000_000_000 }, { delay_seconds: 1, at: "2026-11-07T19:00:00Z" },
    ]) assert.throws(() => f.schedules.create(owner, { ...criteria, text: "Check", ...values }, request(1)));
    assert.throws(() => f.schedules.create(owner, { ...criteria, text: "Check", delay_seconds: 1, time_zone: "CST" }, request(1)), /IANA/);
    assert.throws(() => f.schedules.create(owner, { ...criteria, text: "Check", delay_seconds: 1, time_zone: "Invalid/Place" }, request(1)), /IANA/);
    assert.throws(() => f.schedules.create(owner, { ...criteria, text: "x".repeat(2049) }, request(1)), /maximum/);
    for (let n = 0; n < 20; n++) f.schedules.create(owner, { ...criteria, text: `Check ${n}`, delay_seconds: 60 }, request(n));
    assert.equal(f.schedules.list(owner).length, 20);
    assert.throws(() => f.schedules.create(owner, { ...criteria, text: "Too many", delay_seconds: 60 }, request(21)), /at most 20/);
    assert.equal(f.schedules.create(second, { ...criteria, text: "Separate owner", delay_seconds: 60 }, request(21)).owner_matrix_id, second.owner_matrix_id);
  } finally { f.close(); }
});

test("all routing identity fields scope listing, lookup, cancellation, claims, and idempotency", () => {
  const f = fixture();
  try {
    const schedule = f.schedules.create(owner, { ...criteria, text: "Private instructions", delay_seconds: 1 }, request(1));
    f.now.value = schedule.next_run;
    const [wake] = f.schedules.due(), [reserved] = f.schedules.pending(wake);
    for (const scope of [second, { ...owner, room_id: "!other:example.org" }, { ...owner, homeserver: "https://elsewhere.example.org" },
      { ...owner, owner_matrix_id: "@another:example.org" }, { ...owner, agent_matrix_id: "@another-bot:example.org" }]) {
      assert.deepEqual(f.schedules.list(scope), []);
      assert.equal(f.schedules.get(scope, schedule.id), null);
      assert.equal(f.schedules.cancel(scope, schedule.id), null);
      assert.deepEqual(f.schedules.claim(wake, [{ ...reserved, ...scope }]), []);
      if (scope.agent_id === owner.agent_id)
        assert.throws(() => f.schedules.create(scope, { ...criteria, text: "Private instructions", delay_seconds: 1 }, request(1)), /different details/);
    }
    assert.equal(f.schedules.get(owner, schedule.id)!.state, "pending");
    assert.deepEqual(f.schedules.due(), [wake], "invalid scope claims cannot consume a wake");
    assert.equal(f.schedules.cancel(owner, schedule.id)!.state, "cancelled");
    assert.deepEqual(f.schedules.claim(wake, [reserved]), []);
    assert.deepEqual(f.schedules.list(owner), []);
  } finally { f.close(); }
});

test("editing or removing the earliest check recomputes the alarm without waking later tasks", () => {
  const f = fixture();
  try {
    const a = f.schedules.create(owner, { ...criteria, text: "First" }, request(1));
    const b = f.schedules.create(owner, { ...criteria, text: "Second", delay_seconds: 7200 }, request(2));
    const later = f.schedules.create(owner, { ...criteria, text: "Later", delay_seconds: 14_400 }, request(3));
    f.now.value = a.next_run;
    const [stale] = f.schedules.due(), initial = f.schedules.pending(stale);
    const edited = f.schedules.update(owner, a.id, a.version, { delay_seconds: 5400 });
    assert.equal(f.schedules.nextWake("a"), b.next_run);
    assert.deepEqual(f.schedules.claim(stale, initial), []);
    f.schedules.cancel(owner, b.id, b.version);
    assert.equal(f.schedules.nextWake("a"), edited.next_run);
    f.now.value = edited.next_run;
    const [wake] = f.schedules.due();
    const future = { ...later, source_event_id: request(3).source_event_id };
    assert.deepEqual(f.schedules.claim(wake, [future]), []);
    f.schedules.hold(wake, [{ ...future, next_run: wake.at }], "Too early");
    assert.equal(f.schedules.get(owner, later.id)?.state, "pending");
    assert.deepEqual(f.schedules.due(), [wake]);
    f.schedules.update(owner, a.id, edited.version, { complete: true });
    assert.equal(f.schedules.nextWake("a"), later.next_run);
    assert.deepEqual(f.schedules.due(), []);
  } finally { f.close(); }
});

test("released work respects the Agent interval while completion review runs immediately", () => {
  const f = fixture();
  try {
    const first = f.schedules.create(owner, { ...criteria, text: "Private" }, request(1));
    const second = f.schedules.create(owner, { ...criteria, text: "Public", source: "web", delay_seconds: 1 }, request(2));
    const later = f.schedules.create(owner, { ...criteria, text: "Tomorrow", delay_seconds: 86_400 }, request(3));
    f.now.value = second.next_run;
    const [wake] = f.schedules.due(), [one, two] = f.schedules.pending(wake);
    const claims = f.schedules.claim(wake, [one]);
    assert.equal(f.schedules.get(owner, later.id)?.active_run, null);
    assert.equal(f.schedules.nextWake("a"), later.next_run);
    assert.ok(f.schedules.complete(claims, () => {}, done(first.id)));
    f.schedules.release(wake);
    assert.equal(f.schedules.nextWake("a"), f.now.value + 1);
    assert.deepEqual(f.schedules.claim(wake, [two]), []);
    f.now.value++;
    const [review] = take(f.schedules);
    assert.equal(review.schedule.verification_run_id, claims[0].run_id);
    assert.ok(f.schedules.complete([review], () => {}, done(first.id)));
    f.now.value = second.next_run + 70 * 60_000;
    const [retry] = take(f.schedules);
    assert.equal(retry.schedule.id, second.id);
    assert.equal(retry.occurrence_at, f.now.value);
    assert.equal(f.schedules.nextWake("a"), later.next_run);
  } finally { f.close(); }
});

test("an aligned wake can continue silently, change its delay, report progress and stop", () => {
  const f = fixture();
  try {
    const task = f.schedules.create(owner, { ...criteria, text: "Prepare a summary in stages" }, request(1));
    assert.equal(task.next_run, f.now.value + 70 * 60_000);
    assert.equal(task.source, "owner");
    assert.deepEqual(f.schedules.due(), []);
    f.now.value = task.next_run;
    assert.equal(f.schedules.due().length, 1);
    const [first] = take(f.schedules);
    assert.deepEqual(f.schedules.due(), []);
    assert.equal(f.schedules.complete([first], () => assert.fail(), {
      tasks: [{ id: task.id, status: "continue", progress: "Outline ready", message: null, next_check: 0 }],
    }), true);
    f.now.value += 70 * 60_000;
    const [second] = take(f.schedules);
    assert.notEqual(second.txn_id, first.txn_id);
    assert.equal(second.schedule.progress, "Outline ready");
    f.now.value += 15_000;
    const queued: string[] = [];
    const enqueue = (_: unknown, message: string) => queued.push(message);
    assert.equal(f.schedules.complete([second], enqueue, {
      tasks: [{ id: task.id, status: "continue", progress: "Drafted", message: "Draft ready", next_check: 43 }],
    }), true);
    assert.equal(f.schedules.nextWake("a"), second.occurrence_at + 70 * 60_000);
    assert.deepEqual(f.schedules.due(), []);
    f.now.value += 3 * 86_400_000;
    const [wake] = f.schedules.due();
    assert.equal(wake.target, "a");
    const last = take(f.schedules);
    assert.equal(f.schedules.complete(last, enqueue, done(task.id)), true);
    assert.equal(f.schedules.complete(last, enqueue, done(task.id)), false);
    assert.equal(f.schedules.get(owner, task.id)!.state, "pending");
    assert.deepEqual(queued, ["Draft ready"]);
    const review = take(f.schedules);
    assert.equal(review[0].schedule.verification_run_id, last[0].run_id);
    assert.notEqual(review[0].txn_id, last[0].txn_id);
    assert.ok(f.schedules.complete(review, enqueue, done(task.id)));
    assert.equal(f.schedules.complete(review, enqueue, done(task.id)), false);
    assert.equal(f.schedules.get(owner, task.id)!.state, "done");
    assert.deepEqual(queued, ["Draft ready", "Completed"]);
    assert.equal(f.schedules.due().length, 0);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM schedule_runs").get()!.n, 4);
    assert.equal(f.db.prepare("SELECT review_of FROM schedule_runs WHERE id=?").get(review[0].run_id)!.review_of, last[0].run_id);
  } finally { f.close(); }
});

test("an edit or cancellation invalidates the proposed completion and its wake", () => {
  const f = fixture();
  try {
    const { schedules } = f;
    const a = schedules.create(owner, { ...criteria, text: "Review chapter one" }, request(1));
    const b = schedules.create(owner, { ...criteria, text: "Review chapter two" }, request(2));
    f.now.value = f.schedules.nextWake("a")!;
    const claims = take(schedules);
    const tasks = claims.map(({ schedule }) => ({ ...done(schedule.id).tasks[0], progress: "Unverified" }));
    schedules.complete(claims, () => assert.fail(), { tasks });
    const pending = schedules.get(owner, a.id)!;
    const receipt = scheduleReceipt(pending, schedules.nextWake("a"));
    assert.equal(receipt.pending_verification, true);
    assert.doesNotMatch(JSON.stringify(receipt), /Unverified|Completed|verification_message|verification_run_id/);
    assert.throws(() => schedules.update(owner, a.id, a.version, { complete: true }), /awaiting completion review/);
    f.now.value++;
    const [wake] = schedules.due(), previous = schedules.pending(wake);
    assert.equal(previous.length, 2);
    const edited = schedules.update(owner, a.id, a.version, { text: "Review all chapters", completion_criteria: "All chapters checked." });
    const cancelled = schedules.cancel(owner, b.id, b.version)!;
    for (const task of [edited, cancelled]) {
      assert.equal(task.verification_message, null);
      assert.equal(task.verification_run_id, null);
    }
    assert.equal(edited.progress, null);
    assert.deepEqual(schedules.claim(wake, previous), []);
    assert.deepEqual(schedules.due(), []);
    f.now.value = edited.next_run;
    const fresh = take(schedules);
    assert.deepEqual(fresh.map(({ schedule }) => schedule.id), [a.id]);
    assert.equal(fresh[0].schedule.completion_criteria, "All chapters checked.");
    schedules.complete(fresh, () => assert.fail(), done(a.id));
    assert.equal(schedules.get(owner, a.id)?.verification_run_id, fresh[0].run_id);
    assert.equal(schedules.get(owner, b.id)?.state, "cancelled");
    f.db.prepare("DELETE FROM agents WHERE id=?").run(owner.agent_id);
    assert.equal(f.db.prepare("SELECT count(*) n FROM schedule_runs").get()!.n, 0);
    assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { f.close(); }
});

test("only a proposal for the same task and version can be reviewed", () => {
  const f = fixture();
  try {
    const { schedules } = f;
    const a = schedules.create(owner, { ...criteria, text: "First" }, request(1));
    const b = schedules.create(owner, { ...criteria, text: "Second" }, request(2));
    f.now.value = f.schedules.nextWake("a")!;
    const claims = take(schedules);
    schedules.complete(claims, () => assert.fail(), { tasks: [...done(a.id).tasks, ...done(b.id).tasks] });
    f.db.prepare("UPDATE schedules SET verification_run_id=? WHERE id=?").run(claims[1].run_id, a.id);
    f.db.prepare("UPDATE schedules SET version=version+1 WHERE id=?").run(b.id);
    f.now.value++;
    assert.deepEqual(take(schedules), []);
    for (const task of schedules.list(owner)) {
      assert.equal(task.state, "needs_attention");
      assert.equal(task.verification_message, null);
    }
    assert.equal(schedules.nextWake("a"), null);
  } finally { f.close(); }
});

test("an interrupted review pauses without publishing its draft or replaying the review", () => {
  const f = fixture();
  try {
    const { schedules } = f;
    const task = schedules.create(owner, { ...criteria, text: "Check a report" }, request(1));
    f.now.value = f.schedules.nextWake("a")!;
    const initial = take(schedules);
    schedules.complete(initial, () => assert.fail(), done(task.id));
    f.now.value++;
    const review = take(schedules);
    schedules.recoverInterrupted();
    assert.equal(schedules.complete(review, () => assert.fail(), done(task.id)), false);
    const paused = schedules.get(owner, task.id)!;
    assert.equal(paused.state, "needs_attention");
    assert.equal(paused.verification_run_id, null);
    assert.equal(paused.verification_message, null);
    assert.equal(schedules.nextWake("a"), null);
    const row = f.db.prepare("SELECT review_of,decision,state FROM schedule_runs WHERE id=?").get(review[0].run_id)!;
    assert.deepEqual(Object.values(row), [initial[0].run_id, null, "needs_attention"]);
  } finally { f.close(); }
});

test("an immediate edit after a completed check cannot reuse its transaction ID", () => {
  const f = fixture();
  try {
    const task = f.schedules.create(owner, { ...criteria, text: "Review the next section" }, request(1));
    f.now.value = f.schedules.nextWake("a")!;
    const original = take(f.schedules);
    f.schedules.complete(original, () => assert.fail(), {
      tasks: [{ id: task.id, status: "continue", progress: "Started", message: null, next_check: 40 }],
    });
    f.schedules.update(owner, task.id, task.version, { delay_seconds: 0 });
    assert.equal(f.schedules.nextWake("a"), f.now.value + 70 * 60_000);
    f.now.value = f.schedules.nextWake("a")!;
    const current = take(f.schedules);
    assert.notEqual(current[0].txn_id, original[0].txn_id);
    assert.equal(f.schedules.complete(original, () => assert.fail(), done(task.id)), false);
    assert.equal(f.schedules.complete(current, () => {}, done(task.id)), true);
    const records = f.db.prepare("SELECT task_version,decision,observation FROM schedule_runs ORDER BY occurrence_at").all();
    assert.deepEqual(records.map((run) => Object.values(run)), [[1, "continue", "Started"], [2, "done", null]]);
  } finally { f.close(); }
});

test("restart retains a committed next wake and never reruns an uncertain Agent turn", () => {
  const directory = mkdtempSync(join(tmpdir(), "family-schedules-")), path = join(directory, "application.sqlite"), now = clock();
  let db = open(path);
  try {
    let schedules = new ScheduleStore(db, { now: () => now.value });
    const other = schedules.create(owner, { ...criteria, text: "Check the draft" }, request(2));
    const first = schedules.create(owner, { ...criteria, text: "Review public news", source: "web" }, request(1));
    now.value = other.next_run;
    const [wake] = schedules.due(), [draft, news] = schedules.pending(wake);
    const finished = schedules.claim(wake, [draft]);
    schedules.complete(finished, () => assert.fail(), {
      tasks: [{ id: other.id, status: "continue", progress: "Partial", message: null, next_check: 53 }],
    });
    const active = schedules.claim(wake, [news]);
    db.close(); db = open(path); schedules = new ScheduleStore(db, { now: () => now.value });
    assert.equal(schedules.get(owner, first.id)!.state, "needs_attention");
    assert.match(schedules.get(owner, first.id)!.last_error!, /not rerun automatically/);
    assert.equal(schedules.complete(active, () => assert.fail(), done(first.id)), false);
    assert.equal(schedules.nextWake("a"), now.value + 70 * 60_000);
    assert.deepEqual(schedules.due(), []);
    now.value += 70 * 60_000;
    assert.deepEqual(schedules.due().map((wake) => wake.target), ["a"]);
    const [next] = take(schedules);
    assert.equal(next.schedule.id, other.id);
    assert.equal(next.schedule.progress, "Partial");
    assert.equal(schedules.fail(next, "Review access."), true);
    assert.deepEqual(schedules.due(), []);
    const resumed = schedules.update(owner, other.id, 1, {});
    now.value = resumed.next_run;
    const [retry] = take(schedules);
    assert.equal(retry.schedule.version, resumed.version);
    assert.notEqual(retry.txn_id, next.txn_id);
    assert.equal(schedules.complete([next], () => assert.fail(), done(other.id)), false);
    assert.equal(schedules.complete([retry], () => {}, done(other.id)), true);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a failure in the second delivery rolls back both decisions, run records and the shared wake", () => {
  const f = fixture();
  try {
    const schedules = f.schedules;
    const first = schedules.create(owner, { ...criteria, text: "First goal" }, request(1));
    const second = schedules.create(owner, { ...criteria, text: "Second goal" }, request(2));
    f.now.value = f.schedules.nextWake("a")!;
    const initial = take(schedules);
    assert.ok(schedules.complete(initial, () => assert.fail(), {
      tasks: [
        ...done(first.id).tasks,
        ...done(second.id).tasks,
      ],
    }));
    f.now.value++;
    const claims = take(schedules);
    assert.equal(claims.length, 2);
    assert.equal(claims[1].schedule.verification_run_id, initial[1].run_id);
    const result = {
      tasks: [
        { id: first.id, status: "continue" as const, progress: "First pass", message: "First update", next_check: 90 },
        { id: second.id, status: "done" as const, progress: "Second pass", message: "Second update", next_check: null },
      ],
    };
    const insert = f.db.prepare("INSERT INTO outbox VALUES(?,?)");
    assert.throws(() => schedules.complete(claims, (claim, message) => {
      insert.run(claim.txn_id, message);
      if (claim.schedule.id === second.id) throw new Error("Outbox full");
    }, result), /Outbox full/);
    assert.equal(schedules.nextWake("a"), null);
    assert.equal(f.db.prepare("SELECT count(*) n FROM outbox").get()!.n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM schedule_runs WHERE state='running'").get()!.n, 2);
    assert.equal(f.db.prepare("SELECT count(*) n FROM schedule_runs WHERE state='running' AND (decision IS NOT NULL OR observation IS NOT NULL)").get()!.n, 0);
    assert.ok(schedules.list(owner).every((task) => task.state === "running" && task.progress === null));
    assert.equal(schedules.get(owner, second.id)?.verification_message, "Completed");
    assert.ok(schedules.complete(claims, (claim, message) => insert.run(claim.txn_id, message), result));
    const records = f.db.prepare("SELECT schedule_id,decision,observation FROM schedule_runs WHERE occurrence_at=? ORDER BY observation").all(f.now.value);
    assert.deepEqual(records.map((run) => Object.values(run)), [[first.id, "continue", "First pass"], [second.id, "done", "Second pass"]]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM outbox").get()!.n, 2);
    assert.equal(schedules.get(owner, second.id)?.state, "done");
    assert.equal(schedules.nextWake("a"), first.next_run + 70 * 60_000);
    assert.equal(schedules.complete(claims, () => assert.fail(), result), false);
  } finally { f.close(); }
});

test("recovery separates an uncertain group from tasks never submitted in the same wake", () => {
  const f = fixture();
  try {
    const uncertain = f.schedules.create(owner, { ...criteria, text: "A private check" }, request(1));
    const waiting = f.schedules.create(owner, { ...criteria, text: "Public research", source: "web" }, request(2));
    f.now.value = f.schedules.nextWake("a")!;
    const [wake] = f.schedules.due();
    const [first, second] = f.schedules.pending(wake);
    const claims = f.schedules.claim(wake, [first]);
    assert.equal(f.schedules.nextWake("a"), null);
    assert.equal(f.schedules.get(owner, waiting.id)?.state, "pending");
    f.now.value += 6000;
    f.schedules.recoverInterrupted();
    assert.equal(f.schedules.get(owner, uncertain.id)?.state, "needs_attention");
    assert.equal(f.schedules.complete(claims, () => assert.fail(), done(uncertain.id)), false);
    assert.deepEqual(f.schedules.claim(wake, [second]), []);
    f.now.value = f.schedules.nextWake("a")!;
    const [next] = f.schedules.due();
    assert.notEqual(next.seq, wake.seq);
    const recovered = take(f.schedules);
    assert.deepEqual(recovered.map(({ schedule }) => schedule.id), [waiting.id]);
    assert.ok(f.schedules.complete(recovered, () => assert.fail(), done(waiting.id)));
    f.now.value++;
    assert.ok(f.schedules.complete(take(f.schedules), () => {}, done(waiting.id)));
    assert.equal(f.schedules.nextWake("a"), null);
    assert.equal(f.db.prepare("SELECT count(*) n FROM schedule_runs").get()!.n, 3);
  } finally { f.close(); }
});

test("removing the last continuation during owner review cannot leave a phantom wake", () => {
  const f = fixture();
  try {
    const first = f.schedules.create(owner, { ...criteria, text: "Long check" }, request(1));
    const second = f.schedules.create(owner, { ...criteria, text: "Short check" }, request(2));
    f.now.value = f.schedules.nextWake("a")!;
    const claims = take(f.schedules);
    f.schedules.cancel(owner, first.id, first.version);
    const queued: string[] = [];
    f.schedules.complete(claims, (_claim, message) => queued.push(message), {
      tasks: [
        { id: first.id, status: "continue", progress: "Pending", message: "Obsolete", next_check: 90 },
        { id: second.id, status: "done", progress: "Ready", message: "Ready", next_check: null },
      ],
    });
    assert.equal(queued.length, 0);
    f.now.value++;
    const reviews = take(f.schedules);
    assert.deepEqual(reviews.map(({ schedule }) => schedule.id), [second.id]);
    f.schedules.complete(reviews, (_claim, message) => queued.push(message), done(second.id));
    assert.deepEqual(queued, ["Completed"]);
    assert.equal(f.schedules.nextWake("a"), null);
    assert.equal(f.schedules.get(owner, first.id)?.state, "cancelled");
    assert.equal(f.schedules.get(owner, second.id)?.state, "done");
  } finally { f.close(); }
});

test("the Agent can choose either side of a daylight saving time fold with explicit offsets", () => {
  const f = fixture();
  try {
    f.now.value = Date.parse("2026-11-01T00:00:00Z");
    const goal = { ...criteria, text: "Compare both readings", time_zone: "America/New_York" };
    const first = f.schedules.create(owner, { ...goal, at: "2026-11-01T01:30:00-04:00" }, request(1));
    const second = f.schedules.create(owner, { ...goal, at: "2026-11-01T01:30:00-05:00" }, request(2));
    assert.equal(scheduleLocalTime(first.next_run, first.time_zone), scheduleLocalTime(second.next_run, second.time_zone));
    assert.equal(second.next_run - first.next_run, 3_600_000);
    assert.equal(scheduleReceipt(second, f.schedules.nextWake("a")).next_check, "2026-11-01T06:30:00.000Z");
  } finally { f.close(); }
});

test("one Agent wake can hold a denied room and still claim a different room", () => {
  const f = fixture();
  try {
    const anotherRoom = { ...owner, room_id: "!other-owner-dm:example.org" };
    const invalidRoom = f.schedules.create(owner, { ...criteria, text: "Review the room", delay_seconds: 1 }, request(3));
    const validRoom = f.schedules.create(anotherRoom, { ...criteria, text: "Still deliver", delay_seconds: 30 }, request(4));
    f.schedules.create(second, { ...criteria, text: "Another account", delay_seconds: 1 }, request(2));
    f.now.value = validRoom.next_run;
    const [wake, other] = f.schedules.due();
    const [blocked, valid] = f.schedules.pending(wake);
    assert.deepEqual([blocked.id, valid.id], [invalidRoom.id, validRoom.id]);
    f.schedules.hold(other, [blocked], "Wrong Agent");
    assert.equal(f.schedules.get(owner, invalidRoom.id)!.state, "pending");
    f.schedules.hold(wake, [blocked], "The original room is no longer an encrypted owner-only direct message.");
    assert.equal(f.schedules.get(owner, invalidRoom.id)!.state, "needs_attention");
    assert.deepEqual(f.schedules.claim(wake, [blocked]), []);
    const [claim] = f.schedules.claim(wake, [valid]);
    assert.equal(claim.schedule.room_id, anotherRoom.room_id);
    assert.equal(claim.occurrence_at, validRoom.next_run);
    assert.deepEqual(f.schedules.due(), [other]);
  } finally { f.close(); }
});

test("Agent identity cancellation invalidates all old claims and releases quota without affecting another owner", () => {
  const f = fixture();
  try {
    const jobs = Array.from({ length: 20 }, (_, index) => f.schedules.create(owner, { ...criteria, text: `Old identity ${index}`, delay_seconds: 1 }, request(index)));
    const retained = f.schedules.create(second, { ...criteria, text: "Another owner", delay_seconds: 1 }, request(1));
    f.now.value = retained.next_run;
    const [wake] = f.schedules.due(), reserved = f.schedules.pending(wake);
    const active = f.schedules.claim(wake, [reserved[0]]);
    f.schedules.hold(wake, [reserved[1]], "Room needs review");
    assert.throws(() => f.schedules.create(owner, { ...criteria, text: "Before reset", delay_seconds: 1 }, request(21)), /at most 20/);
    assert.equal(f.schedules.cancelAgent(owner.agent_id), 20);
    assert.equal(f.schedules.cancelAgent(owner.agent_id), 0);
    assert.deepEqual(f.schedules.list(owner), []);
    assert.equal(f.schedules.complete(active, () => { assert.fail("An old identity cannot deliver"); }, done(jobs[0].id)), false);
    assert.equal(f.schedules.get(second, retained.id)!.state, "pending");
    assert.equal(f.schedules.get(owner, jobs[1].id)!.last_error, null);
    const replacement = f.schedules.create({ ...owner, owner_matrix_id: "@new-owner:example.org" }, { ...criteria, text: "New owner", delay_seconds: 1 }, request(21));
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
    const reminder = store.get(owner, "reminder")!, briefing = store.get(owner, "briefing")!;
    assert.equal(reminder.source, null);
    assert.equal(reminder.next_run, now.value);
    assert.equal(reminder.state, "needs_attention");
    assert.equal(briefing.text, "Original goal\nDaily at 12:00 in Asia/Singapore.");
    assert.equal(briefing.source, "web");
    assert.equal(briefing.state, "needs_attention");
    assert.deepEqual(store.due(), []);
    assert.throws(() => store.update(owner, reminder.id, 1, { text: "Unsafe promotion" }), /only be cancelled/);
    assert.equal(db.prepare("SELECT txn_id FROM schedule_runs WHERE id='reminder-run'").get()!.txn_id, "txn-reminder");
    assert.equal(store.cancel(owner, reminder.id, 1)!.state, "cancelled");
    const updated = store.update(owner, briefing.id, 1, { delay_seconds: 7200 });
    assert.equal(updated.text, briefing.text);
    assert.equal(scheduleReceipt(updated, store.nextWake("a")).local_time, "2026-11-06 14:00 Asia/Singapore");
    assert.equal(db.prepare("SELECT state FROM schedule_runs WHERE id='briefing-run'").get()!.state, "needs_attention");
  } finally { db.close(); }
});

test("timing, execution and source combinations reject inconsistent or unbounded arguments", () => {
  const f = fixture();
  try {
    const base = { ...criteria, text: "Task", delay_seconds: 60 } as const;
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
    const [wake] = f.schedules.due(), [reserved] = f.schedules.pending(wake);
    assert.deepEqual(f.schedules.claim(wake, [{ ...reserved, version: 1 }]), [], "a previous version cannot run after an edit");
    const claim = f.schedules.claim(wake, [reserved]);
    assert.throws(() => f.schedules.update(owner, task.id, changed.version, { text: "Too late" }), /running/);
    f.schedules.complete(claim, () => assert.fail(), done(task.id));
    f.now.value++;
    f.schedules.complete(take(f.schedules), () => {}, done(task.id));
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
    const [claim] = take(f.schedules);
    const next = f.now.value + 2 * 86400_000;
    const result = {
      tasks: [{ id: task.id, status: "continue" as const, progress: "Beta announced", message: "Beta", next_check: new Date(next).toISOString() }],
    };
    assert.equal(f.schedules.complete([{ ...claim, txn_id: "stale" }], () => assert.fail(), result), false);
    for (const time of ["invalid", "2026-12-10T10:00:00", "2027-02-30T12:00:00Z", new Date(f.now.value).toISOString(),
      -1, 0.5, 8_640_000_000_000, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => f.schedules.complete([claim], () => assert.fail(), { tasks: [{ ...result.tasks[0], next_check: time }] }));
    }
    assert.throws(() => f.schedules.complete([claim], ({ txn_id: txn }, message) => {
      f.db.prepare("INSERT INTO outbox VALUES(?,?)").run(txn, message);
      throw new Error("Enqueue failed");
    }, result), /Enqueue failed/);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM outbox").get()!.n, 0);
    assert.equal(f.schedules.get(owner, task.id)!.progress, null);
    assert.equal(f.schedules.get(owner, task.id)!.state, "running");
    assert.equal(f.schedules.complete([claim], ({ txn_id: txn }, message) => f.db.prepare("INSERT INTO outbox VALUES(?,?)").run(txn, message), result), true);
    const updated = f.schedules.get(owner, task.id)!;
    assert.equal(updated.progress, "Beta announced");
    assert.equal(updated.next_run, next);
    assert.equal(f.schedules.nextWake("a"), next);
    assert.equal(updated.state, "pending");
    assert.equal(updated.text, task.text);
    assert.equal(f.schedules.complete([claim], () => assert.fail(), result), false);
    f.now.value = next;
    const [second] = take(f.schedules);
    assert.notEqual(second.txn_id, claim.txn_id);
    f.schedules.cancel(owner, task.id);
    assert.equal(f.schedules.complete([second], () => assert.fail(), result), false);
    assert.equal(f.schedules.get(owner, task.id)!.state, "cancelled");
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM schedule_runs").get()!.n, 2);
  } finally { f.close(); }
});
