import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { FamilyAgents } from "./family.js";
import { Store } from "./store.js";
import type { AgentRuntime, RuntimeAgent, RuntimeReply } from "./runtime.js";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "family-feedback-"));
  const store = new Store(directory), owner = store.addPerson("@owner:example.org", "Owner");
  store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('a',?,'@bot:example.org','Bot','Running')").run(owner.id);
  store.saveSettings({ ...store.settings(), homeserver: "https://matrix.example.org", model: "fixture-model" });
  const calls = { runs: 0, stops: 0 };
  const sanitizeError = (value: unknown) => (value instanceof Error ? value.message : String(value)).replaceAll("fixture-private-key", "[redacted]");
  const adapter: AgentRuntime = {
    initialize: async () => {}, validate: async () => {}, models: async () => [],
    selection: async () => ({ thinking_level: "off", thinking_levels: ["off"] }),
    initializeAgent: async () => {},
    memory: async () => ({ consolidated_sessions: 0, summary: [] }),
    triggerMemory: async () => {}, call: async () => {},
    run: async () => { calls.runs++; return { text: "Reply" }; },
    stopAgent: async () => { calls.stops++; }, deactivate: async () => {}, close: async () => {}, sanitizeError,
  };
  const gateway = Object.assign(new EventEmitter(), {
    ready: true, safe: true, failSend: false,
    calls: [] as Array<{ op: string; args: any }>,
    async start() {}, async close() {},
    async request(op: string, args: any) {
      this.calls.push({ op, args });
      if (op === "validate_room" && !this.safe) throw new Error("This room is no longer an encrypted owner-only direct message.");
      if (this.failSend && ["send_message", "send_media", "send_file"].includes(op)) throw new Error("Temporary delivery failure.");
      return { is_direct: true, encrypted: true, members: [owner.matrix_id, "@bot:example.org"] };
    },
  });
  const family = new FamilyAgents(store, gateway as any, adapter as any);
  gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
  const event = (event_id = "$one", body = "Please help") => ({
    agent_id: "a", event_id, room_id: "!dm:example.org", sender: owner.matrix_id, body,
    is_direct: true, members: [owner.matrix_id, "@bot:example.org"],
  });
  return { directory, store, owner, adapter, calls, gateway, family, event,
    async close() { await family.close(); rmSync(directory, { recursive: true, force: true }); } };
}
async function until(check: () => boolean) {
  for (let index = 0; index < 150; index++) { if (check()) return; await delay(2); }
  assert.fail("The expected FamilyAgents operation did not arrive.");
}
async function settle() {
  await nextTurn();
}
const csv = { data: Buffer.from('\uFEFF"Item","Amount"\r\n"Food",42\r\n').toString("base64"), mimeType: "text/csv", name: "家庭预算.csv" };
const png = { name: "photo.png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAnkAAAAASUVORK5CYII=", mimeType: "image/png" };

// Fixtures never start a Matrix client or use application data outside their private temporary directory.
test("a reply starts and stops owner-room typing without producing unnecessary progress messages", async () => {
  const f = fixture();
  try {
    await f.family.matrix.receive(f.event());
    assert.deepEqual(f.gateway.calls.filter((call) => call.op === "set_typing").map((call) => call.args.typing), [true, false]);
    assert.ok(f.gateway.calls.filter((call) => call.op === "set_typing").every((call) => call.args.room_id === f.event().room_id && call.args.agent_id === "a"));
    assert.deepEqual(f.gateway.calls.filter((call) => call.op === "send_message").map((call) => call.args.text), ["Reply"]);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "done");
  } finally { await f.close(); }
});

test("threaded owner turns use stable, distinct conversation keys and return text and attachments to their thread", async () => {
  const f = fixture();
  const agents: RuntimeAgent[] = [];
  f.adapter.run = async (agent) => {
    agents.push(agent);
    return { text: "**Reply**", attachments: [csv, png] };
  };
  try {
    await f.family.matrix.receive(f.event("$main"));
    await f.family.matrix.receive({ ...f.event("$budget-one"), thread_root_id: "$budget", thread_root_body: "Household budget" });
    await f.family.matrix.receive({ ...f.event("$travel-one"), thread_root_id: "$travel" });
    await f.family.matrix.receive({ ...f.event("$budget-two"), thread_root_id: "$budget" });
    assert.deepEqual(agents.map((agent) => agent.id), ["a", "a", "a", "a"]);
    assert.equal(agents[0].conversationId, undefined);
    assert.match(agents[1].conversationId!, /^[0-9a-f]{64}$/);
    assert.notEqual(agents[2].conversationId, agents[1].conversationId);
    assert.equal(agents[3].conversationId, agents[1].conversationId);
    assert.equal(agents[1].initialContext, "Household budget");
    assert.equal(agents[0].initialContext, undefined);

    const sent = f.gateway.calls.filter(({ op }) => ["send_message", "send_media", "send_file"].includes(op));
    const expectedRoutes = [[undefined, undefined], ["$budget", "$budget-one"], ["$travel", "$travel-one"], ["$budget", "$budget-two"]];
    assert.deepEqual(sent.map(({ op, args }) => [op, args.thread_root_id, args.reply_to_event_id]),
      expectedRoutes.flatMap((route) => ["send_message", "send_file", "send_media"].map((op) => [op, ...route])));
    assert.equal(sent[2].args.data, png.data);
    assert.equal(sent[2].args.filename, png.name);
  } finally { await f.close(); }
});

