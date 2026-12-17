import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "./store.js";
import { FamilyAgents } from "./family.js";
import { RoutingDenied } from "./gateway.js";
import type { AgentRuntime, RuntimeAgent, RuntimeDefaults, RuntimeReply } from "./runtime.js";
import type { ScheduleScope } from "./schedules.js";

class ScheduledRuntime implements AgentRuntime {
  nativeSearch = true;
  runs: Array<{ agent: RuntimeAgent; text: string }> = [];
  onRun?: (agent: RuntimeAgent, text: string) => Promise<RuntimeReply>;
  nativeWebSearchAvailable() { return this.nativeSearch; }
  async initialize() {}
  async validate(_defaults: RuntimeDefaults) {}
  async models() { return []; }
  async selection() { return { thinking_level: "low", thinking_levels: ["low"] }; }
  async initializeAgent(_agent: RuntimeAgent, _defaults: RuntimeDefaults) {}
  async run(agent: RuntimeAgent, _defaults: RuntimeDefaults, text: string) {
    this.runs.push({ agent, text });
    return this.onRun ? this.onRun(agent, text) : { text: JSON.stringify({ status: "done", message: "Verified news https://example.org/source", progress: null, next_check: null }), images: [], usedWebSearch: true };
  }
  async stopAgent() {}
  async deactivate() {}
  async close() {}
  sanitizeError(error: unknown) { return error instanceof Error ? error.message : String(error); }
}

class ScheduledGateway extends EventEmitter {
  ready = true;
  validRooms = new Set(["!dm:example.org", "!second-dm:example.org"]);
  failSend = false;
  validations = 0;
  afterValidate?: () => void;
  calls: Array<{ op: string; args: any }> = [];
  async start() {}
  async close() {}
  async request(op: string, args: any) {
    this.calls.push({ op, args });
    if (op === "validate_room") {
      this.validations++;
      if (!this.validRooms.has(args.room_id)) throw new RoutingDenied(502, "The owner room is no longer valid.");
      this.afterValidate?.();
      return { is_direct: true, encrypted: true, members: ["@owner:example.org", "@bot:example.org"] };
    }
    if (this.failSend && ["send_message", "send_media", "send_file"].includes(op)) throw new Error("Temporary Matrix delivery failure.");
    return {};
  }
  sent() { return this.calls.filter((call) => call.op === "send_message"); }
}

function fixture(existing?: { dir: string; now: { value: number } }) {
  const dir = existing?.dir ?? mkdtempSync(join(tmpdir(), "family-schedules-"));
  const now = existing?.now ?? { value: Date.parse("2026-11-06T04:00:00Z") }, store = new Store(dir, () => now.value);
  if (!store.agents().length) {
    const person = store.addPerson("@owner:example.org", "Owner");
    store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('a',?,'@bot:example.org','Assistant','Running')").run(person.id);
    store.setPassword("a", "fixture-password");
    store.saveSettings({ ...store.settings(), homeserver: "https://matrix.example.org", model: "fixture-model" });
  } else store.runtimeStatus("a", "Running");
  const runtime = new ScheduledRuntime(), gateway = new ScheduledGateway();
  const family = new FamilyAgents(store, gateway as any, runtime as any);
  gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
  const scope: ScheduleScope = {
    agent_id: "a", room_id: "!dm:example.org", homeserver: "https://matrix.example.org",
    agent_matrix_id: "@bot:example.org", owner_matrix_id: "@owner:example.org",
  };
  const request = (index: number) => ({ source_event_id: `$owner-${index}`, call_id: `call-${index}` });
  const reminder = (index = 1, selectedScope = scope) => store.schedules.create(selectedScope, { schedule: "once", action: "message", text: `Reminder ${index}`, delay_seconds: 1, time_zone: "Asia/Singapore" }, request(index));
  const briefing = (index = 2) => store.schedules.create(scope, { schedule: "daily", action: "agent", text: "Singapore weather and today's headlines", time: "12:01", time_zone: "Asia/Singapore" }, request(index));
  return {
    dir, now, store, runtime, gateway, family, scope, request, reminder, briefing,
    async close(remove = true) { await family.close(); if (remove) rmSync(dir, { recursive: true, force: true }); },
  };
}

test("briefings finish typing cleanup before publishing a result or failure", async () => {
  for (const fail of [false, true]) {
    const f = fixture();
    let finishStop!: () => void;
    const pendingStop = new Promise<void>((resolve) => { finishStop = resolve; });
    const request = f.gateway.request.bind(f.gateway);
    let stopping = false, completed = false;
    f.gateway.request = async (op, args) => {
      const response = await request(op, args);
      if (op === "set_typing" && !args.typing) { stopping = true; await pendingStop; }
      return response;
    };
    if (fail) f.runtime.onRun = async () => { throw new Error("The briefing provider failed."); };
    const schedule = f.briefing();
    f.now.value += 60_000;
    const polling = f.family.pollScheduled().then(() => { completed = true; });
    try {
      for (let index = 0; index < 150 && !stopping; index++) await delay(2);
      assert.equal(stopping, true);
      assert.equal(completed, false, "The scheduled run retains its queue until typing stops.");
      assert.equal(f.gateway.sent().length, 0);
      assert.equal(f.store.outbox("a").length, 0);
      finishStop();
      await polling;
      assert.deepEqual(f.gateway.calls.filter((call) => call.op === "set_typing").map((call) => call.args.typing), [true, false]);
      assert.equal(f.gateway.sent().length, 1);
      assert.match(f.gateway.sent()[0].args.text, fail ? /briefing provider failed/ : /Verified news/);
      assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, fail ? "needs_attention" : "pending");
    } finally { finishStop(); await polling; await f.close(); }
  }
});

