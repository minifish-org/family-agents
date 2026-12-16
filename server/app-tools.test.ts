import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import { TaskActor } from "./task-actor.js";
import { applicationTools, familyToolDefinitions } from "./app-tools.js";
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
  let checks = 0;
  const make = (overrides: Partial<Parameters<typeof applicationTools>[1]> = {}) => applicationTools(tasks, {
    scope, source_event_id: "$owner-message", allowScheduling: true,
    check: async () => { checks++; }, ...overrides,
  });
  const context = (callId = "call-1") => ({ callId, signal: controller.signal });
  return { now, tasks, schedules: store.schedules, controller, make, context, checks: () => checks,
    close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("the application exposes only the six fixed family tools with bounded object schemas", () => {
  assert.deepEqual(familyToolDefinitions.map((tool) => tool.name), [
    "task_create", "task_list", "task_update", "task_cancel", "export_file", "python_analyze",
  ]);
  assert.equal(new Set(familyToolDefinitions.map((tool) => tool.name)).size, 6);
  for (const tool of familyToolDefinitions) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const python = familyToolDefinitions.find((tool) => tool.name === "python_analyze")!;
  const names = Object.keys(python.inputSchema.properties as object);
  assert.ok(!names.includes("code") && !names.includes("path") && !names.includes("command"));
});

test("one owner task API creates, lists, edits and cancels messages and web tasks", async () => {
  const f = fixture();
  try {
    const tools = f.make();
    const input = { schedule: "once", action: "message", text: "Bring the school bag", delay_seconds: 60, time_zone: "Asia/Singapore" };
    const created = decode(await tools.execute("task_create", input, f.context()));
    assert.equal(created.saved, true);
    assert.equal(created.local_time, "2026-11-06 12:01 Asia/Singapore");
    assert.ok(created.id && !created.room_id && !created.owner_matrix_id);
    f.now.value += 120_000;
    const duplicate = decode(await tools.execute("task_create", input, f.context()));
    assert.deepEqual(duplicate, created);
    await assert.rejects(tools.execute("task_create", { ...input, text: "Different" }, f.context()), /different details/);
    const briefing = decode(await tools.execute("task_create", {
      schedule: "daily", action: "agent", text: "Singapore weather and current news", time: "07:00",
    }, f.context("briefing")));
    assert.equal(briefing.source, "web");
    const listed = decode(await tools.execute("task_list", {}, f.context("list")));
    assert.deepEqual(listed.map((item: any) => item.id), [created.id, briefing.id]);
    const ref = { id: created.id, version: created.version };
    const changed = decode(await tools.execute("task_update", { ...ref, schedule: "daily", time: "09:00" }, f.context("edit")));
    assert.equal(changed.id, created.id);
    assert.equal(changed.local_time, "2026-11-07 09:00 Asia/Singapore");
    assert.equal(changed.version, ref.version + 1);
    await assert.rejects(tools.execute("task_update", { ...ref, time: "10:00" }, f.context("stale")), /changed/);
    await assert.rejects(tools.execute("task_cancel", ref, f.context("stale-cancel")), /changed/);
    for (const task of [changed, briefing]) {
      const args = { id: task.id, version: task.version };
      const cancelled = decode(await tools.execute("task_cancel", args, f.context("cancel-" + task.id)));
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.scheduled_for, undefined);
      assert.deepEqual(decode(await tools.execute("task_cancel", args, f.context("cancel-" + task.id))), cancelled);
    }
    assert.deepEqual(decode(await tools.execute("task_list", {}, f.context("empty"))), []);
  } finally { f.close(); }
});

test("the web search gate applies when creating or editing a web task and leaves fixed messages alone", async () => {
  const f = fixture();
  try {
    const tools = f.make({ requireWeb: () => { throw new Error("Native Login required"); } });
    const daily = { schedule: "daily", text: "News", time: "08:00" };
    await assert.rejects(tools.execute("task_create", { ...daily, action: "agent" }, f.context()), /Native Login/);
    const task = decode(await tools.execute("task_create", { ...daily, action: "message" }, f.context("message")));
    await assert.rejects(tools.execute("task_update", { id: task.id, version: task.version, action: "agent" }, f.context("edit")), /Native Login/);
    assert.equal(f.schedules.get(scope, task.id)!.action, "message");
  } finally { f.close(); }
});