test("a slow reply stays silent until the final answer and stops typing before delivery", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const f = fixture(), result = deferred<RuntimeReply>();
  const event = { ...f.event(), thread_root_id: "$budget" };
  f.adapter.run = async () => { f.calls.runs++; return result.promise; };
  let receiving: Promise<void> | undefined;
  try {
    receiving = f.family.matrix.receive(event);
    await settle();
    assert.equal(f.calls.runs, 1);
    t.mock.timers.tick(24_001);
    await settle();
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_message").length, 0);
    assert.equal(f.store.outbox("a").length, 0);
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing" && !call.args.typing).length, 0);
    result.resolve({ text: "**Finished the analysis**" });
    await receiving;
    await f.family.matrix.receive(event);
    assert.equal(f.calls.runs, 1);
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_message").length, 1);
    const replies = f.gateway.calls.filter((call) => call.op === "send_message" && call.args.text === "**Finished the analysis**");
    assert.equal(replies.length, 1);
    assert.equal(replies[0].args.markdown, true);
    assert.equal(replies[0].args.thread_root_id, "$budget");
    assert.equal(replies[0].args.reply_to_event_id, "$one");
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing").at(-1)!.args.typing, false);
    assert.ok(f.gateway.calls.findIndex((call) => call.op === "set_typing" && !call.args.typing) < f.gateway.calls.indexOf(replies[0]));
  } finally { t.mock.timers.reset(); result.resolve({ text: "Closed" }); await receiving; await f.close(); }
});

test("typing cleanup drains a delayed start and finishes before delivery or the next queued turn", async () => {
  const f = fixture(), first = deferred<RuntimeReply>(), start = deferred<void>(), stop = deferred<void>();
  const request = f.gateway.request.bind(f.gateway), completed: boolean[] = [];
  let starts = 0, stops = 0;
  f.gateway.request = async (op, args) => {
    const result = await request(op, args);
    if (op === "set_typing") {
      if (args.typing && ++starts === 1) await start.promise;
      if (!args.typing && ++stops === 1) await stop.promise;
      completed.push(args.typing);
    }
    return result;
  };
  f.adapter.run = async () => ++f.calls.runs === 1 ? first.promise : { text: "Second" };
  const receiving = [f.family.matrix.receive(f.event("$first"))];
  try {
    await until(() => f.calls.runs === 1);
    receiving.push(f.family.matrix.receive(f.event("$second")));
    await until(() => f.gateway.calls.some(({ op, args }) => op === "ack_event" && args.event_id === "$second"));
    first.resolve({ text: "First" });
    await settle();
    assert.equal(stops, 0, "The final stop waits for the in-flight start.");
    assert.equal(f.calls.runs, 1);
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_message").length, 0);
    start.resolve();
    await until(() => stops === 1);
    assert.equal(f.calls.runs, 1, "The next turn waits for the preceding stop acknowledgement.");
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_message").length, 0);
    stop.resolve();
    await Promise.all(receiving);
    assert.deepEqual(completed, [true, false, true, false]);
    assert.deepEqual(f.gateway.calls.filter((call) => call.op === "send_message").map((call) => call.args.text), ["First", "Second"]);
  } finally {
    first.resolve({ text: "" }); start.resolve(); stop.resolve();
    await Promise.allSettled(receiving); await f.close();
  }
});

test("typing refreshes coalesce while pending and cannot restart typing after completion", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const f = fixture(), result = deferred<RuntimeReply>(), initial = deferred<void>(), refresh = deferred<void>();
  const request = f.gateway.request.bind(f.gateway);
  let starts = 0;
  f.gateway.request = async (op, args) => {
    const response = await request(op, args);
    if (op === "set_typing" && args.typing) await (++starts === 1 ? initial.promise : refresh.promise);
    return response;
  };
  f.adapter.run = async () => { f.calls.runs++; return result.promise; };
  const receiving = f.family.matrix.receive(f.event());
  try {
    await settle();
    assert.equal(starts, 1);
    t.mock.timers.tick(40_000);
    await settle();
    assert.equal(starts, 1, "Refresh ticks cannot overlap an outstanding typing request.");
    initial.resolve();
    await settle();
    t.mock.timers.tick(8000);
    await settle();
    assert.equal(starts, 2);
    result.resolve({ text: "Finished" });
    await settle();
    t.mock.timers.tick(40_000);
    await settle();
    assert.equal(starts, 2);
    assert.equal(f.gateway.calls.filter(({ op, args }) => op === "set_typing" && !args.typing).length, 0);
    refresh.resolve();
    await receiving;
    const typing = f.gateway.calls.filter((call) => call.op === "set_typing");
    assert.deepEqual(typing.map((call) => call.args.typing), [true, true, false]);
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing").length, typing.length);
  } finally {
    t.mock.timers.reset(); initial.resolve(); refresh.resolve(); result.resolve({ text: "" });
    await receiving; await f.close();
  }
});