test("due reminders do not call a model and retry delivery with the same transaction after restart", async () => {
  let f = fixture();
  try {
    const schedule = f.reminder();
    f.now.value += 2000;
    f.gateway.failSend = true;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing").length, 0);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "done");
    const first = f.gateway.sent()[0];
    assert.match(first.args.text, /Reminder 1/);
    assert.equal(first.args.markdown, false);
    assert.match(first.args.txn_id, /^schedule-/);
    assert.equal(f.store.outbox("a").length, 1);
    const previous = { dir: f.dir, now: f.now };
    await f.close(false);
    f = fixture(previous);
    await f.family.restore();
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.gateway.sent()[0].args.txn_id, first.args.txn_id);
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing").length, 0);
    assert.equal(f.store.outbox("a").length, 0);
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
  } finally { await f.close(); }
});

test("reminders and briefings created in a thread return there after restart", async () => {
  let f = fixture();
  let conversationId: string | undefined;
  try {
    f.runtime.onRun = async (agent) => {
      conversationId = agent.conversationId;
      const signal = new AbortController().signal;
      await agent.tools!.execute("task_create", { schedule: "once", action: "message", text: "Collect the clothes", delay_seconds: 30 }, { callId: "reminder", signal });
      await agent.tools!.execute("task_create", { schedule: "daily", action: "agent", text: "Singapore weather", time: "12:01" }, { callId: "briefing", signal });
      return { text: "Schedules saved", images: [] };
    };
    await f.family.matrix.receive({
      agent_id: "a", sender: f.scope.owner_matrix_id, room_id: f.scope.room_id, event_id: "$thread-request",
      thread_root_id: "$thread-root", thread_root_body: "Home plans", is_direct: true,
      members: [f.scope.owner_matrix_id, f.scope.agent_matrix_id], body: "Set a reminder and a daily briefing here.",
    });
    assert.match(conversationId!, /^[0-9a-f]{64}$/);
    const previous = { dir: f.dir, now: f.now };
    await f.close(false);
    f = fixture(previous);
    await f.family.restore();
    f.now.value += 60_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.runtime.runs[0].agent.conversationId, conversationId);
    const sent = f.gateway.sent();
    assert.equal(sent.length, 2);
    assert.ok(sent.some(({ args }) => args.text.includes("Collect the clothes")));
    assert.ok(sent.some(({ args }) => args.text.includes("Verified news")));
    assert.ok(sent.every(({ args }) => args.thread_root_id === "$thread-root" && args.reply_to_event_id === "$thread-request"));
  } finally { await f.close(); }
});

test("stopped Agents pause reminders, while a connected Agent with a model error can still receive them", async () => {
  const f = fixture();
  try {
    const schedule = f.reminder();
    await f.family.lifecycle("a", "stop", f.store.agent("a").version);
    f.now.value += 3 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 0);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "pending");
    await f.family.lifecycle("a", "start", f.store.agent("a").version);
    f.store.runtimeStatus("a", "Error", "The model is unavailable, but Matrix is connected.");
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /Delayed reminder/);
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "done");
  } finally { await f.close(); }
});

test("room failures do not block another reminder and captured routing prevents old-server outbox delivery", async () => {
  const f = fixture();
  try {
    const blocked = f.reminder(1), otherScope = { ...f.scope, room_id: "!second-dm:example.org" }, valid = f.reminder(2, otherScope);
    f.now.value += 1000;
    f.gateway.validRooms.delete(f.scope.room_id);
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, blocked.id)!.state, "pending");
    assert.equal(f.store.schedules.get(otherScope, valid.id)!.state, "done");
    assert.deepEqual(f.gateway.sent().map((call) => call.args.room_id), [otherScope.room_id]);
    f.gateway.failSend = true;
    const pending = f.reminder(3, otherScope);
    f.now.value += 1000;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(otherScope, pending.id)!.state, "done");
    assert.equal(f.store.outbox("a").length, 1);
    const attempts = f.gateway.sent().length;
    f.gateway.failSend = false;
    f.store.saveSettings({ ...f.store.settings(), homeserver: "https://new.example.org" });
    await f.family.refreshRuntimeAgents();
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, attempts);
    assert.equal(f.store.outbox("a").length, 0);
  } finally { await f.close(); }
});

test("a transition before reminder persistence returns the claim safely for a later poll", async () => {
  const f = fixture();
  try {
    const schedule = f.reminder();
    f.now.value += 1000;
    f.gateway.afterValidate = () => { if (f.gateway.validations === 2) f.family.transitioning = true; };
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "pending");
    assert.equal(f.gateway.sent().length, 0);
    f.family.transitioning = false;
    f.gateway.afterValidate = undefined;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "done");
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.runtime.runs.length, 0);
  } finally { f.family.transitioning = false; await f.close(); }
});

test("a verified briefing uses the captured owner context and cannot schedule new work", async () => {
  const f = fixture();
  try {
    const schedule = f.briefing();
    f.now.value += 60_000;
    f.runtime.onRun = async (agent, text) => {
      assert.match(text, /Singapore weather/);
      assert.match(text, /native search_query/);
      assert.equal(agent.taskSource, "web");
      assert.equal(agent.tools, undefined);
      return { text: JSON.stringify({ status: "done", message: "Verified current news https://example.org/today", progress: null, next_check: null }), images: [], usedWebSearch: true };
    };
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /Verified current news/);
    assert.equal(f.gateway.sent()[0].args.markdown, true);
    assert.equal(f.store.schedules.list(f.scope).filter((task) => task.action === "message").length, 0);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "pending");
    assert.ok(f.store.schedules.get(f.scope, schedule.id)!.next_run > f.now.value);
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
  } finally { await f.close(); }
});

