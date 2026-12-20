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
    if (this.onRun) return this.onRun(agent, text);
    return agent.taskSource ? taskReply(text, { status: "done", message: "Verified news https://example.org/source" }) : { text: "Ready" };
  }
  async call() {}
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
  const check = (index = 1, selectedScope = scope) => store.schedules.create(selectedScope,
    { source: "web", text: `Check the report ${index}`, delay_seconds: 1 }, request(index));
  const briefing = (index = 2) => store.schedules.create(scope,
    { source: "web", text: "Singapore weather and today's headlines", delay_seconds: 60 }, request(index));
  return {
    dir, now, store, runtime, gateway, family, scope, request, check, briefing,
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
      assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, fail ? "needs_attention" : "done");
    } finally { finishStop(); await polling; await f.close(); }
  }
});

test("completed Agent work retries delivery with the same transaction after restart without another turn", async () => {
  let f = fixture();
  try {
    const schedule = f.check();
    f.now.value += 2000;
    f.gateway.failSend = true;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing").length, 2);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "done");
    const first = f.gateway.sent()[0];
    assert.match(first.args.text, /Verified news/);
    assert.equal(first.args.markdown, true);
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

test("multiple tasks created in one thread return there after restart", async () => {
  let f = fixture();
  let conversationId: string | undefined;
  try {
    f.runtime.onRun = async (agent) => {
      conversationId = agent.conversationId;
      const signal = new AbortController().signal;
      await agent.tools!.execute("task_create", { source: "web", text: "Singapore weather", delay_seconds: 30 }, { callId: "weather", signal });
      await agent.tools!.execute("task_create", { source: "web", text: "Singapore news", delay_seconds: 60 }, { callId: "news", signal });
      return { text: "Schedules saved" };
    };
    await f.family.matrix.receive({
      agent_id: "a", sender: f.scope.owner_matrix_id, room_id: f.scope.room_id, event_id: "$thread-request",
      thread_root_id: "$thread-root", thread_root_body: "Home plans", is_direct: true,
      members: [f.scope.owner_matrix_id, f.scope.agent_matrix_id], body: "Check the weather and the news separately.",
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
    assert.equal(JSON.parse(f.runtime.runs[0].text).tasks.length, 2);
    const sent = f.gateway.sent();
    assert.equal(sent.length, 2);
    assert.notEqual(sent[0].args.txn_id, sent[1].args.txn_id);
    assert.ok(sent.some(({ args }) => args.text.includes("Verified news")));
    assert.ok(sent.every(({ args }) => args.thread_root_id === "$thread-root" && args.reply_to_event_id === "$thread-request"));
  } finally { await f.close(); }
});

test("stopped Agents leave due work pending and process one wake after downtime", async () => {
  const f = fixture();
  try {
    const schedule = f.check();
    await f.family.lifecycle("a", "stop", f.store.agent("a").version);
    f.now.value += 3 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 0);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "pending");
    await f.family.lifecycle("a", "start", f.store.agent("a").version);
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /Verified news/);
    assert.equal(f.runtime.runs.length, 1);
    const context = JSON.parse(f.runtime.runs[0].text);
    assert.equal(Date.parse(context.tasks[0].scheduled_for), schedule.next_run);
    assert.equal(Date.parse(context.now), f.now.value);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "done");
  } finally { await f.close(); }
});

test("room failures do not block another task and captured routing prevents old-server outbox delivery", async () => {
  const f = fixture();
  try {
    const blocked = f.check(1), otherScope = { ...f.scope, room_id: "!second-dm:example.org" }, valid = f.check(2, otherScope);
    f.now.value += 1000;
    f.gateway.validRooms.delete(f.scope.room_id);
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, blocked.id)!.state, "needs_attention");
    assert.equal(f.store.schedules.get(otherScope, valid.id)!.state, "done");
    assert.deepEqual(f.gateway.sent().map((call) => call.args.room_id), [otherScope.room_id]);
    f.gateway.failSend = true;
    const pending = f.check(3, otherScope);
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

test("a transition before claiming the wake keeps it available for a later poll", async () => {
  const f = fixture();
  try {
    const schedule = f.check();
    f.now.value += 1000;
    f.gateway.afterValidate = () => { if (f.gateway.validations === 1) f.family.transitioning = true; };
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "pending");
    assert.equal(f.gateway.sent().length, 0);
    f.family.transitioning = false;
    f.gateway.afterValidate = undefined;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "done");
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.runtime.runs.length, 1);
  } finally { f.family.transitioning = false; await f.close(); }
});

test("a web wake uses the captured owner context and has no task tools", async () => {
  const f = fixture();
  try {
    const schedule = f.briefing();
    f.now.value += 60_000;
    f.runtime.onRun = async (agent, text) => {
      assert.match(text, /Singapore weather/);
      assert.deepEqual(Object.keys(JSON.parse(text)), ["now", "tasks"]);
      assert.equal(agent.taskSource, "web");
      assert.equal(agent.tools, undefined);
      return taskReply(text, { status: "done", message: "Verified current news https://example.org/today" });
    };
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /Verified current news/);
    assert.equal(f.gateway.sent()[0].args.markdown, true);
    assert.deepEqual(f.store.schedules.list(f.scope), []);
    assert.equal(f.store.schedules.get(f.scope, schedule.id)!.state, "done");
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
  } finally { await f.close(); }
});

test("a missing web connection or malformed task reply pauses the wake until the owner resumes it", async () => {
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
    const malformed = f.store.schedules.create(f.scope, { source: "web", text: "Current news", delay_seconds: 60 }, f.request(2));
    f.runtime.onRun = async () => ({ text: "Malformed plain text" });
    f.now.value += 60_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.store.schedules.get(f.scope, malformed.id)!.state, "needs_attention");
    assert.ok(f.gateway.sent().every((call) => !call.args.text.includes("Malformed plain text")));
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    f.runtime.onRun = async (agent) => {
      const saved = await taskTool(agent, "task_update", { id: malformed.id, version: malformed.version });
      assert.equal(saved.state, "pending");
      assert.equal(Date.parse(saved.agent_wake), f.now.value + 1);
      return { text: "Your news check will resume now." };
    };
    await f.family.matrix.receive(ownerMessage(f, 3, "Resume my news check."));
    assert.equal(f.store.schedules.nextWake("a"), f.now.value + 1);
  } finally { await f.close(); }
});