test("a model failure waits for typing cleanup before delivering its error", async () => {
  const f = fixture(), stop = deferred<void>();
  const request = f.gateway.request.bind(f.gateway);
  let stopping = false;
  f.gateway.request = async (op, args) => {
    const response = await request(op, args);
    if (op === "set_typing" && !args.typing) { stopping = true; await stop.promise; }
    return response;
  };
  f.adapter.run = async () => { throw new Error("The model is unavailable."); };
  const receiving = f.family.matrix.receive(f.event());
  try {
    await until(() => stopping);
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_message").length, 0);
    stop.resolve();
    await receiving;
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing" && !call.args.typing).length, 1);
    assert.match(f.gateway.calls.find((call) => call.op === "send_message")!.args.text, /model is unavailable/);
  } finally { stop.resolve(); await receiving; await f.close(); }
});

test("a committed cancellation cannot replay its owner turn during cleanup", { timeout: 5000 }, async () => {
  const f = fixture(), result = deferred<RuntimeReply>(), cancelled = deferred<void>();
  f.adapter.run = async () => { f.calls.runs++; return result.promise; };
  f.adapter.stopAgent = async () => { cancelled.resolve(); };
  const receiving = f.family.matrix.receive(f.event());
  let cancel: Promise<void> | undefined;
  try {
    await until(() => f.calls.runs === 1);
    cancel = f.family.matrix.receive(f.event("$stop", "cancel"));
    await cancelled.promise;
    const dir = mkdtempSync(join(f.directory, "reopen-"));
    f.store.db.prepare("VACUUM INTO ?").run(join(dir, "application.sqlite"));
    const restored = new Store(dir);
    try {
      assert.equal(restored.pending("a").length, 0);
      assert.equal(restored.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "interrupted");
      assert.equal(restored.db.prepare("SELECT state FROM inbox WHERE event_id='$stop'").get()!.state, "done");
    } finally { restored.close(); }
    result.resolve({ text: "Late result" });
    await Promise.all([cancel, receiving]);
    assert.match(f.gateway.calls.find((call) => call.op === "send_message")!.args.text, /Reply cancelled/);
  } finally { result.resolve({ text: "Closed" }); await Promise.allSettled([cancel, receiving]); await f.close(); }
});

test("cancellation stops typing before the model acknowledges interruption", async () => {
  const f = fixture(), result = deferred<RuntimeReply>(), stopped = deferred<void>();
  f.adapter.run = async () => { f.calls.runs++; return result.promise; };
  f.adapter.stopAgent = async () => { f.calls.stops++; await stopped.promise; result.reject(new Error("Interrupted")); };
  const receiving = f.family.matrix.receive(f.event());
  let cancelling: Promise<void> | undefined;
  try {
    await until(() => f.calls.runs === 1);
    cancelling = f.family.matrix.receive(f.event("$cancel", "取消"));
    await until(() => f.calls.stops === 1);
    await until(() => f.gateway.calls.some(({ op, args }) => op === "set_typing" && !args.typing));
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_message").length, 0);
    stopped.resolve();
    await Promise.all([receiving, cancelling]);
    assert.equal(f.gateway.calls.filter(({ op, args }) => op === "set_typing" && !args.typing).length, 1);
    assert.match(f.gateway.calls.find((call) => call.op === "send_message")!.args.text, /Reply cancelled/);
  } finally { stopped.resolve(); result.resolve({ text: "" }); await Promise.allSettled([receiving, cancelling]); await f.close(); }
});

test("a completed model reply remains cancellable while typing cleanup is pending", async () => {
  const f = fixture(), stop = deferred<void>();
  const request = f.gateway.request.bind(f.gateway);
  let stopping = false;
  f.gateway.request = async (op, args) => {
    const response = await request(op, args);
    if (op === "set_typing" && !args.typing) { stopping = true; await stop.promise; }
    return response;
  };
  const receiving = f.family.matrix.receive(f.event());
  let cancelling: Promise<void> | undefined;
  try {
    await until(() => stopping);
    assert.equal(f.calls.runs, 1);
    cancelling = f.family.matrix.receive(f.event("$cancel", "cancel"));
    await until(() => f.calls.stops === 1);
    stop.resolve();
    await Promise.all([receiving, cancelling]);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "failed");
    const sent = f.gateway.calls.filter((call) => call.op === "send_message");
    assert.equal(sent.length, 1);
    assert.match(sent[0].args.text, /Reply cancelled/);
    assert.equal(f.gateway.calls.filter(({ op, args }) => op === "set_typing" && !args.typing).length, 1);
  } finally { stop.resolve(); await Promise.allSettled([receiving, cancelling]); await f.close(); }
});