test("briefings require native live search and reject answers without verified web results without retrying inference", async () => {
  const f = fixture();
  try {
    const unavailable = f.briefing(1);
    f.runtime.nativeSearch = false;
    f.now.value += 60_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.store.schedules.get(f.scope, unavailable.id)!.state, "needs_attention");
    assert.match(f.gateway.sent()[0].args.text, /Native Login/);
    f.runtime.nativeSearch = true;
    const noProof = f.store.schedules.create(f.scope, { schedule: "daily", action: "agent", text: "Current news", time: "12:02", time_zone: "Asia/Singapore" }, f.request(2));
    f.runtime.onRun = async () => ({ text: "Unverified current news from memory", images: [], usedWebSearch: false });
    f.now.value += 60_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.store.schedules.get(f.scope, noProof.id)!.state, "needs_attention");
    assert.ok(f.gateway.sent().every((call) => !call.args.text.includes("Unverified current news from memory")));
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    f.runtime.onRun = async (agent) => {
      const saved = await taskTool(agent, "task_update", { id: noProof.id, version: noProof.version });
      assert.equal(saved.state, "pending");
      assert.equal(saved.time, "12:02");
      return { text: "Your daily news check will resume tomorrow.", images: [] };
    };
    await f.family.matrix.receive(ownerMessage(f, 3, "Resume my daily news check."));
    assert.equal(f.store.schedules.get(f.scope, noProof.id)!.next_run_local, "2026-11-07 12:02 Asia/Singapore");
  } finally { await f.close(); }
});

test("interrupted briefing execution is not automatically resumed after restarting FamilyAgents", async () => {
  let f = fixture();
  try {
    const schedule = f.briefing();
    f.now.value += 60_000;
    assert.ok(f.store.schedules.claim(schedule.id, f.scope));
    const previous = { dir: f.dir, now: f.now };
    await f.close(false);
    f = fixture(previous);
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.gateway.sent().length, 0);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "needs_attention");
    assert.match(f.store.schedules.get(f.scope, schedule.id)!.last_error!, /not rerun automatically/);
  } finally { await f.close(); }
});

test("reminders are delivered once during a long owner reply without waiting for its model turn", { timeout: 5000 }, async () => {
  const f = fixture();
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; }), pending = new Promise<void>((resolve) => { finish = resolve; });
  let ownerReply: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    f.runtime.onRun = async () => { entered(); await pending; return { text: "The long owner reply completed.", images: [] }; };
    ownerReply = f.family.matrix.receive({ agent_id: "a", event_id: "$long-owner-message", room_id: f.scope.room_id,
      sender: f.scope.owner_matrix_id, body: "Process this request", is_direct: true,
      members: [f.scope.owner_matrix_id, f.scope.agent_matrix_id] });
    await started;
    const reminder = f.reminder();
    f.now.value += 1000;
    await Promise.race([
      Promise.all([f.family.pollScheduled(), f.family.pollScheduled(), f.family.pollScheduled()]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The reminder waited behind the model turn.")), 500); }),
    ]);
    clearTimeout(timer);
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /Reminder 1/);
    assert.equal(f.store.schedules.get(f.scope, reminder.id)!.state, "done");
    assert.equal(f.runtime.runs.length, 1);
    finish(); await ownerReply;
    assert.equal(f.gateway.sent().length, 2);
    assert.equal(f.gateway.sent().filter((call) => call.args.text.includes("Reminder 1")).length, 1);
  } finally {
    clearTimeout(timer); finish(); await ownerReply?.catch(() => {}); await f.close();
  }
});

test("startup restores Matrix and due reminders despite unavailable model authentication without clearing the runtime error", async () => {
  const f = fixture();
  try {
    const reminder = f.reminder();
    f.now.value += 1000;
    f.gateway.emit("event", { event: "status", agent_id: "a", status: "stopped" });
    f.runtime.initializeAgent = async () => { throw new Error("Selected model authorization expired."); };
    await f.family.restore();
    assert.equal(f.gateway.calls.filter((call) => call.op === "start").length, 1);
    assert.equal(f.store.agent("a").status, "Error");
    assert.match(f.store.agent("a").error!, /authorization expired/);
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /Reminder 1/);
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.store.schedules.get(f.scope, reminder.id)!.state, "done");
    assert.equal(f.store.agent("a").status, "Error");
    assert.match(f.store.agent("a").error!, /authorization expired/);
    f.runtime.initializeAgent = async () => {};
    await f.family.refreshRuntimeAgents();
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.store.agent("a").error, null);
    assert.equal(f.gateway.sent().length, 1);
  } finally { await f.close(); }
});

type Fixture = ReturnType<typeof fixture>;
const ownerMessage = (f: Fixture, index: number, body: string, root?: string) => ({
  agent_id: "a", sender: f.scope.owner_matrix_id, room_id: f.scope.room_id, event_id: f.request(index).source_event_id,
  thread_root_id: root, is_direct: true, members: [f.scope.owner_matrix_id, f.scope.agent_matrix_id], body,
});
async function taskTool(agent: RuntimeAgent, name: string, args: object) {
  const result = await agent.tools!.execute(name, args, { callId: name, signal: new AbortController().signal });
  return JSON.parse(result.text);
}
const release = {
  schedule: "adaptive", action: "agent", source: "web", text: "Notify me only when the public stable release ships.",
  completion_criteria: "The official release page lists a stable version, not a preview.", delay_seconds: 1,
} as const;
const releaseUrl = "https://example.org/releases";
function taskReply(result: object, web = false): RuntimeReply {
  return {
    text: JSON.stringify({ progress: null, next_check: null, message: null, ...result }), images: [],
    ...(web ? { usedWebSearch: true, webSources: [releaseUrl] } : {}),
  };
}