test("interrupted briefing execution is not automatically resumed after restarting FamilyAgents", async () => {
  let f = fixture();
  try {
    const schedule = f.briefing();
    f.now.value += 60_000;
    const [wake] = f.store.schedules.due();
    assert.equal(f.store.schedules.claim(wake, f.store.schedules.pending(wake)).length, 1);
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

test("a wake created during an owner turn waits for the Agent slot and executes exactly once", { timeout: 5000 }, async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  f.runtime.onRun = async (agent, text) => {
    if (agent.taskSource) return taskReply(text, { status: "done", message: "The review is ready." });
    await taskTool(agent, "task_create", { text: "Review the plan" });
    entered.resolve();
    await gate.promise;
    return { text: "I will review the plan." };
  };
  const owner = f.family.matrix.receive(ownerMessage(f, 1, "Follow up on my plan."));
  try {
    await entered.promise;
    const [pending] = f.store.schedules.list(f.scope);
    const polls = Promise.all([f.family.pollScheduled(), f.family.pollScheduled(), f.family.pollScheduled()]);
    await delay(5);
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.gateway.sent().length, 0);
    assert.equal(f.store.schedules.get(f.scope, pending.id)!.state, "pending");
    gate.resolve();
    await Promise.all([polls, owner]);
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["I will review the plan.", "The review is ready."]);
    assert.equal(f.runtime.runs.length, 2);
    assert.equal(f.store.schedules.get(f.scope, pending.id)!.state, "done");
  } finally { gate.resolve(); await owner; await f.close(); }
});

test("startup restores Matrix but a failed task cannot send its instructions or clear a runtime error", async () => {
  const f = fixture();
  try {
    const job = f.check();
    f.now.value += 1000;
    f.gateway.emit("event", { event: "status", agent_id: "a", status: "stopped" });
    f.runtime.initializeAgent = async () => { throw new Error("Selected model authorization expired."); };
    f.runtime.onRun = async () => { throw new Error("Selected model authorization expired."); };
    await f.family.restore();
    assert.equal(f.gateway.calls.filter((call) => call.op === "start").length, 1);
    assert.equal(f.store.agent("a").status, "Error");
    assert.match(f.store.agent("a").error!, /authorization expired/);
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    assert.match(f.gateway.sent()[0].args.text, /paused.*authorization expired/);
    assert.doesNotMatch(f.gateway.sent()[0].args.text, /Check the report/);
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.store.schedules.get(f.scope, job.id)!.state, "needs_attention");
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
  source: "web", text: "Notify me only when the public stable release ships.",
  completion_criteria: "The official release page lists a stable version, not a preview.", delay_seconds: 1,
} as const;
const releaseUrl = "https://example.org/releases";
function taskReply(text: string, result: Record<string, unknown>): RuntimeReply {
  const tasks = JSON.parse(text).tasks.map(({ id }: { id: string }) =>
    ({ id, progress: null, message: null, next_check: null, ...result }));
  return { text: JSON.stringify({ tasks }) };
}

test("Agent instructions move between main, threads and wakes without restarting Matrix or changing history", async () => {
  const f = fixture();
  try {
    const edit = (instructions: string, version = f.store.agent("a").version) => f.family.edit("a", {
      matrix_id: f.scope.agent_matrix_id, display_name: "Assistant", instructions, version,
    });
    const original = "Prefer short answers.";
    await edit(original);
    const task = f.check();
    const preference = "Use metric units.";
    const message = ownerMessage(f, 1, "From now on, " + preference, "$plans");
    f.runtime.onRun = async (agent) => {
      const receipt = await taskTool(agent, "instructions_update", { action: "save", instruction: preference });
      assert.deepEqual(receipt, { staged: true, action: "save" });
      assert.equal(f.store.agent("a").instructions, original);
      await assert.rejects(taskTool(agent, "instructions_update", { action: "save", instruction: preference }), /already staged/);
      return { text: "Saved " + preference };
    };
    await f.family.matrix.receive(message);
    await f.family.matrix.receive(message);
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.runtime.runs[0].agent.instructions, original);
    const combined = original + "\n" + preference;
    assert.equal(f.family.public(f.store.agent("a")).instructions, combined);
    assert.equal(f.store.agent("a").version, 3);
    assert.equal(f.gateway.sent()[0].args.thread_root_id, "$plans");
    await assert.rejects(edit("Outdated draft", 2), { status: 409 });
    await assert.rejects(taskTool(f.runtime.runs[0].agent, "instructions_update", { action: "save", instruction: preference }), /no longer active/);
    f.runtime.onRun = undefined;
    f.now.value = task.next_run;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.at(-1)!.agent.instructions, combined);
    assert.equal(f.runtime.runs.at(-1)!.agent.tools, undefined);
    const change = async (index: number, previous: string, instruction: string) => {
      f.runtime.onRun = async (agent) => {
        await taskTool(agent, "instructions_update", { action: "save", previous, instruction });
        return { text: "Changed that preference." };
      };
      await f.family.matrix.receive(ownerMessage(f, index, instruction ? "Replace " + previous + " with " + instruction : "Remove " + previous));
    };
    await change(2, preference, "Use SI units.");
    assert.equal(f.runtime.runs.at(-1)!.agent.instructions, combined);
    assert.equal(f.store.agent("a").instructions, original + "\nUse SI units.");
    await change(3, "Use SI units.", "");
    assert.equal(f.store.agent("a").instructions, original);
    await edit("");
    f.runtime.onRun = undefined;
    await f.family.matrix.receive(ownerMessage(f, 4, "What about now?", "$plans"));
    const latest = f.runtime.runs.at(-1)!.agent;
    assert.equal(latest.instructions, "");
    assert.equal(latest.conversationId, f.runtime.runs[0].agent.conversationId);
    assert.ok(!f.gateway.calls.some(({ op }) => op === "stop" || op === "start"));
  } finally { await f.close(); }
});

test("a queued panel edit applies between turns and leaves the active instructions unchanged", { timeout: 5000 }, async () => {
  const f = fixture(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  try {
    f.runtime.onRun = async (agent, text) => {
      if (text === "First") {
        started.resolve();
        await finish.promise;
      }
      return { text: agent.instructions || "No preferences." };
    };
    const first = f.family.matrix.receive(ownerMessage(f, 1, "First"));
    await started.promise;
    const edit = f.family.edit("a", {
      version: 1, matrix_id: f.scope.agent_matrix_id, display_name: "Assistant", instructions: "Current preference.",
    });
    const second = f.family.matrix.receive(ownerMessage(f, 2, "Second", "$another"));
    assert.equal(f.store.agent("a").instructions, "");
    finish.resolve();
    await Promise.all([first, edit, second]);
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["No preferences.", "Current preference."]);
    assert.equal(f.store.agent("a").version, 2);
  } finally { finish.resolve(); await f.close(); }
});