test("task lookup and mutations cannot cross owner, room, homeserver or Agent boundaries", async () => {
  const f = fixture();
  try {
    const { id, version } = decode(await f.make().execute("task_create", {
      action: "message", schedule: "once", text: "Private reminder", delay_seconds: 60,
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
    const tools = f.make({ allowScheduling: false, source_event_id: "scheduled:run-1" });
    const input = { action: "message", schedule: "once", text: "Keep this reminder", delay_seconds: 60 };
    const { id, version } = decode(await f.make().execute("task_create", input, f.context()));
    for (const [name, args] of [
      ["task_create", input], ["task_update", { id, version, text: "Changed" }],
      ["task_update", { id, version, complete: true }], ["task_cancel", { id, version }],
    ] as const) await assert.rejects(tools.execute(name, args, f.context()), /cannot change tasks/);
    const web = f.make();
    web.onRetrieval!();
    await assert.rejects(web.execute("task_cancel", { id, version }, f.context()), /cannot change tasks/);
    assert.equal(f.schedules.list(scope).length, 1);
    assert.equal(f.schedules.get(scope, id)!.text, input.text);
  } finally { f.close(); }
});

test("active owner checks and cancellation prevent scheduling and late artifact results", async () => {
  const f = fixture();
  try {
    const missing = applicationTools(f.tasks);
    await assert.rejects(missing.execute("task_list", {}, f.context()), /active owner message/);
    const inactive = f.make({ check: async () => { throw new Error("Owner room is no longer valid"); } });
    await assert.rejects(inactive.execute("task_create", { text: "Do not save", delay_seconds: 1 }, f.context()), /no longer valid/);
    assert.equal(f.schedules.list(scope).length, 0);
    const duringCheck = new AbortController();
    const aborted = f.make({ check: async () => { duringCheck.abort(); } });
    await assert.rejects(aborted.execute("task_create", { text: "Do not save", delay_seconds: 1 }, { callId: "aborted", signal: duringCheck.signal }), { name: "AbortError" });
    assert.equal(f.schedules.list(scope).length, 0);
    const afterExport = new AbortController();
    let checks = 0;
    const late = f.make({ check: async () => { if (++checks === 2) afterExport.abort(); } });
    await assert.rejects(late.execute("export_file", { format: "csv", columns: ["item"], rows: [["budget"]] }, { callId: "late-export", signal: afterExport.signal }), { name: "AbortError" });
    f.controller.abort();
    await assert.rejects(f.make().execute("task_list", {}, f.context()), { name: "AbortError" });
  } finally { f.close(); }
});

test("CSV export and fixed Python statistics return bounded results through the application dispatcher", async () => {
  const f = fixture();
  try {
    const tools = f.make();
    const exported = await tools.execute("export_file", { format: "csv", filename: "../../家庭预算.exe", columns: ["项目", "金额"], rows: [["食品", 10], ["交通", 30]] }, f.context("export"));
    assert.equal(exported.files?.length, 1);
    assert.equal(exported.files![0].name, "家庭预算.csv");
    assert.equal(exported.files![0].mimeType, "text/csv");
    assert.match(Buffer.from(exported.files![0].data, "base64").toString("utf8"), /"食品","10"/);
    assert.match(exported.text, /queued/);
    assert.equal(f.checks(), 2);
    const result = await tools.execute("python_analyze", { operation: "describe", rows: [{ amount: 10 }, { amount: 30 }, { amount: null }], columns: ["amount"] }, f.context("statistics"));
    const statistics = decode(result);
    assert.equal(statistics.rows, 3);
    assert.equal(statistics.columns.amount.count, 2);
    assert.equal(statistics.columns.amount.mean, 20);
    assert.equal(statistics.columns.amount.missing, 1);
    assert.deepEqual(result.images, []);
    assert.equal(f.checks(), 4);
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
      ["export_file", { format: "csv", columns: ["x"], rows: [[1]], command: "forbidden" }],
      ["python_analyze", { operation: "describe", rows: [{ x: 1 }], code: "__import__('os').environ" }],
    ] as const) await assert.rejects(tools.execute(name, input, f.context()), /unsupported|unknown|argument/i);
    assert.deepEqual(f.schedules.list(scope), []);
  } finally { f.close(); }
});