test("a threaded follow-up continues silently across two restarts and finishes with fresh evidence on the original task", async () => {
  let f = fixture();
  try {
    let id = "", conversationId: string | undefined;
    f.runtime.onRun = async (agent) => {
      conversationId = agent.conversationId;
      const saved = await taskTool(agent, "task_create", release);
      id = saved.id;
      return { text: "Monitoring the stable release.", images: [] };
    };
    await f.family.matrix.receive(ownerMessage(f, 1, "Keep checking until the stable version ships.", "$release-thread"));
    assert.ok(id && conversationId);
    for (let check = 1; check <= 3; check++) {
      const task = f.store.schedules.get(f.scope, id)!;
      f.now.value = task.next_run;
      assert.equal(task.checks, check - 1);
      const next = f.now.value + check * 86400_000;
      f.runtime.onRun = async (agent, text) => {
        assert.equal(agent.tools, undefined);
        assert.equal(agent.taskSource, "web");
        assert.equal(agent.conversationId, conversationId);
        const context = JSON.parse(text.split("\n")[1]);
        assert.equal(context.goal, release.text);
        assert.equal(context.completion_criteria, release.completion_criteria);
        assert.equal(context.previous_progress, check === 1 ? null : "Preview " + (check - 1));
        if (check === 3) return taskReply({
          status: "done", progress: "Stable release published " + releaseUrl,
          message: "The [stable release](" + releaseUrl + ") is available.",
        }, true);
        return taskReply({ status: "continue", progress: "Preview " + check, next_check: new Date(next).toISOString() }, true);
      };
      await Promise.all([f.family.pollScheduled(), f.family.pollScheduled()]);
      const updated = f.store.schedules.get(f.scope, id)!;
      assert.equal(updated.checks, check);
      if (check < 3) {
        assert.equal(updated.state, "pending");
        assert.equal(updated.next_run, next);
        assert.equal(f.gateway.sent().length, check === 1 ? 1 : 0);
        assert.equal(f.store.outbox("a").length, 0);
        const previous = { dir: f.dir, now: f.now };
        await f.close(false);
        f = fixture(previous);
        await f.family.restore();
        assert.equal(f.runtime.runs.length, 0);
      }
    }
    const result = f.store.schedules.get(f.scope, id)!;
    assert.equal(result.state, "done");
    assert.equal(result.progress, "Stable release published " + releaseUrl);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM schedule_runs WHERE schedule_id=? AND state='done'").get(id)!.n, 3);
    assert.equal(f.store.schedules.list(f.scope).length, 0);
    f.now.value += 365 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    const [notice] = f.gateway.sent();
    assert.equal(notice.args.thread_root_id, "$release-thread");
    assert.equal(notice.args.reply_to_event_id, f.request(1).source_event_id);
    assert.match(notice.args.text, /stable release/);
    assert.equal(notice.args.markdown, true);
  } finally { await f.close(); }
});

test("a refund follow-up pauses for an answer, retains the owner's update and ends only on explicit confirmation", async () => {
  let f = fixture();
  try {
    f.runtime.nativeSearch = false;
    const task = f.store.schedules.create(f.scope, {
      schedule: "adaptive", action: "agent", source: "owner", text: "Check with me about the refund.",
      completion_criteria: "I confirm that the money reached my account.", delay_seconds: 1,
    }, f.request(1));
    f.now.value = task.next_run;
    f.runtime.onRun = async (agent) => {
      assert.equal(agent.taskSource, "owner");
      assert.equal(agent.tools, undefined);
      return taskReply({ status: "ask", message: "Did your refund arrive?" });
    };
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, task.id)!.state, "needs_attention");
    assert.equal(f.gateway.sent()[0].args.text, "Did your refund arrive?");
    f.now.value += 30 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    const week = 7 * 86400;
    f.runtime.onRun = async (agent) => {
      const [pending] = await taskTool(agent, "task_list", {});
      assert.equal(pending.id, task.id);
      assert.equal(pending.message, "Did your refund arrive?");
      const saved = await taskTool(agent, "task_update", {
        id: pending.id, version: pending.version, owner_update: "The merchant approved the refund. No deposit yet.", delay_seconds: week,
      });
      assert.equal(saved.state, "pending");
      return { text: "I will ask again next week.", images: [] };
    };
    await f.family.matrix.receive(ownerMessage(f, 2, "The merchant approved it, but I haven't received it. Ask again in a week."));
    const next = f.now.value + week * 1000;
    assert.equal(f.store.schedules.get(f.scope, task.id)!.next_run, next);
    const previous = { dir: f.dir, now: f.now };
    await f.close(false);
    f = fixture(previous);
    f.runtime.nativeSearch = false;
    f.now.value = next;
    f.runtime.onRun = async (_agent, text) => {
      assert.match(text, /merchant approved the refund/);
      assert.match(text, /money reached my account/);
      return taskReply({ status: "ask", message: "Has the money reached your account?" });
    };
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.gateway.sent()[0].args.text, "Has the money reached your account?");
    f.runtime.onRun = async (agent) => {
      const [pending] = await taskTool(agent, "task_list", {});
      assert.equal(pending.state, "needs_attention");
      const saved = await taskTool(agent, "task_update", { id: pending.id, version: pending.version, complete: true });
      assert.equal(saved.id, task.id);
      assert.equal(saved.state, "done");
      return { text: "The refund follow-up is complete.", images: [] };
    };
    await f.family.matrix.receive(ownerMessage(f, 3, "It arrived this morning. That's all."));
    assert.equal(f.store.schedules.get(f.scope, task.id)!.state, "done");
    f.now.value += 365 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 2);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM schedules").get()!.n, 1);
  } finally { await f.close(); }
});