test("a spoken preference waits for a matching typed approval in the original conversation across restart", async () => {
  let f = fixture();
  const instruction = "Put the conclusion first.", confirmation = "Save this preference";
  try {
    const proposal = ownerMessage(f, 1, "", "$reports");
    f.runtime.onRun = async (agent) => {
      await assert.rejects(taskTool(agent, "instructions_update", { action: "save", instruction }), /confirm in text/);
      await taskTool(agent, "instructions_update", { action: "propose", instruction, confirmation });
      return { text: `Apply this to future replies? "${instruction}" Reply "${confirmation}".` };
    };
    await f.family.matrix.receive({ ...proposal, media: { mime_type: "audio/ogg", data: "T2dnUw==", voice: true } });
    assert.equal(f.store.agent("a").instructions, "");
    assert.equal(f.store.agent("a").version, 1);
    assert.equal(f.gateway.sent()[0].args.markdown, false);
    assert.equal(f.gateway.sent()[0].args.instruction_proposal, undefined);
    await f.close(false);
    f = fixture(f);
    f.runtime.onRun = async (agent) => {
      await assert.rejects(taskTool(agent, "instructions_update", { action: "confirm" }), /No current instruction proposal/);
      return { text: "Please specify the change." };
    };
    await f.family.matrix.receive(ownerMessage(f, 2, confirmation, "$different"));
    await f.family.matrix.receive({ ...ownerMessage(f, 3, confirmation, "$reports"), room_id: "!second-dm:example.org" });
    assert.ok(f.gateway.sent().every((call) => call.args.text === "Please specify the change."));
    f.runtime.onRun = async (agent) => {
      await assert.rejects(taskTool(agent, "instructions_update", { action: "confirm", instruction: "A different edit" }), /without any changes/);
      await taskTool(agent, "instructions_update", { action: "confirm" });
      return { text: "Saved." };
    };
    const approved = ownerMessage(f, 4, confirmation, "$reports");
    await f.family.matrix.receive(approved);
    await f.family.matrix.receive(approved);
    assert.equal(f.store.agent("a").instructions, instruction);
    assert.equal(f.store.agent("a").version, 2);
    assert.equal(f.gateway.sent().at(-1)!.args.text, "Saved.");
  } finally { await f.close(); }
});

test("an unshown, undelivered, superseded or declined suggestion cannot become an Agent instruction", async () => {
  for (const mode of ["omitted", "queued", "stale", "declined", "intervening"]) {
    const f = fixture();
    try {
      const instruction = "List prices in SGD.", confirmation = "Yes, save it";
      f.gateway.failSend = mode === "queued";
      f.runtime.onRun = async (agent) => {
        await taskTool(agent, "instructions_update", { action: "propose", instruction, confirmation });
        return { text: mode === "omitted" ? "I have a suggestion." : instruction + " Confirm with " + confirmation };
      };
      await f.family.matrix.receive(ownerMessage(f, 1, "The currency was confusing."));
      if (mode === "stale") await f.family.edit("a", {
        matrix_id: f.scope.agent_matrix_id, display_name: "Assistant", instructions: "Newer instructions.", version: 1,
      });
      if (mode === "intervening") {
        f.runtime.onRun = undefined;
        await f.family.matrix.receive(ownerMessage(f, 2, "Another question"));
      }
      f.gateway.failSend = false;
      f.runtime.onRun = async (agent) => {
        await assert.rejects(taskTool(agent, "instructions_update", { action: "confirm" }),
          mode === "declined" ? /did not confirm/ : /No current instruction proposal/);
        return { text: "No change." };
      };
      await f.family.matrix.receive(ownerMessage(f, 3, mode === "declined" ? "No" : confirmation));
      assert.equal(f.store.agent("a").instructions, mode === "stale" ? "Newer instructions." : "", mode);
      assert.equal(f.gateway.sent().at(-1)!.args.text, "No change.", mode);
    } finally { await f.close(); }
  }
});

test("only current, trusted owner wording can change one visible preference", async () => {
  const f = fixture();
  try {
    const instruction = "Copy from the thread starter.";
    const save = { action: "save", instruction };
    f.runtime.onRun = async (agent) => {
      await assert.rejects(taskTool(agent, "instructions_update", save), /exact words/);
      await assert.rejects(taskTool(agent, "instructions_update", { ...save, instruction: "A\nB" }), /single line/);
      await assert.rejects(taskTool(agent, "instructions_update", { ...save, agent_id: "other" }), /unsupported/);
      agent.tools!.onRetrieval!();
      await assert.rejects(taskTool(agent, "instructions_update", { ...save, instruction: "Current question" }), /cannot change instructions/);
      return { text: "No change." };
    };
    await f.family.matrix.receive({ ...ownerMessage(f, 1, "Current question", "$parent"), thread_root_body: instruction });
    f.runtime.onRun = async (agent) => {
      await assert.rejects(taskTool(agent, "instructions_update", save), /unavailable/);
      return { text: "No change." };
    };
    await f.family.matrix.receive({ ...ownerMessage(f, 2, instruction), media: { mime_type: "image/png", data: "aGVsbG8=" } });
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["No change.", "No change."]);
    assert.equal(f.store.agent("a").version, 1);
  } finally { await f.close(); }
});

test("a staged instruction rolls back on lost access, retrieval, failed inference or failed reply persistence", async () => {
  for (const fault of ["route", "lookup", "runtime", "outbox"]) {
    const f = fixture();
    try {
      const instruction = "Use the local date.";
      f.runtime.onRun = async (agent) => {
        await taskTool(agent, "instructions_update", { action: "save", instruction });
        if (fault === "route") f.gateway.validRooms.clear();
        if (fault === "lookup") agent.tools!.onRetrieval!();
        if (fault === "runtime") throw new Error("Unavailable");
        if (fault === "outbox") f.store.db.exec(`CREATE TRIGGER fail_reply BEFORE INSERT ON outbox
          WHEN json_extract(NEW.payload,'$.text')='Saved.' BEGIN SELECT RAISE(ABORT,'test fault'); END`);
        return { text: "Saved." };
      };
      await f.family.matrix.receive(ownerMessage(f, 1, instruction));
      assert.equal(f.store.agent("a").version, 1, fault);
      assert.equal(f.store.agent("a").instructions, "", fault);
      assert.equal(f.store.db.prepare("SELECT state FROM inbox").get()!.state, "failed", fault);
      assert.ok(!f.gateway.sent().some(({ args }) => args.text === "Saved."), fault);
    } finally { await f.close(); }
  }
});