test("shutdown aborts a completed model reply while typing cleanup is pending", async () => {
  const f = fixture(), stop = deferred<void>();
  const request = f.gateway.request.bind(f.gateway);
  let stopping = false, gatewayClosed = false;
  f.gateway.request = async (op, args) => {
    const response = await request(op, args);
    if (op === "set_typing" && !args.typing) { stopping = true; await stop.promise; }
    return response;
  };
  f.gateway.close = async () => { gatewayClosed = true; };
  const receiving = f.family.matrix.receive(f.event());
  let closing: Promise<void> | undefined;
  try {
    await until(() => stopping);
    assert.equal(f.calls.runs, 1);
    closing = f.family.close();
    await settle();
    assert.equal(gatewayClosed, false);
    stop.resolve();
    await Promise.all([receiving, closing]);
    assert.equal(gatewayClosed, true);
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_message").length, 0);
    assert.equal(f.gateway.calls.filter(({ op, args }) => op === "set_typing" && !args.typing).length, 1);
  } finally {
    stop.resolve(); await Promise.allSettled([receiving, closing]);
    if (closing) rmSync(f.directory, { recursive: true, force: true });
    else await f.close();
  }
});

test("shutdown waits for pending typing cleanup before closing the Gateway", async () => {
  const f = fixture(), result = deferred<RuntimeReply>(), start = deferred<void>(), stop = deferred<void>();
  const request = f.gateway.request.bind(f.gateway);
  let stopping = false, gatewayClosed = false;
  f.gateway.request = async (op, args) => {
    const response = await request(op, args);
    if (op === "set_typing") {
      if (args.typing) await start.promise;
      else { stopping = true; await stop.promise; }
    }
    return response;
  };
  f.gateway.close = async () => { gatewayClosed = true; };
  f.adapter.run = async () => { f.calls.runs++; return result.promise; };
  f.adapter.close = async () => { result.reject(new Error("Service stopped.")); };
  const receiving = f.family.matrix.receive(f.event());
  let closing: Promise<void> | undefined;
  try {
    await until(() => f.calls.runs === 1);
    closing = f.family.close();
    await settle();
    assert.equal(stopping, false);
    assert.equal(gatewayClosed, false);
    start.resolve();
    await until(() => stopping);
    assert.equal(gatewayClosed, false);
    stop.resolve();
    await Promise.all([receiving, closing]);
    assert.equal(gatewayClosed, true);
    assert.deepEqual(f.gateway.calls.filter((call) => call.op === "set_typing").map((call) => call.args.typing), [true, false]);
  } finally {
    start.resolve(); stop.resolve(); result.resolve({ text: "" });
    await Promise.allSettled([receiving, closing]);
    if (closing) rmSync(f.directory, { recursive: true, force: true });
    else await f.close();
  }
});

test("model failure queues sanitized owner feedback with a stable delivery transaction and never reruns the failed prompt", async () => {
  const f = fixture();
  const event = { ...f.event(), thread_root_id: "$budget" };
  f.adapter.run = async () => { f.calls.runs++; throw new Error("Provider rejected fixture-private-key"); };
  f.gateway.failSend = true;
  try {
    await f.family.matrix.receive(event);
    assert.equal(f.calls.runs, 1);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "failed");
    const pending = f.store.outbox("a");
    assert.equal(pending.length, 1);
    assert.match(JSON.parse(pending[0].payload).text, /Provider rejected \[redacted\]/);
    assert.doesNotMatch(pending[0].payload, /fixture-private-key/);
    await f.family.matrix.receive(event);
    assert.equal(f.calls.runs, 1);
    f.gateway.failSend = false;
    await f.family.refreshRuntimeAgents();
    const attempts = f.gateway.calls.filter((call) => call.op === "send_message");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].args.txn_id, attempts[1].args.txn_id);
    assert.equal(attempts[1].args.room_id, f.event().room_id);
    assert.equal(attempts[1].args.thread_root_id, "$budget");
    assert.equal(attempts[1].args.reply_to_event_id, "$one");
    assert.equal(f.store.outbox("a").length, 0);
    await f.family.matrix.receive(event);
    assert.equal(f.calls.runs, 1);
  } finally { await f.close(); }
});

test("unmarked audio stays in its thread and its caption cannot cancel a reply or authorize a task", async () => {
  const f = fixture(), voice = { mime_type: "audio/ogg", data: "T2dnUw==" };
  const event = { ...f.event("$voice", "cancel"), thread_root_id: "$conversation", media: voice };
  const attempts: unknown[] = [];
  f.adapter.run = async (agent, _, text, media) => {
    attempts.push([text, media]);
    assert.ok(agent.conversationId);
    assert.deepEqual(agent.tools!.definitions.map(({ name }) => name), ["task_list"]);
    await assert.rejects(agent.tools!.execute("task_create", { text: "Start a task" },
      { callId: "voice", signal: new AbortController().signal }), /unavailable/);
    return { text: "Voice reply" };
  };
  try {
    await f.family.matrix.receive({ ...event, sender: "@stranger:example.org", media: { ...voice, voice: true } });
    assert.equal(f.gateway.calls.length, 0);
    await f.family.matrix.receive(event);
    await f.family.matrix.receive(event);
    assert.deepEqual(attempts, [["cancel", [{ mimeType: voice.mime_type, data: voice.data }]]]);
    assert.equal(f.calls.stops, 0);
    assert.deepEqual(f.gateway.calls.filter(({ op }) => op === "set_typing").map(({ args }) => args.typing), [true, false]);
    const responses = f.gateway.calls.filter(({ op }) => op.startsWith("send_"));
    assert.deepEqual(responses.map(({ args }) => [args.text, args.thread_root_id, args.reply_to_event_id]),
      [["Voice reply", "$conversation", "$voice"]]);
  } finally { await f.close(); }
});