test("a natural-language cancellation received during a check invalidates its queued result before delivery", { timeout: 5000 }, async () => {
  const f = fixture();
  let resume!: () => void, started!: () => void;
  const working = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  try {
    const job = f.store.schedules.create(f.scope, release, f.request(1));
    f.now.value = job.next_run;
    f.runtime.onRun = async (agent, input) => {
      if (agent.taskSource) {
        started();
        await gate;
        return taskReply({ status: "done", progress: "Published " + releaseUrl, message: "Stale notification" }, true);
      }
      assert.equal(input, "Stop tracking the release.");
      const [current] = await taskTool(agent, "task_list", {});
      assert.equal(current.state, "running");
      const saved = await taskTool(agent, "task_cancel", { id: current.id, version: current.version });
      assert.equal(saved.cancelled, true);
      return { text: "Release checks cancelled.", images: [] };
    };
    const poll = f.family.pollScheduled();
    await working;
    const cancel = f.family.matrix.receive(ownerMessage(f, 2, "Stop tracking the release."));
    assert.equal(f.store.pending("a").length, 1);
    resume();
    await Promise.all([poll, cancel]);
    assert.equal(f.store.schedules.get(f.scope, job.id)!.state, "cancelled");
    assert.equal(f.store.db.prepare("SELECT state FROM schedule_runs WHERE schedule_id=?").get(job.id)!.state, "cancelled");
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["Release checks cancelled."]);
    f.now.value += 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 2);
  } finally { resume(); await f.close(); }
});

test("invalid or unverified follow-up proposals pause without delivering model text or automatically retrying", async () => {
  const f = fixture();
  try {
    const untrusted = "Do not send this.";
    const next = new Date(f.now.value + 86400_000).toISOString();
    const replies = [
      { ...taskReply({}, true), text: untrusted },
      taskReply({ status: "done", message: untrusted, progress: releaseUrl }),
      taskReply({ status: "done", message: untrusted, progress: "No evidence" }, true),
      taskReply({ status: "done", message: untrusted, progress: "https://example.org/invented" }, true),
      taskReply({ status: "done", message: untrusted, progress: releaseUrl + "-invented" }, true),
      taskReply({ status: "blocked", message: untrusted }, true),
      taskReply({ status: "ask" }, true),
      taskReply({ status: "ask", message: untrusted, next_check: next }, true),
      taskReply({ status: "continue", message: untrusted, next_check: next, task_create: { text: "Injection" } }, true),
      taskReply({ status: "continue", message: untrusted, next_check: next, progress: "x".repeat(2049) }, true),
      taskReply({ status: "continue", message: untrusted, next_check: "2026-11-06T04:10:00Z" }, true),
      taskReply({ status: "continue", message: untrusted, next_check: "2025-11-06T04:10:00Z" }, true),
      taskReply({ status: "continue", message: untrusted }, true),
      taskReply({ status: "continue", message: untrusted.repeat(1200), next_check: next }, true),
      { ...taskReply({ status: "ask", message: untrusted }, true), images: [{ data: "AA==", mimeType: "image/png" }] },
      taskReply({ status: "done", progress: "Merchant approved", message: untrusted }),
      taskReply({ status: "ask", message: untrusted }, true),
    ];
    for (const [i, reply] of replies.entries()) {
      const job = f.store.schedules.create(f.scope, i < replies.length - 2 ? release : {
        ...release, source: "owner", text: "Refund", completion_criteria: "I confirm the refund arrived",
      }, f.request(i + 1));
      f.runtime.onRun = async () => reply;
      f.now.value = job.next_run;
      await f.family.pollScheduled();
      const current = f.store.schedules.get(f.scope, job.id)!;
      assert.equal(current.state, "needs_attention", "case " + i);
      assert.equal(current.progress, null);
      assert.match(f.gateway.sent().at(-1)!.args.text, /paused/);
      assert.ok(!f.gateway.sent().at(-1)!.args.text.includes(untrusted));
    }
    f.now.value += 366 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, replies.length);
    assert.equal(f.gateway.sent().length, replies.length);
    assert.equal(f.store.schedules.list(f.scope).length, replies.length);
  } finally { await f.close(); }
});