test("owner cancellation discards an instruction edit even when the model returns a late success", { timeout: 5000 }, async () => {
  const f = fixture(), staged = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  try {
    const instruction = "Give times in UTC.";
    f.runtime.stopAgent = async () => finish.resolve();
    f.runtime.onRun = async (agent) => {
      await taskTool(agent, "instructions_update", { action: "save", instruction });
      staged.resolve();
      await finish.promise;
      return { text: "Saved." };
    };
    const first = f.family.matrix.receive(ownerMessage(f, 1, instruction, "$times"));
    await staged.promise;
    await f.family.matrix.receive(ownerMessage(f, 2, "Cancel", "$times"));
    await first;
    assert.equal(f.store.agent("a").version, 1);
    assert.equal(f.store.agent("a").instructions, "");
    assert.match(f.gateway.sent().at(-1)!.args.text, /Reply cancelled/);
  } finally { finish.resolve(); await f.close(); }
});

test("a threaded task corrects its approach across two restarts without changing the goal or replaying earlier summaries", async () => {
  let f = fixture();
  try {
    const progress = [null, "The news feed incorrectly labeled a preview as stable. Verify the release page.",
      "The official release page lists only a preview. Check it again for a stable version."];
    let id = "", conversationId: string | undefined;
    f.runtime.onRun = async (agent) => {
      conversationId = agent.conversationId;
      const saved = await taskTool(agent, "task_create", release);
      id = saved.id;
      return { text: "Monitoring the stable release." };
    };
    await f.family.matrix.receive(ownerMessage(f, 1, "Keep checking until the stable version ships.", "$release-thread"));
    assert.ok(id && conversationId);
    for (let check = 1; check <= 3; check++) {
      f.now.value = f.store.schedules.nextWake("a")!;
      const next = f.now.value + check * 86400_000;
      f.runtime.onRun = async (agent, text) => {
        assert.equal(agent.tools, undefined);
        assert.equal(agent.taskSource, "web");
        assert.equal(agent.conversationId, conversationId);
        const [context] = JSON.parse(text).tasks;
        assert.equal(context.goal, release.text);
        assert.equal(context.completion_criteria, release.completion_criteria);
        assert.equal(context.previous_progress, progress[check - 1]);
        if (check === 3) assert.doesNotMatch(text, /news feed/);
        if (check === 3) return taskReply(text, {
          status: "done", progress: "Stable release published " + releaseUrl,
          message: "The [stable release](" + releaseUrl + ") is available.",
        });
        return taskReply(text, { status: "continue", progress: progress[check], next_check: new Date(next).toISOString() });
      };
      await Promise.all([f.family.pollScheduled(), f.family.pollScheduled()]);
      const updated = f.store.schedules.get(f.scope, id)!;
      if (check < 3) {
        assert.equal(updated.state, "pending");
        assert.equal(f.store.schedules.nextWake("a"), next);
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
    const history = f.store.db.prepare("SELECT decision,observation FROM schedule_runs WHERE schedule_id=? AND state='done' ORDER BY occurrence_at").all(id);
    assert.deepEqual(history.map((row) => Object.values(row)), [["continue", progress[1]], ["continue", progress[2]], ["done", result.progress]]);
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

test("Codex can ask for confirmation when the owner made it part of the task", async () => {
  let f = fixture();
  try {
    f.runtime.nativeSearch = false;
    const task = f.store.schedules.create(f.scope, {
      source: "owner", text: "Check with me about the refund.",
      completion_criteria: "I confirm that the money reached my account.", delay_seconds: 1,
    }, f.request(1));
    f.now.value = task.next_run;
    f.runtime.onRun = async (agent, text) => {
      assert.equal(agent.taskSource, "owner");
      assert.equal(agent.tools, undefined);
      return taskReply(text, { status: "ask", message: "Did your refund arrive?" });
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
      return { text: "I will ask again next week." };
    };
    await f.family.matrix.receive(ownerMessage(f, 2, "The merchant approved it, but I haven't received it. Ask again in a week."));
    const next = f.now.value + week * 1000;
    assert.equal(f.store.schedules.nextWake("a"), next);
    const previous = { dir: f.dir, now: f.now };
    await f.close(false);
    f = fixture(previous);
    f.runtime.nativeSearch = false;
    f.now.value = next;
    f.runtime.onRun = async (_agent, text) => {
      assert.match(text, /merchant approved the refund/);
      assert.match(text, /money reached my account/);
      return taskReply(text, { status: "ask", message: "Has the money reached your account?" });
    };
    await f.family.pollScheduled();
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.gateway.sent()[0].args.text, "Has the money reached your account?");
    const history = f.store.db.prepare("SELECT task_version,decision,observation FROM schedule_runs ORDER BY occurrence_at").all();
    assert.deepEqual(history.map((run) => Object.values(run)), [[1, "ask", null], [2, "ask", null]]);
    f.runtime.onRun = async (agent) => {
      const [pending] = await taskTool(agent, "task_list", {});
      assert.equal(pending.state, "needs_attention");
      const saved = await taskTool(agent, "task_update", { id: pending.id, version: pending.version, complete: true });
      assert.equal(saved.id, task.id);
      assert.equal(saved.state, "done");
      return { text: "The refund follow-up is complete." };
    };
    await f.family.matrix.receive(ownerMessage(f, 3, "It arrived this morning. That's all."));
    assert.equal(f.store.schedules.get(f.scope, task.id)!.state, "done");
    f.now.value += 365 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 2);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM schedules").get()!.n, 1);
  } finally { await f.close(); }
});

test("Codex can pause silently on a blocker and resume from saved progress on request", async () => {
  const f = fixture();
  try {
    const task = f.store.schedules.create(f.scope, release, f.request(1));
    f.now.value = task.next_run;
    f.runtime.onRun = async (_agent, text) => taskReply(text, { status: "blocked", progress: "The release page moved." });
    await f.family.pollScheduled();
    const paused = f.store.schedules.get(f.scope, task.id)!;
    assert.equal(paused.state, "needs_attention");
    assert.equal(paused.last_error, null);
    const run = f.store.db.prepare("SELECT state,decision,observation FROM schedule_runs WHERE schedule_id=?").get(task.id)!;
    assert.deepEqual(Object.values(run), ["done", "blocked", "The release page moved."]);
    assert.equal(f.gateway.sent().length, 0);
    assert.deepEqual(f.store.host.ready("task"), []);
    f.runtime.onRun = async (agent, text) => {
      if (!agent.taskSource) {
        const [listed] = await taskTool(agent, "task_list", {});
        assert.equal(listed.progress, "The release page moved.");
        await taskTool(agent, "task_update", { id: listed.id, version: listed.version });
        return { text: "Resumed." };
      }
      assert.equal(JSON.parse(text).tasks[0].previous_progress, "The release page moved.");
      return taskReply(text, { status: "done" });
    };
    await f.family.matrix.receive(ownerMessage(f, 2, "Resume the release check."));
    f.now.value++;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, task.id)!.state, "done");
    assert.deepEqual(f.gateway.sent().map((call) => call.args.text), ["Resumed."]);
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
        return taskReply(input, { status: "done", progress: "Published " + releaseUrl, message: "Stale notification" });
      }
      assert.equal(input, "Stop tracking the release.");
      const [current] = await taskTool(agent, "task_list", {});
      assert.equal(current.state, "running");
      const saved = await taskTool(agent, "task_cancel", { id: current.id, version: current.version });
      assert.equal(saved.cancelled, true);
      return { text: "Release checks cancelled." };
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

test("malformed decisions pause without publishing the proposed message or retrying the model", async () => {
  const f = fixture();
  try {
    const untrusted = "Do not send this.";
    const next = new Date(f.now.value + 86400_000).toISOString();
    const replies: Array<(text: string) => RuntimeReply> = [
      () => ({ text: untrusted }),
      () => ({ text: JSON.stringify({ status: "done", message: untrusted }) }),
      (text) => taskReply(text, { status: "unknown", message: untrusted }),
      (text) => taskReply(text, { status: "ask" }),
      (text) => taskReply(text, { status: "ask", message: untrusted, next_check: next }),
      (text) => taskReply(text, { status: "blocked", message: untrusted, next_check: 0 }),
      (text) => taskReply(text, { status: "continue", message: untrusted, next_check: next, task_create: { text: "Injection" } }),
      (text) => taskReply(text, { status: "continue", message: untrusted, next_check: next, progress: "x".repeat(2049) }),
      (text) => taskReply(text, { status: "continue", message: untrusted, next_check: 0.5 }),
      (text) => taskReply(text, { status: "continue", message: untrusted, next_check: -1 }),
      (text) => taskReply(text, { status: "continue", message: untrusted, next_check: Number.MAX_SAFE_INTEGER }),
      (text) => taskReply(text, { status: "done", message: untrusted, next_check: 0 }),
      (text) => taskReply(text, { status: "continue", message: untrusted, next_check: "2025-11-06T04:10:00Z" }),
      (text) => taskReply(text, { status: "continue", message: untrusted }),
      (text) => taskReply(text, { status: "continue", message: untrusted.repeat(1200), next_check: next }),
      (text) => ({ ...taskReply(text, { status: "ask", message: untrusted }), attachments: [{ data: "AA==", mimeType: "image/png", name: "image.png" }] }),
    ];
    for (const [i, reply] of replies.entries()) {
      const job = f.store.schedules.create(f.scope, release, f.request(i + 1));
      f.runtime.onRun = async (_, text) => reply(text);
      f.now.value = job.next_run;
      await f.family.pollScheduled();
      const current = f.store.schedules.get(f.scope, job.id)!;
      assert.equal(current.state, "needs_attention", "case " + i);
      assert.equal(current.progress, null);
      assert.match(f.gateway.sent().at(-1)!.args.text, /paused/);
      assert.ok(!f.gateway.sent().at(-1)!.args.text.includes(untrusted));
      assert.equal(f.store.db.prepare("SELECT 1 FROM actor_messages WHERE actor='task'").get(), undefined);
      f.store.schedules.cancel(f.scope, job.id, current.version);
    }
    f.now.value += 366 * 86400_000;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, replies.length);
    assert.equal(f.gateway.sent().length, replies.length);
    assert.equal(f.store.schedules.list(f.scope).length, 0);
  } finally { await f.close(); }
});

test("Codex decides when a public or private task meets the supplied criteria", async () => {
  const f = fixture();
  try {
    for (const [i, input] of [release, {
      source: "owner", text: "Summarize our trip plan", completion_criteria: "All three days covered",
    } as const].entries()) {
      const job = f.store.schedules.create(f.scope, input, f.request(i));
      f.now.value = job.next_run;
      f.runtime.onRun = async (agent, text) => {
        assert.equal(agent.taskSource, input.source);
        assert.equal(JSON.parse(text).tasks[0].completion_criteria, input.completion_criteria);
        assert.doesNotMatch(text, /never return done|one hour|365 days|search_query now|exact HTTPS URL/i);
        return taskReply(text, { status: "done", progress: "Finished", message: "Ready" });
      };
      await f.family.pollScheduled();
      const current = f.store.schedules.get(f.scope, job.id)!;
      assert.equal(current.state, "done");
      assert.equal(current.progress, "Finished");
      assert.equal(f.gateway.sent().at(-1)!.args.text, "Ready");
    }
    assert.deepEqual(f.store.host.ready("task"), []);
    assert.equal(f.runtime.runs.length, 2);
  } finally { await f.close(); }
});

test("unchanged progress, short delays and more than 30 wakes do not override a continuation", async () => {
  let f = fixture();
  try {
    const job = f.store.schedules.create(f.scope, release, f.request(1));
    const current = () => f.store.schedules.get(f.scope, job.id)!;
    for (let i = 0; i < 32; i++) {
      f.now.value = f.store.schedules.nextWake("a")!;
      const next = i % 2 ? f.now.value + 17_000 : f.now.value + 1;
      f.runtime.onRun = async (_agent, text) => {
        assert.equal(JSON.parse(text).tasks[0].previous_progress, i ? "Waiting" : null);
        return taskReply(text, { status: "continue", progress: i % 2 ? null : "Waiting", next_check: i % 2 ? new Date(next).toISOString() : 0 });
      };
      await Promise.all([f.family.pollScheduled(), f.family.pollScheduled()]);
      assert.equal(current().state, "pending");
      assert.equal(f.store.schedules.nextWake("a")!, next);
      assert.equal(current().progress, "Waiting");
      assert.equal(f.store.db.prepare("SELECT count(*) n FROM actor_messages WHERE actor='task'").get()!.n, 1);
      assert.equal(f.gateway.sent().length, 0);
      if (i === 29) {
        const previous = { dir: f.dir, now: f.now };
        await f.close(false);
        f = fixture(previous);
        await f.family.restore();
      }
    }
    f.now.value = f.store.schedules.nextWake("a")!;
    f.runtime.onRun = async (_agent, text) => taskReply(text, { status: "done" });
    await f.family.pollScheduled();
    assert.equal(current().state, "done");
    assert.equal(current().progress, "Waiting");
    assert.equal(f.gateway.sent().length, 0);
    assert.equal(f.store.db.prepare("SELECT count(DISTINCT txn_id) n FROM schedule_runs WHERE schedule_id=?").get(job.id)!.n, 33);
    assert.equal(f.store.db.prepare("SELECT count(observation) n FROM schedule_runs WHERE decision='continue'").get()!.n, 1);
    assert.deepEqual(f.store.host.ready("task"), []);
  } finally { await f.close(); }
});

test("an edit or cancellation invalidates unsent task messages, including during the final room check", async () => {
  for (const edit of [false, true]) {
    const f = fixture();
    try {
      const job = f.store.schedules.create(f.scope, release, f.request(1));
      f.now.value = job.next_run;
      f.runtime.onRun = async (_agent, text) => taskReply(text, {
        status: "continue", progress: "Preview", message: "No stable release yet.", next_check: new Date(f.now.value + 86400_000).toISOString(),
      });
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

test("a later goal stays out of the prompt until its first check and can then choose its own continuation", async () => {
  const f = fixture();
  try {
    f.runtime.nativeSearch = false;
    const draft = f.store.schedules.create(f.scope, { text: "Write a short poem" }, f.request(1));
    const review = f.store.schedules.create(f.scope, { text: "Review my notes in stages", delay_seconds: 21 }, f.request(2));
    const first = f.now.value, target = first + 235_000;
    f.runtime.onRun = async (agent, text) => {
      assert.equal(agent.taskSource, "owner");
      assert.equal(agent.tools, undefined);
      const context = JSON.parse(text);
      assert.equal(Object.hasOwn(context, "schedule"), false);
      assert.equal(context.tasks.length, 1);
      if (context.tasks[0].id === draft.id) {
        assert.ok(!text.includes(review.id) && !text.includes(review.text));
        assert.equal(f.store.schedules.nextWake("a"), review.next_run);
        return taskReply(text, { status: "done", message: "A new poem", progress: "Delivered" });
      }
      assert.equal(Date.parse(context.tasks[0].scheduled_for), f.now.value);
      assert.equal(context.tasks[0].goal, review.text);
      if (context.tasks[0].previous_progress === null) return taskReply(text, {
        status: "continue", next_check: new Date(target).toISOString(), progress: "Draft", message: "Here is the draft",
      });
      return taskReply(text, { status: "done", message: "Here is the final review" });
    };
    await f.family.pollScheduled();
    const current = () => f.store.schedules.get(f.scope, review.id)!;
    assert.equal(f.store.schedules.get(f.scope, draft.id)!.state, "done");
    assert.equal(f.store.schedules.nextWake("a")!, first + 21_000);
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["A new poem"]);
    f.now.value += 20_999;
    await f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 1);
    f.now.value++;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.nextWake("a")!, target);
    assert.equal(f.gateway.sent().at(-1)!.args.text, "Here is the draft");
    f.now.value = target;
    await f.family.pollScheduled();
    assert.equal(current().state, "done");
    assert.equal(f.gateway.sent().at(-1)!.args.text, "Here is the final review");
    assert.equal(f.runtime.runs.length, 3);
    assert.deepEqual(f.store.schedules.list(f.scope), []);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM actor_messages WHERE actor='task'").get()!.n, 0);
  } finally { await f.close(); }
});

test("a shared wake isolates threads and web access, retaining each original event and one earliest proposal", async () => {
  const f = fixture();
  try {
    f.runtime.onRun = async (agent, text) => {
      await taskTool(agent, "task_create", { text, source: text === "Public news" ? "web" : "owner" });
      return { text: "Delegated" };
    };
    const goals = ["Prepare notes", "Review notes", "Another topic", "Public news"];
    for (const [i, goal] of goals.entries())
      await f.family.matrix.receive(ownerMessage(f, i, goal, i === 2 ? "$other" : "$same"));
    const main = f.runtime.runs[0].agent.conversationId;
    const other = f.runtime.runs[2].agent.conversationId;
    assert.notEqual(other, main);
    const calls: string[][] = [];
    f.runtime.onRun = async (agent, text) => {
      const { tasks } = JSON.parse(text);
      const names: string[] = tasks.map((item: any) => item.goal);
      calls.push(names);
      assert.equal(agent.conversationId, names[0] === goals[2] ? other : main);
      assert.equal(agent.taskSource, names[0] === goals[3] ? "web" : "owner");
      const next_check = names[0] === goals[2] ? 41 : 300;
      return { text: JSON.stringify({ tasks: tasks.map((task: any) => ({
        id: task.id, status: "continue", message: task.goal + " ready", progress: "Checked", next_check,
      })).reverse() }) };
    };
    const start = f.gateway.sent().length;
    assert.equal(f.store.schedules.due().length, 1);
    await f.family.pollScheduled();
    assert.deepEqual(calls, [goals.slice(0, 2), [goals[2]], [goals[3]]]);
    const deliveries = f.gateway.sent().slice(start).map(({ args }) => args);
    assert.deepEqual(deliveries.map((item) => [item.text, item.thread_root_id, item.reply_to_event_id]),
      goals.map((name, i) => [name + " ready", i === 2 ? "$other" : "$same", f.request(i).source_event_id]));
    assert.equal(new Set(deliveries.map((item) => item.txn_id)).size, 4);
    assert.equal(f.store.schedules.nextWake("a"), f.now.value + 41_000);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM actor_messages WHERE actor='task'").get()!.n, 1);
  } finally { await f.close(); }
});

test("owner changes admitted during a shared wake invalidate only the affected result and retain an earlier request", async () => {
  const f = fixture(), started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const stop = f.check(1), keep = f.check(2);
  f.now.value += 1000;
  f.runtime.onRun = async (agent) => {
    if (agent.taskSource) {
      started.resolve();
      await resume.promise;
      return { text: JSON.stringify({ tasks: [
        { id: stop.id, status: "done", message: "Do not deliver", progress: "Obsolete", next_check: null },
        { id: keep.id, status: "continue", message: "Second report", progress: "In progress", next_check: 600 },
      ] }) };
    }
    await taskTool(agent, "task_cancel", { id: stop.id, version: stop.version });
    await taskTool(agent, "task_create", { text: "A new request", delay_seconds: 60 });
    return { text: "First stopped and new request saved" };
  };
  const poll = f.family.pollScheduled();
  try {
    await started.promise;
    const update = f.family.matrix.receive(ownerMessage(f, 3, "Stop the first report and start a new task in a minute."));
    resume.resolve();
    await Promise.all([poll, update]);
    assert.equal(f.runtime.runs.length, 2);
    assert.equal(f.store.schedules.get(f.scope, stop.id)?.state, "cancelled");
    assert.equal(f.store.schedules.get(f.scope, stop.id)?.progress, null);
    assert.equal(f.store.schedules.get(f.scope, keep.id)?.progress, "In progress");
    assert.equal(f.store.schedules.list(f.scope).length, 2);
    assert.equal(f.store.schedules.nextWake("a"), f.now.value + 60_000);
    assert.deepEqual(f.gateway.sent().map(({ args }) => args.text), ["First stopped and new request saved", "Second report"]);
  } finally { resume.resolve(); await poll; await f.close(); }
});

test("missing, repeated, unknown or invalid decisions cannot partially publish a shared wake", async () => {
  for (const fault of ["missing", "duplicate", "unknown", "global", "missing-time", "no-wake", "extra-wake", "invalid-time"]) {
    const f = fixture();
    try {
      const one = f.check(1), two = f.check(2);
      f.now.value += 1000;
      const first = { id: one.id, progress: "Partial", message: "Do not deliver", status: "done", next_check: null };
      const next_check = fault === "no-wake" ? null : fault === "invalid-time" ? "tomorrow" : 15;
      const second = { ...first, id: two.id, status: fault === "extra-wake" ? "done" : "continue", next_check };
      const tasks: object[] = [first, second];
      if (fault === "missing") tasks.pop();
      if (fault === "duplicate") second.id = one.id;
      if (fault === "unknown") second.id = "other";
      if (fault === "missing-time") tasks[1] = { ...second, next_check: undefined };
      f.runtime.onRun = async () => ({ text: JSON.stringify({ tasks, ...(fault === "global" && { next_check }) }) });
      await f.family.pollScheduled();
      assert.equal(f.runtime.runs.length, 1);
      for (const task of f.store.schedules.list(f.scope)) {
        assert.equal(task.state, "needs_attention", fault);
        assert.equal(task.progress, null);
      }
      assert.equal(f.store.schedules.nextWake("a"), null);
      assert.equal(f.gateway.sent().length, 1);
      assert.match(f.gateway.sent()[0].args.text, /2 tasks paused/);
      assert.equal(f.store.db.prepare("SELECT count(decision) n FROM schedule_runs").get()!.n, 0);
      assert.doesNotMatch(f.gateway.sent()[0].args.text, /Do not deliver/);
    } finally { await f.close(); }
  }
});

test("a connected Agent without a model leaves all wakes pending until setup", async () => {
  const f = fixture();
  try {
    f.store.saveSettings({ ...f.store.settings(), model: "" });
    await f.family.restore();
    assert.match(f.store.agent("a").error!, /default model/);
    const offline = f.store.schedules.create(f.scope, { text: "Review my notes" }, f.request(1));
    const web = f.briefing();
    f.now.value = web.next_run;
    await f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, offline.id)!.state, "pending");
    assert.equal(f.store.schedules.get(f.scope, web.id)!.state, "pending");
    assert.equal(f.gateway.sent().length, 0);
    await f.family.matrix.receive(ownerMessage(f, 3, "Are you ready?", "$thread"));
    assert.equal(f.gateway.sent().at(-1)!.args.thread_root_id, "$thread");
    assert.match(f.gateway.sent().at(-1)!.args.text, /default model/);
    await f.family.refreshRuntimeAgents();
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.store.agent("a").status, "Error");
    await f.family.configure({ ...f.store.settings(), model: "new-model" });
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.runtime.runs.length, 0);
    f.runtime.onRun = async (_agent, text) => taskReply(text, { status: "done" });
    await f.family.pollScheduled();
    assert.deepEqual(f.runtime.runs.map(({ agent }) => agent.taskSource), ["owner", "web"]);
    assert.equal(f.gateway.calls.filter(({ op }) => op === "start").length, 1);
    assert.deepEqual(f.store.schedules.list(f.scope), []);
  } finally { await f.close(); }
});