test("unsupported and oversized voice messages receive a single notice without retaining bytes", async () => {
  const f = fixture();
  try {
    const cases = [
      { rejected: "m.audio" },
      { media: { mime_type: "audio/ogg", data: "", voice: true } },
      { media: { mime_type: "audio/webm", data: "invalid!" } },
      { media: { mime_type: "audio/ogg;other", data: "T2dnUw==" } },
      { media: { mime_type: "audio/mp4", data: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") } },
    ];
    for (const [index, fields] of cases.entries()) {
      const event = { ...f.event("$voice-" + index, "Private caption"), ...fields };
      await f.family.matrix.receive(event);
      await f.family.matrix.receive(event);
      const row = f.store.db.prepare("SELECT state,payload FROM inbox WHERE event_id=?").get(event.event_id)!;
      assert.equal(row.state, "rejected");
      assert.deepEqual(Object.keys(JSON.parse(String(row.payload))).sort(), ["body", "rejected"]);
      assert.doesNotMatch(String(row.payload), /Private caption|T2dnUw|invalid!/);
    }
    assert.equal(f.calls.runs, 0);
    const replies = f.gateway.calls.filter(({ op }) => op === "send_message");
    assert.equal(replies.length, cases.length);
    assert.ok(replies.every(({ args }) => args.text.includes("voice message up to 8 MiB")));
  } finally { await f.close(); }
});

test("an invalid attachment sends one owner-visible rejection while duplicate events retain neither bytes nor extra notices", async () => {
  const f = fixture();
  try {
    const bad = { ...f.event("$bad"), media: { data: "private-upload-bytes", mime_type: "image/svg+xml" } };
    await f.family.matrix.receive(bad); await f.family.matrix.receive(bad);
    const row = f.store.db.prepare("SELECT state,payload FROM inbox WHERE event_id='$bad'").get()!;
    assert.equal(row.state, "rejected");
    assert.doesNotMatch(String(row.payload), /private-upload-bytes/);
    assert.equal(f.calls.runs, 0);
    const notices = f.gateway.calls.filter((call) => call.op === "send_message");
    assert.equal(notices.length, 1);
    assert.match(notices[0].args.text, /couldn't process this attachment/);
    assert.equal(f.gateway.calls.filter((call) => call.op === "ack_event").length, 2);
  } finally { await f.close(); }
});

test("a rejected input commits its notice before acknowledgement and preserves a runtime failure", async () => {
  const f = fixture();
  try {
    const bad = { ...f.event("$bad"), rejected: "m.file", thread_root_id: "$thread" };
    f.store.runtimeStatus("a", "Error", "Session unavailable.");
    f.store.db.exec("CREATE TRIGGER fail_notice BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'storage failed'); END");
    await assert.rejects(f.family.matrix.receive(bad), /storage failed/);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$bad'").get(), undefined);
    assert.equal(f.gateway.calls.length, 0);
    f.store.db.exec("DROP TRIGGER fail_notice");
    await f.family.matrix.receive(bad);
    assert.equal(f.store.agent("a").error, "Session unavailable.");
    assert.equal(f.gateway.calls.filter(({ op }) => op === "ack_event").length, 1);
    const notice = f.gateway.calls.find(({ op }) => op === "send_message")!;
    assert.equal(notice.args.thread_root_id, "$thread");
    assert.equal(notice.args.reply_to_event_id, "$bad");
  } finally { await f.close(); }
});

test("Matrix cancel interrupts an active reply and rejects files that arrive after cancellation", async () => {
  const f = fixture(), finish = deferred<RuntimeReply>(), stopped = deferred<RuntimeReply>();
  f.adapter.run = async () => { f.calls.runs++; return Promise.race([finish.promise, stopped.promise]); };
  f.adapter.stopAgent = async () => { f.calls.stops++; stopped.reject(new Error("Interrupted")); };
  let receiving: Promise<void> | undefined;
  try {
    receiving = f.family.matrix.receive({ ...f.event(), thread_root_id: "$budget" });
    await until(() => f.calls.runs === 1);
    await f.family.matrix.receive({ ...f.event("$wrong-cancel", "取消"), thread_root_id: "$travel" });
    assert.equal(f.calls.stops, 0);
    await f.family.matrix.receive({ ...f.event("$cancel", "取消"), thread_root_id: "$budget" });
    await receiving;
    finish.resolve({ text: "This late file must not be delivered", attachments: [csv] });
    await delay(2);
    assert.equal(f.calls.stops, 1);
    assert.equal(f.calls.runs, 1);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$cancel'").get()!.state, "done");
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "failed");
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_file").length, 0);
    const notices = f.gateway.calls.filter((call) => call.op === "send_message");
    assert.equal(notices.length, 2);
    assert.match(notices[0].args.text, /no active reply/);
    assert.equal(notices[0].args.thread_root_id, "$travel");
    assert.match(notices[1].args.text, /Reply cancelled/);
    assert.equal(notices[1].args.thread_root_id, "$budget");
    assert.equal(f.gateway.calls.filter((call) => call.op === "set_typing").at(-1)!.args.typing, false);
  } finally { finish.resolve({ text: "Closed" }); stopped.reject(new Error("Closed")); await receiving; await f.close(); }
});

test("a delayed cancellation acknowledgement cannot interrupt a newer turn in the same thread", async () => {
  const f = fixture(), first = deferred<RuntimeReply>(), second = deferred<RuntimeReply>();
  const ackWaiting = deferred<void>(), ack = deferred<void>();
  const request = f.gateway.request.bind(f.gateway);
  f.gateway.request = async (op, args) => {
    if (op === "ack_event" && args.event_id === "$cancel") {
      ackWaiting.resolve();
      await ack.promise;
    }
    return request(op, args);
  };
  f.adapter.run = async () => ++f.calls.runs === 1 ? first.promise : second.promise;
  const event = (id: string, body?: string) => ({ ...f.event(id, body), thread_root_id: "$budget" });
  const receiving = [f.family.matrix.receive(event("$first"))];
  try {
    await until(() => f.calls.runs === 1);
    receiving.push(f.family.matrix.receive(event("$second")), f.family.matrix.receive(event("$cancel", "cancel")));
    await ackWaiting.promise;
    first.resolve({ text: "First" });
    await until(() => f.calls.runs === 2);
    ack.resolve();
    await receiving[2];
    second.resolve({ text: "Second" });
    await Promise.all(receiving);
    assert.equal(f.calls.stops, 0);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$second'").get()!.state, "done");
    assert.equal(f.gateway.calls.filter(({ op, args }) => op === "send_message" && /no active reply/.test(args.text)).length, 1);
  } finally {
    ack.resolve(); first.resolve({ text: "" }); second.resolve({ text: "" });
    await Promise.allSettled(receiving);
    await f.close();
  }
});

test("exported files use the encrypted-file Gateway route with a fresh room check and stable transaction", async () => {
  const f = fixture();
  f.adapter.run = async () => { f.calls.runs++; return { text: "The report is ready", attachments: [csv] }; };
  try {
    await f.family.matrix.receive(f.event());
    const sent = f.gateway.calls.find((call) => call.op === "send_file")!;
    assert.ok(sent);
    assert.deepEqual({ data: sent.args.data, mime_type: sent.args.mime_type, filename: sent.args.filename }, { data: csv.data, mime_type: csv.mimeType, filename: csv.name });
    assert.equal(sent.args.room_id, f.event().room_id);
    assert.ok(sent.args.txn_id);
    const index = f.gateway.calls.indexOf(sent);
    assert.equal(f.gateway.calls[index - 1].op, "validate_room");
    await f.family.matrix.receive(f.event());
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_file").length, 1);
    assert.equal(f.calls.runs, 1);
  } finally { await f.close(); }
});

test("a routing change after model completion holds file delivery and retries only the stored file", async () => {
  const f = fixture();
  f.adapter.run = async () => { f.calls.runs++; f.gateway.safe = false; return { text: "", attachments: [csv] }; };
  try {
    await f.family.matrix.receive(f.event());
    assert.equal(f.gateway.calls.filter((call) => call.op === "send_file").length, 0);
    const pending = f.store.outbox("a");
    assert.equal(pending.length, 1);
    const txn = pending[0].id;
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "done");
    f.gateway.safe = true;
    await f.family.refreshRuntimeAgents();
    const files = f.gateway.calls.filter((call) => call.op === "send_file");
    assert.equal(files.length, 1);
    assert.equal(files[0].args.txn_id, txn);
    assert.equal(f.calls.runs, 1);
  } finally { await f.close(); }
});

test("invalid runtime file metadata and encoding cannot produce an outbound attachment", async () => {
  const bad = [
    { ...csv, name: "../../private.csv" }, { ...csv, mimeType: "application/x-executable" }, { ...csv, data: "Zh==" },
    { ...csv, mimeType: "application/pdf", name: "report.pdf" },
    { ...csv, mimeType: "application/pdf", name: "report.csv", data: Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64") },
    { ...csv, data: Buffer.from([0xff, 0xfe]).toString("base64") },
    { ...png, name: "../photo.png" }, { ...png, data: csv.data }, { ...png, mimeType: "image/jpeg" },
    { ...csv, name: "C:report.csv" },
    { ...csv, name: "report\u202e.csv" },
  ];
  for (const file of bad) {
    const f = fixture();
    f.adapter.run = async () => ({ text: "Do not publish this success claim", attachments: [png, file] });
    try {
      await f.family.matrix.receive(f.event());
      assert.ok(!f.gateway.calls.some((call) => call.op === "send_media" || call.op === "send_file"));
      assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "failed");
      assert.ok(f.gateway.calls.some((call) => call.op === "send_message" && /file|CSV|PDF|export/i.test(call.args.text)));
      assert.ok(!f.gateway.calls.some((call) => call.op === "send_message" && call.args.text === "Do not publish this success claim"));
    } finally { await f.close(); }
  }
});

test("per-Agent turns serialize across threads while another Agent makes independent progress", { timeout: 5000 }, async () => {
  const f = fixture();
  const gate = deferred<void>(), started = deferred<void>(), order: string[] = [];
  const owner = f.store.addPerson("@other:example.org", "Other");
  f.store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('b',?,'@otherbot:example.org','Second','Running')").run(owner.id);
  f.gateway.emit("event", { event: "status", agent_id: "b", status: "running" });
  const other = { ...f.event("$first", "b"), agent_id: "b", sender: owner.matrix_id, room_id: "!other:example.org",
    members: [owner.matrix_id, "@otherbot:example.org"] };
  const request = f.gateway.request.bind(f.gateway);
  f.gateway.request = async (op, args) => {
    assert.equal(f.store.db.isTransaction, false);
    const result = await request(op, args);
    return args.agent_id === "a" ? result : { ...result, members: other.members };
  };
  f.adapter.run = async (agent, _, text) => {
    assert.equal(f.store.db.isTransaction, false);
    assert.equal(text[0], agent.id);
    order.push(text);
    if (text === "a1") { started.resolve(); await gate.promise; order.push("a2"); }
    return { text: "Reply to " + text };
  };
  const first = f.family.matrix.receive(f.event("$first", "a1"));
  try {
    await started.promise;
    const next = f.family.matrix.receive({ ...f.event("$next", "a3"), thread_root_id: "$budget" });
    await f.family.matrix.receive(other);
    assert.deepEqual(order, ["a1", "b"]);
    assert.equal(f.store.pending("a")[0].event_id, "$next");
    assert.deepEqual(f.gateway.calls.filter(({ op }) => op === "send_message").map(({ args }) => args.room_id), [other.room_id]);
    gate.resolve();
    await Promise.all([first, next]);
    assert.deepEqual(order, ["a1", "b", "a2", "a3"]);
    assert.deepEqual(f.gateway.calls.filter(({ op }) => op === "send_message").map(({ args }) => args.thread_root_id),
      [undefined, undefined, "$budget"]);
    assert.equal(f.family.activeTurn("a"), undefined);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM actor_messages").get()!.n, 0);
  } finally { gate.resolve(); await first; await f.close(); }
});

test("shutdown preserves the input order before inference and never replays a submitted turn", { timeout: 5000 }, async () => {
  for (const preparing of [true, false]) {
    const f = fixture(), blocked = deferred<void>(), release = deferred<void>();
    const request = f.gateway.request.bind(f.gateway);
    let validations = 0;
    f.gateway.request = async (op, args) => {
      if (op === "validate_room" && ++validations === 1 && preparing) {
        blocked.resolve();
        await release.promise;
      }
      return request(op, args);
    };
    const executed: string[] = [];
    f.adapter.run = async (_, __, text) => {
      executed.push(text);
      if (!preparing) { blocked.resolve(); await release.promise; }
      return { text: "Result" };
    };
    const first = f.family.matrix.receive(f.event("$one", "First"));
    let restored: FamilyAgents | undefined;
    try {
      await blocked.promise;
      const second = f.family.matrix.receive(f.event("$two", "Second"));
      const closing = f.family.close();
      assert.equal(f.family.close(), closing);
      release.resolve();
      await Promise.all([first, second, closing]);
      assert.equal(f.gateway.calls.some(({ op }) => op === "send_message"), false);
      const store = new Store(f.directory);
      restored = new FamilyAgents(store, f.gateway as any, f.adapter as any);
      assert.deepEqual(store.pending("a").map((item) => item.event_id), preparing ? ["$one", "$two"] : ["$two"]);
      assert.equal(store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, preparing ? "queued" : "interrupted");
      await restored.restore();
      await store.host.drain();
      assert.deepEqual(executed, ["First", "Second"]);
      assert.equal(store.pending("a").length, 0);
      assert.equal(f.gateway.calls.filter(({ op }) => op === "send_message").length, preparing ? 2 : 1);
    } finally {
      release.resolve();
      await restored?.close();
      await f.close();
    }
  }
});

test("a lost spool acknowledgement and unknown send outcome reuse the same receipt and Matrix transaction", async () => {
  const f = fixture(), request = f.gateway.request.bind(f.gateway);
  const accepted = new Set<string>();
  let acknowledgements = 0, sends = 0;
  f.gateway.request = async (op, args) => {
    const answer = await request(op, args);
    if (op === "ack_event") {
      assert.equal(f.store.db.isTransaction, false);
      assert.ok(f.store.db.prepare("SELECT 1 FROM inbox WHERE event_id=?").get(args.event_id));
      if (++acknowledgements === 1) throw new Error("Lost spool acknowledgement");
    }
    if (op === "send_message") {
      accepted.add(args.txn_id);
      if (++sends === 1) throw new Error("Connection lost after sending");
    }
    return answer;
  };
  try {
    const event = { ...f.event(), thread_root_id: "$topic" };
    await f.family.matrix.receive(event);
    const [pending] = f.store.outbox("a");
    assert.deepEqual([...accepted], [pending.id]);
    await f.family.matrix.receive(event);
    assert.equal(acknowledgements, 2);
    await Promise.all([f.family.matrix.flush("a"), f.family.matrix.flush("a")]);
    assert.equal(f.calls.runs, 1);
    assert.equal(sends, 2);
    assert.deepEqual([...accepted], [pending.id]);
    assert.equal(f.store.outbox("a").length, 0);
    assert.ok(f.gateway.calls.filter(({ op }) => op === "send_message").every(({ args }) =>
      args.thread_root_id === "$topic" && args.reply_to_event_id === event.event_id));
  } finally { await f.close(); }
});

test("a queued stop takes effect before later owner work and start resumes the durable inbox", async () => {
  const f = fixture(), gate = deferred<void>(), started = deferred<void>();
  const runs: string[] = [];
  f.adapter.run = async (_, __, text) => {
    runs.push(text);
    started.resolve();
    await gate.promise;
    return { text: "Done" };
  };
  const first = f.family.matrix.receive(f.event("$one", "First"));
  try {
    await started.promise;
    const stop = f.family.lifecycle("a", "stop", 1);
    const second = f.family.matrix.receive(f.event("$two", "Second"));
    gate.resolve();
    await Promise.all([first, stop, second]);
    assert.deepEqual(runs, ["First"]);
    assert.equal(f.store.pending("a")[0].event_id, "$two");
    await f.family.lifecycle("a", "start", 2);
    await f.store.host.drain();
    assert.deepEqual(runs, ["First", "Second"]);
  } finally { gate.resolve(); await f.close(); }
});

test("coalesced inbox wakeups cannot take later mail across a queued stop", { timeout: 5000 }, async () => {
  const f = fixture(), gate = deferred<void>(), started = deferred<void>();
  const runs: string[] = [];
  f.adapter.run = async (_, __, text) => {
    runs.push(text);
    started.resolve();
    await gate.promise;
    return { text };
  };
  const first = f.family.matrix.receive(f.event("$a", "A"));
  try {
    await started.promise;
    const earlier = ["B", "C"].map((text) => f.family.matrix.receive(f.event("$" + text, text)));
    await settle();
    const stop = f.family.lifecycle("a", "stop", 1);
    const later = ["D", "E"].map((text) => f.family.matrix.receive(f.event("$" + text, text)));
    await settle();
    gate.resolve();
    await Promise.all([first, ...earlier, stop, ...later]);
    assert.deepEqual(runs, ["A", "B", "C"]);
    assert.deepEqual(f.store.pending("a").map((item) => item.event_id), ["$D", "$E"]);
    await f.family.lifecycle("a", "start", 2);
    await f.store.host.drain();
    assert.deepEqual(runs, ["A", "B", "C", "D", "E"]);
    assert.equal(f.store.pending("a").length, 0);
  } finally { gate.resolve(); await f.close(); }
});

test("a slow spool acknowledgement cannot move an admitted request behind Stop", { timeout: 5000 }, async () => {
  const f = fixture(), ack = deferred<void>(), requested = deferred<void>();
  const request = f.gateway.request.bind(f.gateway);
  f.gateway.request = async (op, args) => {
    if (op === "ack_event") {
      requested.resolve();
      await ack.promise;
    }
    return request(op, args);
  };
  const receiving = f.family.matrix.receive(f.event());
  try {
    await requested.promise;
    const stop = f.family.lifecycle("a", "stop", 1);
    ack.resolve();
    await Promise.all([receiving, stop]);
    assert.equal(f.calls.runs, 1);
    assert.equal(f.store.pending("a").length, 0);
    assert.deepEqual(f.gateway.calls.filter(({ op }) => ["send_message", "stop"].includes(op)).map(({ op }) => op),
      ["send_message", "stop"]);
  } finally { ack.resolve(); await f.close(); }
});

test("a failed attachment insert rolls back the text, attachment and mailbox before reporting the failure", async () => {
  const f = fixture();
  f.adapter.run = async () => ({ text: "The export is ready", attachments: [csv] });
  try {
    f.store.db.exec(`CREATE TRIGGER reject_file BEFORE INSERT ON outbox WHEN json_type(NEW.payload,'$.file') IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'file storage unavailable'); END`);
    await f.family.matrix.receive(f.event());
    await f.family.matrix.receive(f.event());
    const sent = f.gateway.calls.filter(({ op }) => op.startsWith("send_"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].op, "send_message");
    assert.match(sent[0].args.text, /file storage unavailable/);
    assert.doesNotMatch(sent[0].args.text, /export is ready/);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM outbox").get()!.n, 1);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM actor_messages").get()!.n, 0);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "failed");
  } finally { await f.close(); }
});

test("delivery added as an empty drain completes is not stranded until the retry sweep", async () => {
  const f = fixture();
  try {
    const first = f.family.matrix.flush("a");
    f.store.addOutbox("a", f.event().room_id, { text: "Just arrived" }, "stable");
    await Promise.all([first, f.family.matrix.flush("a")]);
    assert.deepEqual(f.gateway.calls.filter(({ op }) => op === "send_message").map(({ args }) => args.txn_id), ["stable"]);
    assert.equal(f.store.outbox("a").length, 0);
  } finally { await f.close(); }
});
