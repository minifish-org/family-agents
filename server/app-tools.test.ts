import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import { TaskActor } from "./task-actor.js";
import { applicationTools, familyToolDefinitions, readOnlyToolDefinitions } from "./app-tools.js";
import type { ScheduleScope } from "./schedules.js";
import type { RuntimeToolResult } from "./runtime.js";

const scope: ScheduleScope = {
  agent_id: "a", room_id: "!owner-dm:example.org", homeserver: "https://matrix.example.org",
  agent_matrix_id: "@assistant:example.org", owner_matrix_id: "@owner:example.org",
};
const foreign = { ...scope, agent_id: "b", room_id: "!second-dm:example.org", agent_matrix_id: "@second:example.org", owner_matrix_id: "@second-owner:example.org" };
const decode = (result: RuntimeToolResult) => JSON.parse(result.text);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "family-task-tools-"));
  const now = { value: Date.parse("2026-11-06T04:00:00Z") };
  const store = new Store(dir, () => now.value), tasks = new TaskActor(store);
  store.saveSettings({ ...store.settings(), homeserver: scope.homeserver });
  for (const identity of [scope, foreign]) {
    const person = store.addPerson(identity.owner_matrix_id, "Owner");
    store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES(?,?,?,'Assistant')")
      .run(identity.agent_id, person.id, identity.agent_matrix_id);
  }
  const controller = new AbortController();
  const make = (overrides: Partial<Parameters<typeof applicationTools>[1]> = {}) => applicationTools(tasks, {
    scope, source_event_id: "$owner-message", origin: "owner",
    async check() {}, ...overrides,
  });
  const context = (callId = "call-1") => ({ callId, signal: controller.signal });
  return { now, tasks, schedules: store.schedules, controller, make, context,
    close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("only task tools are available by default and reject extra fields", () => {
  assert.deepEqual(familyToolDefinitions.map((tool) => tool.name), [
    "task_create", "task_list", "task_update", "task_cancel",
  ]);
  for (const tool of familyToolDefinitions) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

test("tool contracts contain no references to tool names or scheduling policy", () => {
  const tools = [...familyToolDefinitions, ...readOnlyToolDefinitions];
  const metadata = JSON.stringify(tools.map(({ description, inputSchema }) => ({ description, inputSchema })));
  for (const { name } of tools) assert.equal(metadata.includes(name), false);
  assert.doesNotMatch(metadata, /fixed reminder|61 minutes|10-minute|functions\.exec|ALL_TOOLS/i);
});

test("Codex can delegate work without asking the owner for a schedule", async () => {
  const f = fixture();
  try {
    const tools = f.make();
    const schema = familyToolDefinitions[0].inputSchema;
    assert.deepEqual(schema.required, ["text", "completion_criteria"]);
    for (const completion_criteria of [undefined, null, "  ", "x".repeat(1025)]) {
      await assert.rejects(tools.execute("task_create", { text: "Review the plan", completion_criteria }, f.context()), /Completion criteria/);
    }
    assert.deepEqual(f.schedules.due(), []);
    for (const [key, value] of Object.entries({ action: "message", schedule: "daily", interval_minutes: 10, time: "10:30", gmail_query: "in:inbox", gmail_empty_delay_seconds: 60 })) {
      assert.ok(!Object.hasOwn(schema.properties as object, key));
      await assert.rejects(tools.execute("task_create", { text: "Do not save", [key]: value }, f.context()), /unsupported/);
    }
    await assert.rejects(tools.execute("task_create", { text: "Do not save", source: "gmail" }, f.context()), /web or owner/);
    const task = decode(await tools.execute("task_create", { text: "Review the plan", completion_criteria: "All plan items have been checked." }, f.context()));
    assert.equal(task.completion_criteria, "All plan items have been checked.");
    assert.equal(Date.parse(task.agent_wake), f.now.value + 70 * 60_000);
    assert.equal(task.source, "owner");
    assert.equal(Object.hasOwn(task, "action"), false);
    assert.equal(Object.hasOwn(task, "schedule"), false);
    assert.deepEqual(f.schedules.due(), []);
  } finally { f.close(); }
});

test("Codex can set a wake beyond one year at creation, on edit and after a turn", async () => {
  const f = fixture();
  try {
    for (const tool of familyToolDefinitions.filter((t) => t.name === "task_create" || t.name === "task_update")) {
      const fields = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
      assert.equal(fields.delay_seconds.maximum, undefined);
    }
    const tools = f.make();
    const delay = 366 * 86400;
    const task = decode(await tools.execute("task_create", { text: "Review the next renewal", completion_criteria: "The next renewal date has been confirmed.", delay_seconds: delay }, f.context()));
    assert.equal(Date.parse(task.agent_wake), f.now.value + delay * 1000);
    const at = "2030-11-07T19:00:00Z";
    const updated = decode(await tools.execute("task_update", { id: task.id, version: task.version, at }, f.context("edit")));
    assert.equal(Date.parse(updated.agent_wake), Date.parse(at));
    f.now.value = Date.parse(at);
    for (const next_check of [delay, "2036-11-07T19:00:00Z"]) {
      const [wake] = f.schedules.due(), claims = f.schedules.claim(wake, f.schedules.pending(wake));
      f.schedules.complete(claims, () => assert.fail(), {
        tasks: [{ id: task.id, status: "continue", progress: null, message: null, next_check }],
      });
      f.now.value = typeof next_check === "number" ? f.now.value + delay * 1000 : Date.parse(next_check);
      assert.equal(f.schedules.nextWake(scope.agent_id), f.now.value);
    }
  } finally { f.close(); }
});

test("a new task can copy a compatible check from task_list without moving earlier work", async () => {
  const f = fixture();
  try {
    const tools = f.make();
    f.now.value += 137;
    const first = decode(await tools.execute("task_create", { text: "Watch receipts", completion_criteria: "Until the owner stops receipt monitoring.", delay_seconds: 7200 }, f.context()));
    const earlier = decode(await tools.execute("task_create", { text: "Review notes", completion_criteria: "The notes have been reviewed.", delay_seconds: 60 }, f.context("notes")));
    f.now.value += 5103;
    const tasks = decode(await tools.execute("task_list", {}, f.context("list")));
    const match = tasks.find((task: any) => task.id === first.id);
    assert.equal(match.next_check, first.next_check);
    assert.equal(match.agent_wake, earlier.next_check);
    const second = decode(await tools.execute("task_create", { text: "Watch bookings", completion_criteria: "Until the owner stops booking monitoring.", at: match.next_check }, f.context("second")));
    assert.equal(second.next_check, first.next_check);
    assert.equal(second.agent_wake, earlier.next_check);
    await tools.execute("task_cancel", { id: earlier.id, version: earlier.version }, f.context("cancel"));
    f.now.value = Date.parse(first.next_check);
    const wakes = f.schedules.due();
    assert.equal(wakes.length, 1);
    assert.deepEqual(f.schedules.pending(wakes[0]).map((task) => task.id), [first.id, second.id]);
  } finally { f.close(); }
});

test("one owner task API creates, lists, edits and cancels offline and web tasks", async () => {
  const f = fixture();
  try {
    const tools = f.make();
    const input = { text: "Review the packing list", completion_criteria: "All packing list items have been checked.", delay_seconds: 60, time_zone: "Asia/Singapore" };
    const created = decode(await tools.execute("task_create", input, f.context()));
    assert.equal(created.saved, true);
    assert.equal(created.local_time, "2026-11-06 13:10 Asia/Singapore");
    assert.ok(created.id && !created.room_id && !created.owner_matrix_id);
    f.now.value += 120_000;
    const duplicate = decode(await tools.execute("task_create", input, f.context()));
    assert.deepEqual(duplicate, created);
    await assert.rejects(tools.execute("task_create", { ...input, text: "Different" }, f.context()), /different details/);
    const briefing = decode(await tools.execute("task_create", {
      source: "web", text: "Singapore weather and current news at 7 each morning", completion_criteria: "Until the owner ends the daily briefing.", at: "2026-11-07T07:00:00+08:00",
    }, f.context("briefing")));
    assert.equal(briefing.source, "web");
    const listed = decode(await tools.execute("task_list", {}, f.context("list")));
    assert.deepEqual(listed.map((item: any) => item.id), [created.id, briefing.id]);
    const ref = { id: created.id, version: created.version };
    await assert.rejects(tools.execute("task_update", { ...ref, text: "Review the itinerary" }, f.context("goal")), /Completion criteria/);
    const changed = decode(await tools.execute("task_update", { ...ref, at: "2026-11-07T09:00:00+08:00" }, f.context("edit")));
    assert.equal(changed.completion_criteria, input.completion_criteria);
    assert.equal(changed.id, created.id);
    assert.equal(changed.next_check, "2026-11-07T01:00:00.000Z");
    assert.equal(changed.local_time, "2026-11-07 09:00 Asia/Singapore");
    assert.equal(changed.agent_wake, briefing.next_check);
    assert.notEqual(changed.agent_wake, changed.next_check);
    assert.equal(listed[0].agent_wake, listed[1].agent_wake);
    assert.equal(changed.version, ref.version + 1);
    await assert.rejects(tools.execute("task_update", { ...ref, delay_seconds: 712 }, f.context("stale")), /changed/);
    await assert.rejects(tools.execute("task_cancel", ref, f.context("stale-cancel")), /changed/);
    for (const task of [changed, briefing]) {
      const args = { id: task.id, version: task.version };
      const cancelled = decode(await tools.execute("task_cancel", args, f.context("cancel-" + task.id)));
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.agent_wake, undefined);
      assert.deepEqual(decode(await tools.execute("task_cancel", args, f.context("cancel-" + task.id))), cancelled);
    }
    assert.deepEqual(decode(await tools.execute("task_list", {}, f.context("empty"))), []);
  } finally { f.close(); }
});

test("the owner can answer a paused task or confirm completion without providing a new time", async () => {
  const f = fixture();
  try {
    const tools = f.make();
    const saved = decode(await tools.execute("task_create", { text: "Help me plan the trip", completion_criteria: "The owner confirms the trip plan." }, f.context()));
    const pause = () => {
      f.now.value = f.schedules.nextWake("a")!;
      const [wake] = f.schedules.due(), claims = f.schedules.claim(wake, f.schedules.pending(wake));
      f.schedules.complete(claims, () => {}, {
        tasks: [{ id: saved.id, status: "ask", message: "Which city?", progress: null, next_check: null }],
      });
    };
    pause();
    const resumed = decode(await tools.execute("task_update", {
      id: saved.id, version: saved.version, owner_update: "Singapore",
    }, f.context("reply")));
    assert.match(resumed.progress, /Singapore/);
    assert.equal(resumed.state, "pending");
    pause();
    const completed = decode(await tools.execute("task_update", {
      id: saved.id, version: resumed.version, complete: true,
    }, f.context("confirm")));
    assert.equal(completed.state, "done");
    assert.deepEqual(f.schedules.due(), []);
  } finally { f.close(); }
});

test("the web search gate applies when creating or editing a web task and leaves offline work alone", async () => {
  const f = fixture();
  try {
    const tools = f.make({ requireWeb: () => { throw new Error("Native Login required"); } });
    const input = { text: "Review the notes", completion_criteria: "The notes have been checked." };
    await assert.rejects(tools.execute("task_create", { ...input, source: "web" }, f.context()), /Native Login/);
    const task = decode(await tools.execute("task_create", input, f.context("owner")));
    await assert.rejects(tools.execute("task_update", { id: task.id, version: task.version, source: "web" }, f.context("edit")), /Native Login/);
    assert.equal(f.schedules.get(scope, task.id)!.source, "owner");
  } finally { f.close(); }
});

test("task lookup and mutations cannot cross owner, room, homeserver or Agent boundaries", async () => {
  const f = fixture();
  try {
    const { id, version } = decode(await f.make().execute("task_create", {
      text: "Review private notes", completion_criteria: "All private notes have been checked.", delay_seconds: 60,
    }, f.context()));
    for (const wrongScope of [foreign, { ...scope, room_id: "!elsewhere:example.org" }, { ...scope, homeserver: "https://other.example.org" },
      { ...scope, owner_matrix_id: "@intruder:example.org" }, { ...scope, agent_matrix_id: "@different-bot:example.org" }]) {
      const tools = f.make({ scope: wrongScope, source_event_id: "$different-message" });
      assert.deepEqual(decode(await tools.execute("task_list", {}, f.context())), []);
      await assert.rejects(tools.execute("task_cancel", { id, version }, f.context()), /not found/);
      await assert.rejects(tools.execute("task_update", { id, version, text: "Changed" }, f.context()), /not found/);
    }
    assert.equal(f.schedules.get(scope, id)!.state, "pending");
    assert.equal(f.schedules.get(scope, id)!.version, 1);
  } finally { f.close(); }
});

test("untrusted scheduled content cannot create, edit, complete or cancel tasks", async () => {
  const f = fixture();
  try {
    const tools = f.make({ origin: "wake", source_event_id: "scheduled:run-1" });
    const input = { text: "Keep this task", completion_criteria: "The owner closes the task.", delay_seconds: 60 };
    const { id, version } = decode(await f.make().execute("task_create", input, f.context()));
    for (const [name, args] of [
      ["task_create", input], ["task_update", { id, version, text: "Changed" }],
      ["task_update", { id, version, complete: true }], ["task_cancel", { id, version }],
    ] as const) await assert.rejects(tools.execute(name, args, f.context()), /unavailable/);
    const web = f.make();
    web.onRetrieval!();
    await assert.rejects(web.execute("task_cancel", { id, version }, f.context()), /cannot change tasks/);
    assert.equal(f.schedules.list(scope).length, 1);
    assert.equal(f.schedules.get(scope, id)!.text, input.text);
  } finally { f.close(); }
});

test("active owner checks and cancellation prevent scheduling and late mail results", async () => {
  const f = fixture();
  try {
    const missing = applicationTools(f.tasks);
    assert.deepEqual(missing.definitions, []);
    await assert.rejects(missing.execute("task_list", {}, f.context()), /active owner message/);
    const inactive = f.make({ check: async () => { throw new Error("Owner room is no longer valid"); } });
    await assert.rejects(inactive.execute("task_create", { text: "Do not save", delay_seconds: 1 }, f.context()), /no longer valid/);
    assert.equal(f.schedules.list(scope).length, 0);
    const duringCheck = new AbortController();
    const aborted = f.make({ check: async () => { duringCheck.abort(); } });
    await assert.rejects(aborted.execute("task_create", { text: "Do not save", delay_seconds: 1 }, { callId: "aborted", signal: duringCheck.signal }), { name: "AbortError" });
    assert.equal(f.schedules.list(scope).length, 0);
    const duringLookup = new AbortController();
    const late = f.make({ gmail: async () => { duringLookup.abort(); return { text: "private" }; } });
    await assert.rejects(late.execute("gmail_read", { message_id: "abc" }, { callId: "late-read", signal: duringLookup.signal }), { name: "AbortError" });
    f.controller.abort();
    await assert.rejects(f.make().execute("task_list", {}, f.context()), { name: "AbortError" });
  } finally { f.close(); }
});

test("unknown tools and arguments cannot spoof routing or introduce executable programs", async () => {
  const f = fixture();
  try {
    const tools = f.make();
    await assert.rejects(tools.execute("run_shell", { command: "forbidden" }, f.context()), /unavailable/);
    for (const input of [null, "invalid", [], 1]) await assert.rejects(tools.execute("task_list", input, f.context()), /arguments must be an object/);
    for (const [name, input] of [
      ["task_create", { text: "No spoofing", delay_seconds: 60, agent_id: "b" }],
      ["task_list", { owner_matrix_id: foreign.owner_matrix_id }],
      ["task_cancel", { id: "unknown", code: "forbidden" }],
      ["task_update", { query: "No extra data", time: "07:00", room_id: foreign.room_id }],
      ["task_list", { source_event_id: "$forged" }],
      ["task_update", { id: "unknown", command: "forbidden" }],
    ] as const) await assert.rejects(tools.execute(name, input, f.context()), /unsupported|unknown|argument/i);
    assert.deepEqual(f.schedules.list(scope), []);
  } finally { f.close(); }
});