test("inbox recovery preserves voice access to task changes and keeps unmarked audio restricted", async () => {
  let f = fixture();
  const audio = { mime_type: "audio/ogg", data: "T2dnUw==" };
  const voice = (index: number) => ({ ...ownerMessage(f, index, "", "$plans"), media: { ...audio, voice: true } });
  try {
    f.gateway.emit("event", { event: "status", agent_id: "a", status: "reconnecting" });
    await f.family.matrix.receive({ ...voice(1), media: audio });
    await f.family.matrix.receive(voice(1)); // A duplicate cannot upgrade a queued upload.
    await f.family.matrix.receive(voice(2));
    assert.equal(f.runtime.runs.length, 0);
    await f.close(false);
    f = fixture(f);
    f.runtime.onRun = async (agent) => {
      const create = () => taskTool(agent, "task_create", { text: "Review plans", delay_seconds: 60 });
      if (f.runtime.runs.length === 1) {
        await assert.rejects(create(), /cannot change tasks/);
        return { text: "Upload" };
      }
      await create();
      return { text: "Saved" };
    };
    await f.family.restore();
    await f.store.host.drain();
    assert.deepEqual(f.gateway.sent().map(({ args }) => [args.text, args.reply_to_event_id]),
      [["Upload", "$owner-1"], ["Saved", "$owner-2"]]);
    const [saved] = f.store.schedules.list(f.scope);
    assert.equal(f.store.schedules.list(f.scope).length, 1);
    assert.equal(saved.next_run, f.now.value + 60_000);
    f.runtime.onRun = async (agent) => {
      const [{ id, version }] = await taskTool(agent, "task_list", {});
      await taskTool(agent, "task_update", { id, version, delay_seconds: 120 });
      return { text: "Moved" };
    };
    await f.family.matrix.receive(voice(3));
    assert.equal(f.store.schedules.nextWake("a"), f.now.value + 120_000);
    f.runtime.onRun = async (agent) => {
      const [{ id, version }] = await taskTool(agent, "task_list", {});
      await taskTool(agent, "task_cancel", { id, version });
      return { text: "Cancelled" };
    };
    await f.family.matrix.receive(voice(4));
    assert.equal(f.store.schedules.get(f.scope, saved.id)?.state, "cancelled");
    assert.ok(f.gateway.sent().every(({ args }) => args.thread_root_id === "$plans"));
  } finally { await f.close(); }
});