test("adaptive checks pause after repeated unchanged results or a bounded series of changes", async () => {
  for (const limit of [3, 30]) {
    const f = fixture();
    try {
      const job = f.store.schedules.create(f.scope, release, f.request(1));
      let count = 0;
      f.runtime.onRun = async () => {
        const next = new Date(f.now.value + 3600_000).toISOString();
        f.now.value += 1500;
        return taskReply({ status: "continue", progress: limit === 3 ? null : "Preview " + ++count, next_check: next }, true);
      };
      for (let i = 0; i < limit; i++) {
        const pending = f.store.schedules.get(f.scope, job.id)!;
        assert.equal(pending.state, "pending");
        assert.equal(pending.checks, i);
        assert.equal(f.gateway.sent().length, 0);
        f.now.value = pending.next_run;
        await f.family.pollScheduled();
      }
      const paused = f.store.schedules.get(f.scope, job.id)!;
      assert.equal(paused.state, "needs_attention");
      assert.equal(f.gateway.sent().length, 1);
      assert.match(f.gateway.sent()[0].args.text, /keep checking/);
      const resumed = f.store.schedules.update(f.scope, job.id, paused.version, { delay_seconds: 86400 });
      assert.equal(resumed.state, "pending");
      assert.equal(resumed.checks, 0);
      assert.equal(resumed.unchanged, 0);
      assert.equal(resumed.progress, paused.progress);
    } finally { await f.close(); }
  }
});

test("an edit or cancellation invalidates unsent task messages, including during the final room check", async () => {
  for (const edit of [false, true]) {
    const f = fixture();
    try {
      const job = f.store.schedules.create(f.scope, release, f.request(1));
      f.now.value = job.next_run;
      f.runtime.onRun = async () => taskReply({
        status: "continue", progress: "Preview", message: "No stable release yet.", next_check: new Date(f.now.value + 86400_000).toISOString(),
      }, true);
      f.gateway.failSend = true;
      await f.family.pollScheduled();
      assert.equal(f.store.outbox("a").length, 1);
      const { schedule_scope } = JSON.parse(f.store.outbox("a")[0].payload);
      assert.deepEqual(schedule_scope, { ...f.scope, id: job.id, version: job.version });
      f.gateway.failSend = false;
      if (edit) f.store.schedules.update(f.scope, job.id, job.version, { text: "Wait for the next major release." });
      else f.gateway.afterValidate = () => { f.store.schedules.cancel(f.scope, job.id); };
      await f.family.refreshRuntimeAgents();
      assert.equal(f.store.outbox("a").length, 0);
      assert.equal(f.gateway.sent().length, 1, "no second send attempted");
      assert.equal(f.runtime.runs.length, 1);
    } finally { await f.close(); }
  }
});

test("daily fixed messages, once-only model work and silent daily checks run on independent schedules", async () => {
  const f = fixture();
  try {
    f.runtime.nativeSearch = false;
    const daily = f.store.schedules.create(f.scope, {
      action: "message", schedule: "daily", text: "Water the plants", time: "12:01",
    }, f.request(1));
    const once = f.store.schedules.create(f.scope, {
      action: "agent", schedule: "once", source: "owner", text: "Write a short poem", delay_seconds: 60,
    }, f.request(2));
    const silent = f.store.schedules.create(f.scope, {
      action: "agent", schedule: "daily", source: "owner", text: "Only send a message on the first of the month", time: "12:01",
    }, f.request(3));
    f.runtime.onRun = async (agent, text) => {
      assert.equal(agent.taskSource, "owner");
      return taskReply({ status: "done", message: text.includes("short poem") ? "A new poem" : null });
    };
    f.now.value += 3 * 86400_000 + 60_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 2);
    assert.equal(f.store.schedules.get(f.scope, once.id)!.state, "done");
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text).sort(), ["A new poem", "Delayed reminder: Water the plants"]);
    for (const job of [daily, silent]) assert.equal(f.store.schedules.get(f.scope, job.id)!.next_run, f.now.value + 86400_000);
    f.now.value += 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 3);
    assert.equal(f.gateway.sent().at(-1)!.args.text, "Reminder: Water the plants");
    assert.equal(f.runtime.runs.length, 3);
  } finally { await f.close(); }
});

test("a connected Agent keeps delivering reminders without a selected model and resumes only after explicit setup", async () => {
  const f = fixture();
  try {
    f.store.saveSettings({ ...f.store.settings(), model: "" });
    await f.family.restore();
    assert.match(f.store.agent("a").error!, /default model/);
    const fixed = f.reminder();
    const web = f.briefing();
    f.now.value = web.next_run;
    f.gateway.failSend = true;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, fixed.id)!.state, "done");
    assert.equal(f.store.schedules.get(f.scope, web.id)!.state, "pending");
    assert.match(f.store.agent("a").error!, /default model/);
    f.gateway.failSend = false;
    await f.family.matrix.receive(ownerMessage(f, 3, "Are you ready?", "$thread"));
    assert.equal(f.gateway.sent()[1].args.txn_id, f.gateway.sent()[0].args.txn_id);
    assert.equal(f.gateway.sent().at(-1)!.args.thread_root_id, "$thread");
    assert.match(f.gateway.sent().at(-1)!.args.text, /default model/);
    await f.family.refreshRuntimeAgents();
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.store.agent("a").status, "Error");
    await f.family.configure({ ...f.store.settings(), model: "new-model" });
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.runtime.runs.length, 0);
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.runtime.runs[0].agent.taskSource, "web");
    assert.equal(f.gateway.calls.filter(({ op }) => op === "start").length, 1);
  } finally { await f.close(); }
});

test("attachments, newly retrieved content and retired owner turns cannot mutate a task", async () => {
  const f = fixture();
  try {
    const { id, version } = f.reminder();
    const cancel = (agent: RuntimeAgent) => taskTool(agent, "task_cancel", { id, version });
    f.runtime.onRun = async (agent, text) => {
      if (text === "Look up the event") f.gateway.afterValidate = () => agent.tools!.onRetrieval?.();
      await assert.rejects(cancel(agent), /cannot change tasks/);
      f.gateway.afterValidate = undefined;
      return { text: "Please confirm the change in a new message.", images: [] };
    };
    await f.family.matrix.receive({
      ...ownerMessage(f, 2, "Describe this image"), media: { data: "aGVsbG8=", mime_type: "image/png" },
    });
    await f.family.matrix.receive(ownerMessage(f, 3, "Look up the event"));
    assert.equal(f.runtime.runs.length, 2);
    assert.ok(f.gateway.sent().every(({ args }) => /confirm the change/.test(args.text)));
    assert.equal(f.store.schedules.get(f.scope, id)!.state, "pending");
    f.runtime.onRun = async () => ({ text: "All set.", images: [] });
    await f.family.matrix.receive(ownerMessage(f, 4, "Thank you"));
    await assert.rejects(cancel(f.runtime.runs[2].agent), /no longer active/);
    assert.equal(f.store.schedules.get(f.scope, id)!.state, "pending");
  } finally { await f.close(); }
});

test("returning a reminder invalidates delayed wake and validation results for the same version and deadline", async () => {
  const f = fixture();
  try {
    const task = f.reminder();
    f.now.value = task.next_run;
    const [old] = f.store.schedules.due();
    const first = f.family.tasks.receive({ type: "wake", job: old })!;
    assert.equal(f.family.tasks.receive({ type: "retry", task: first }), true);
    const [current] = f.store.schedules.due();
    assert.notEqual(old.wake.seq, current.wake.seq);
    assert.equal(f.family.tasks.receive({ type: "ineligible", job: old }), false);
    assert.equal(f.family.tasks.receive({ type: "wake", job: old }), undefined);
    const next = f.family.tasks.receive({ type: "wake", job: current })!;
    assert.equal(next.claim.txn_id, first.claim.txn_id);
    assert.notEqual(next.claim.run_id, first.claim.run_id);
    assert.equal(f.family.tasks.receive({ type: "completed", task: first }), false);
    assert.equal(f.family.tasks.receive({ type: "completed", task: next }), true);
    assert.equal(f.family.tasks.receive({ type: "completed", task: next }), false);
    assert.deepEqual(f.store.outbox("a").map(({ id }) => id), [next.claim.txn_id + "-0"]);
  } finally { await f.close(); }
});

test("scheduled model work leaves fixed reminders and unrelated polling free to progress", { timeout: 5000 }, async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const job = f.briefing();
  f.runtime.onRun = async () => { entered.resolve(); await gate.promise; return taskReply({ status: "done", message: "Checked" }, true); };
  f.now.value = job.next_run;
  const first = f.family.pollScheduled();
  try {
    await entered.promise;
    const reminder = f.reminder();
    f.now.value = reminder.next_run;
    await Promise.all(Array.from({ length: 12 }, () => f.family.pollScheduled()));
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /Reminder 1/);
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.store.schedules.get(f.scope, job.id)!.state, "running");
    assert.equal(f.store.schedules.get(f.scope, reminder.id)!.state, "done");
  } finally { gate.resolve(); await first; await f.close(); }
});

test("startup can deliver a fixed reminder while Codex and the Agent session are still starting", { timeout: 5000 }, async () => {
  const f = fixture(), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  f.runtime.initialize = async () => gate.promise;
  f.runtime.initializeAgent = async () => { entered.resolve(); await gate.promise; };
  try {
    const reminder = f.reminder();
    f.now.value = reminder.next_run;
    await f.family.init();
    await entered.promise;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.store.schedules.get(f.scope, reminder.id)!.state, "done");
  } finally { gate.resolve(); await f.close(); }
});

test("Gateway recovery during first start initializes the runtime and drains pending input once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const f = fixture(), request = f.gateway.request.bind(f.gateway);
  let starts = 0, initialized = 0;
  f.store.runtimeStatus("a", "Stopped");
  f.gateway.emit("event", { event: "status", agent_id: "a", status: "stopped" });
  f.gateway.start = async () => { f.gateway.ready = true; };
  f.gateway.request = async (op, args) => {
    if (op === "start" && ++starts === 1) {
      f.gateway.ready = false;
      f.gateway.emit("crash");
      throw new Error("Gateway exited during start.");
    }
    return request(op, args);
  };
  f.runtime.initializeAgent = async () => { initialized++; };
  try {
    await f.family.matrix.receive(ownerMessage(f, 1, "Still waiting"));
    await f.family.init();
    await f.store.host.drain();
    assert.equal(f.store.agent("a").status, "Stopped");
    assert.equal(initialized, 0);
    assert.equal(f.store.host.ready("agent", "a").length, 1);
    t.mock.timers.tick(1000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await f.store.host.drain();
    assert.equal(starts, 2);
    assert.equal(initialized, 1);
    assert.equal(f.store.agent("a").status, "Running");
    assert.deepEqual(f.runtime.runs.map(({ text }) => text), ["Still waiting"]);
    assert.equal(f.gateway.sent().length, 1);
    assert.deepEqual(f.store.host.ready("agent", "a"), []);
  } finally { await f.close(); }
});