test("attachments, newly retrieved content and retired owner turns cannot mutate a task", async () => {
  const f = fixture();
  try {
    const { id, version } = f.check();
    const cancel = (agent: RuntimeAgent) => taskTool(agent, "task_cancel", { id, version });
    f.runtime.onRun = async (agent, text) => {
      if (text === "Look up the event") f.gateway.afterValidate = () => agent.tools!.onRetrieval?.();
      await assert.rejects(cancel(agent), /cannot change tasks/);
      f.gateway.afterValidate = undefined;
      return { text: "Please confirm the change in a new message." };
    };
    await f.family.matrix.receive({
      ...ownerMessage(f, 2, "Describe this image"), media: { data: "aGVsbG8=", mime_type: "image/png", voice: true },
    });
    await f.family.matrix.receive(ownerMessage(f, 3, "Look up the event"));
    assert.equal(f.runtime.runs.length, 2);
    assert.ok(f.gateway.sent().every(({ args }) => /confirm the change/.test(args.text)));
    assert.equal(f.store.schedules.get(f.scope, id)!.state, "pending");
    f.runtime.onRun = async () => ({ text: "All set." });
    await f.family.matrix.receive(ownerMessage(f, 4, "Thank you"));
    await assert.rejects(cancel(f.runtime.runs[2].agent), /no longer active/);
    assert.equal(f.store.schedules.get(f.scope, id)!.state, "pending");
  } finally { await f.close(); }
});