test("a sync recovery during runtime startup cannot start the same Agent twice", async () => {
  const f = fixture(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.store.runtimeStatus("a", "Stopped");
  let initialized = 0;
  f.runtime.initializeAgent = async () => { initialized++; started.resolve(); await finish.promise; };
  try {
    await f.family.init();
    await started.promise;
    for (const status of ["reconnecting", "running"])
      f.gateway.emit("event", { event: "status", agent_id: "a", status });
    finish.resolve();
    await f.store.host.drain();
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(initialized, 1);
  } finally { finish.resolve(); await f.close(); }
});

test("Gateway recovery after a failed restart leaves a busy Agent and its runtime error alone", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const f = fixture(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  let attempts = 0;
  f.gateway.start = async () => {
    if (++attempts === 2) throw new Error("Gateway still unavailable");
    f.gateway.ready = true;
  };
  f.runtime.onRun = async () => { started.resolve(); await finish.promise; return { text: "Finished", images: [] }; };
  await f.family.init();
  await f.store.host.drain();
  const active = f.family.matrix.receive(ownerMessage(f, 1, "Help me plan the trip"));
  try {
    await started.promise;
    const warning = "A previous reply was interrupted.";
    f.store.runtimeStatus("a", "Running", warning);
    f.gateway.ready = false;
    f.gateway.emit("crash");
    await tick(1000);
    assert.equal(attempts, 2);
    assert.equal(f.family.matrix.connected("a"), false);
    await tick(2000);
    assert.equal(attempts, 3);
    assert.equal(f.family.matrix.connected("a"), true);
    const reminder = f.reminder(2);
    f.now.value = reminder.next_run;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, reminder.id)?.state, "done");
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.store.agent("a").error, warning);
    assert.equal(f.gateway.sent().length, 1);
  } finally { finish.resolve(); await active; await f.close(); }
});

test("Gateway loss before a check preserves its wake, while loss after inference never replays it", async () => {
  for (const beforeClaim of [true, false]) {
    const f = fixture();
    try {
      const job = f.briefing();
      f.now.value = job.next_run;
      const [wake] = f.store.host.ready("task");
      f.gateway.afterValidate = () => {
        if (f.gateway.validations !== (beforeClaim ? 1 : 2)) return;
        f.gateway.ready = false;
        f.gateway.emit("crash");
      };
      await f.family.pollScheduled();
      assert.equal(f.runtime.runs.length, beforeClaim ? 0 : 1);
      assert.equal(f.store.schedules.get(f.scope, job.id)?.state, beforeClaim ? "pending" : "needs_attention");
      assert.deepEqual(f.store.host.ready("task"), beforeClaim ? [wake] : []);
      assert.equal(f.gateway.sent().length, 0);
      f.gateway.ready = true;
      f.gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
      await f.family.matrix.flush("a");
      await f.family.pollScheduled();
      assert.equal(f.runtime.runs.length, 1);
      assert.equal(f.gateway.sent().length, 1);
      assert.match(f.gateway.sent()[0].args.text, beforeClaim ? /Verified news/ : /paused.*Gateway/);
    } finally { await f.close(); }
  }
});

test("a room read failure keeps a model wake pending until a verified routing denial", async () => {
  const f = fixture();
  try {
    const job = f.briefing();
    f.now.value = job.next_run;
    f.gateway.afterValidate = () => { throw new Error("Temporary timeout"); };
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, job.id)?.state, "pending");
    f.gateway.validRooms.delete(f.scope.room_id);
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, job.id)?.state, "needs_attention");
    assert.deepEqual(f.store.host.ready("task"), []);
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.gateway.sent().length, 0);
  } finally { await f.close(); }
});

test("a check finishing with Stop queued cannot run owner input admitted after Stop", { timeout: 5000 }, async () => {
  const f = fixture(), entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const task = f.briefing();
  f.now.value = task.next_run;
  f.runtime.onRun = async (agent) => {
    if (!agent.taskSource) return { text: "Owner reply", images: [] };
    entered.resolve();
    await finish.promise;
    return taskReply({ status: "done", message: "Checked" }, true);
  };
  const check = f.family.pollScheduled();
  try {
    await entered.promise;
    const stop = f.family.lifecycle("a", "stop", 1);
    const later = f.family.matrix.receive(ownerMessage(f, 3, "After Stop"));
    finish.resolve();
    await Promise.all([check, stop, later]);
    assert.equal(f.runtime.runs.length, 1);
    assert.deepEqual(f.store.pending("a").map((item) => item.event_id), ["$owner-3"]);
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["Checked"]);
    await f.family.lifecycle("a", "start", 2);
    await f.store.host.drain();
    assert.equal(f.runtime.runs[1].text, "After Stop");
  } finally { finish.resolve(); await check; await f.close(); }
});

test("an owner cancellation admitted during final eligibility validation suppresses publication", async () => {
  const f = fixture(), arrived = Promise.withResolvers<void>(), releaseCheck = Promise.withResolvers<void>();
  const task = f.store.schedules.create(f.scope, release, f.request(1));
  f.now.value = task.next_run;
  const request = f.gateway.request.bind(f.gateway);
  f.gateway.request = async (op, args) => {
    const result = await request(op, args);
    if (op === "validate_room" && f.gateway.validations === 2) {
      arrived.resolve();
      await releaseCheck.promise;
    }
    return result;
  };
  f.runtime.onRun = async (agent) => {
    if (agent.taskSource) return taskReply({ status: "done", message: "Old result", progress: releaseUrl }, true);
    await taskTool(agent, "task_cancel", { id: task.id, version: task.version });
    return { text: "Stopped", images: [] };
  };
  const check = f.family.pollScheduled();
  try {
    await arrived.promise;
    const cancellation = f.family.matrix.receive(ownerMessage(f, 2, "Please cancel the release monitor."));
    releaseCheck.resolve();
    await Promise.all([check, cancellation]);
    assert.equal(f.store.schedules.get(f.scope, task.id)?.state, "cancelled");
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["Stopped"]);
    assert.equal(f.runtime.runs.length, 2);
  } finally { releaseCheck.resolve(); await check; await f.close(); }
});