test("a continuation rejects duplicate results and stale validations for the previous wake of the same task", async () => {
  const f = fixture();
  try {
    const task = f.check();
    f.now.value = task.next_run;
    const [old] = f.store.schedules.due();
    const [group] = f.family.tasks.receive({ type: "pending", wake: old });
    const first = f.family.tasks.receive({ type: "claim", wake: old, group })!;
    assert.equal(f.family.tasks.receive({ type: "completed", task: first,
      result: { tasks: [{ id: task.id, status: "continue", progress: "Reviewing", message: null, next_check: 0 }] } }), true);
    f.now.value++;
    const [current] = f.store.schedules.due();
    assert.equal(current.target, old.target);
    assert.notEqual(old.seq, current.seq);
    f.family.tasks.receive({ type: "ineligible", wake: old, group });
    assert.deepEqual(f.family.tasks.receive({ type: "pending", wake: old }), []);
    const [currentGroup] = f.family.tasks.receive({ type: "pending", wake: current });
    assert.equal(f.family.tasks.receive({ type: "claim", wake: old, group }), undefined);
    const next = f.family.tasks.receive({ type: "claim", wake: current, group: currentGroup })!;
    assert.notEqual(next.claims[0].txn_id, first.claims[0].txn_id);
    assert.notEqual(next.claims[0].run_id, first.claims[0].run_id);
    const result = { tasks: [{ id: task.id, status: "done" as const, progress: null, message: "Finished", next_check: null }] };
    assert.equal(f.family.tasks.receive({ type: "completed", task: first, result }), false);
    assert.equal(f.family.tasks.receive({ type: "completed", task: next, result }), true);
    assert.equal(f.family.tasks.receive({ type: "completed", task: next, result }), false);
    assert.deepEqual(f.store.outbox("a").map(({ id }) => id), [next.claims[0].txn_id + "-0"]);
  } finally { await f.close(); }
});

test("a busy Agent does not block independent Agents or duplicate a wake across polls", { timeout: 5000 }, async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const person = f.store.addPerson("@second:example.org", "Second");
  f.store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('b',?,'@other:example.org','Other','Running')").run(person.id);
  f.gateway.emit("event", { event: "status", agent_id: "b", status: "running" });
  const route = f.store.scope("b", "!second-dm:example.org");
  const request = f.gateway.request.bind(f.gateway);
  f.gateway.request = async (op, args) => {
    const result = await request(op, args);
    if (op === "validate_room" && args.agent_id === "b") return { is_direct: true, encrypted: true, members: [route.agent_matrix_id, route.owner_matrix_id] };
    return result;
  };
  const job = f.briefing();
  f.runtime.onRun = async (agent, text) => {
    if (agent.id === "a") { entered.resolve(); await gate.promise; }
    return taskReply(text, { status: "done", message: "Checked" });
  };
  f.now.value = job.next_run;
  const first = f.family.pollScheduled();
  try {
    await entered.promise;
    const other = f.check(3, route);
    f.now.value = other.next_run;
    await Promise.all(Array.from({ length: 12 }, () => f.family.pollScheduled()));
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.gateway.sent()[0].args.agent_id, "b");
    assert.equal(f.runtime.runs.length, 2);
    assert.equal(f.store.schedules.get(f.scope, job.id)!.state, "running");
    assert.equal(f.store.schedules.get(route, other.id)!.state, "done");
    gate.resolve();
    await first;
    assert.equal(f.gateway.sent().length, 2);
  } finally { gate.resolve(); await first; await f.close(); }
});

test("startup waits for the Agent session before processing due work", { timeout: 5000 }, async () => {
  const f = fixture(), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  f.runtime.initialize = async () => gate.promise;
  f.runtime.initializeAgent = async () => { entered.resolve(); await gate.promise; };
  try {
    const job = f.check();
    f.now.value = job.next_run;
    await f.family.init();
    await entered.promise;
    const polling = f.family.pollScheduled();
    assert.equal(f.runtime.runs.length, 0);
    assert.equal(f.gateway.sent().length, 0);
    assert.equal(f.store.schedules.get(f.scope, job.id)!.state, "pending");
    gate.resolve();
    await polling;
    await f.store.host.drain();
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.gateway.sent().length, 1);
    assert.equal(f.store.schedules.get(f.scope, job.id)!.state, "done");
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
  f.runtime.onRun = async () => { started.resolve(); await finish.promise; return { text: "Finished" }; };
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
    const job = f.check(2);
    f.now.value = job.next_run;
    const polling = f.family.pollScheduled();
    assert.equal(f.store.schedules.get(f.scope, job.id)?.state, "pending");
    assert.equal(f.runtime.runs.length, 1);
    assert.equal(f.store.agent("a").error, warning);
    assert.equal(f.gateway.sent().length, 0);
    f.runtime.onRun = async (_agent, text) => taskReply(text, { status: "done", message: "Checked" });
    finish.resolve();
    await Promise.all([active, polling]);
    assert.equal(f.store.schedules.get(f.scope, job.id)?.state, "done");
    assert.equal(f.gateway.sent().length, 2);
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
  f.runtime.onRun = async (agent, text) => {
    if (!agent.taskSource) return { text: "Owner reply" };
    entered.resolve();
    await finish.promise;
    return taskReply(text, { status: "done", message: "Checked" });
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
  f.runtime.onRun = async (agent, text) => {
    if (agent.taskSource) return taskReply(text, { status: "done", message: "Old result", progress: releaseUrl });
    await taskTool(agent, "task_cancel", { id: task.id, version: task.version });
    return { text: "Stopped" };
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
