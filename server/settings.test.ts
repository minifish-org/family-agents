import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import { FamilyAgents } from "./family.js";
import { createApp } from "./app.js";
import type { AgentRuntime } from "./runtime.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function runtime(name: string) {
  const calls = { runs: [] as string[], starts: [] as string[], deactivations: 0 };
  const adapter: AgentRuntime = {
    initialize: async () => {}, validate: async () => {}, models: async () => [],
    selection: async () => ({ thinking_level: "medium", thinking_levels: ["medium"] }),
    initializeAgent: async (a) => { calls.starts.push(a.id); },
    memory: async () => ({ consolidated_sessions: 0, summary: [] }),
    triggerMemory: async () => {}, call: async () => {},
    run: async (_a, _s, text) => { calls.runs.push(text); return { text: `${name}: ${text}` }; },
    stopAgent: async () => {}, deactivate: async () => { calls.deactivations++; },
    close: async () => {}, sanitizeError: (e) => e instanceof Error ? e.message : String(e),
  };
  return { adapter, calls };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "family-runtimes-")), store = new Store(dir);
  const owner = store.addPerson("@owner:example.org", "Owner");
  store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('a',?,'@bot:example.org','Bot','Running')").run(owner.id);
  store.saveSettings({ ...store.settings(), homeserver: "https://matrix.example.org", model: "original-model" });
  const codex = runtime("Codex");
  const gateway = Object.assign(new EventEmitter(), {
    ready: true, calls: [] as Array<{op: string; args: any}>,
    async start() {}, async close() {},
    async request(op: string, args: any) {
      this.calls.push({op, args});
      return { is_direct: true, encrypted: true, members: [owner.matrix_id, "@bot:example.org"] };
    },
  });
  const family = new FamilyAgents(store, gateway as any, codex.adapter as any);
  gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
  const event = (id: string) => ({ agent_id: "a", event_id: id, room_id: "!dm:example.org", sender: owner.matrix_id,
    body: id, is_direct: true, members: [owner.matrix_id, "@bot:example.org"] });
  const next = () => ({ ...store.settings(), model: "dynamic-model", thinking_level: "medium" });
  return { dir, store, codex, gateway, family, event, next,
    close: async () => { await family.close(); rmSync(dir, {recursive: true, force: true}); } };
}
test("model changes apply between turns without restarting Matrix or interrupting active work", async () => {
  const f = fixture(), entered = deferred(), finish = deferred();
  const models: string[] = [];
  f.codex.adapter.run = async (_agent, settings) => {
    models.push(settings.model);
    entered.resolve();
    await finish.promise;
    return { text: "Done" };
  };
  try {
    const first = f.family.matrix.receive(f.event("$one"));
    await entered.promise;
    await f.family.configure(f.next());
    finish.resolve();
    await first;
    await f.family.matrix.receive(f.event("$two"));
    assert.deepEqual(models, ["original-model", "dynamic-model"]);
    assert.equal(f.codex.calls.deactivations, 0);
    assert.equal(f.gateway.calls.filter((c) => ["start", "stop"].includes(c.op)).length, 0);
    f.codex.adapter.validate = async () => { throw new Error("Unavailable model."); };
    const saved = f.store.settings();
    await assert.rejects(f.family.configure({ ...saved, model: "another-model" }), /Unavailable model/);
    assert.deepEqual(f.store.settings(), saved);
  } finally { finish.resolve(); await f.close(); }
});

test("the API exposes only Codex settings and rejects removed endpoints", async () => {
  const f = fixture();
  try {
    const app = createApp(f.family);
    for (const path of ["/api/providers", "/api/providers/config", "/api/oauth/old", "/api/runtime-defaults"]) {
      assert.equal((await app.request(path)).status, 404);
    }
    assert.equal((await (await app.request("/api/health")).json()).runtime, "codex");
    const settings = await (await app.request("/api/settings")).json();
    assert.deepEqual(Object.keys(settings).sort(), ["homeserver", "model", "thinking_level", "version"]);
    for (const field of [{ runtime: "pi" }, { provider: "old" }]) {
      const response = await app.request("/api/settings", { method: "PUT", body: JSON.stringify({ ...settings, ...field }) });
      assert.equal(response.status, 400);
    }
    assert.deepEqual({ ...f.store.settings() }, settings);
    const response = await app.request("/api/settings", { method: "PUT", body: JSON.stringify(f.next()) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).model, "dynamic-model");
  } finally { await f.close(); }
});

test("a bounded homeserver change cancels an uncertain execution without replaying it", async () => {
  const f = fixture(), entered = deferred(), active = deferred<{text: string}>();
  f.codex.adapter.run = async (_a, _s, text) => { f.codex.calls.runs.push(text); entered.resolve(); return active.promise; };
  f.codex.adapter.deactivate = async () => { f.codex.calls.deactivations++; active.reject(new Error("Turn cancelled.")); };
  try {
    const first = f.family.matrix.receive(f.event("$uncertain")); await entered.promise;
    await f.family.configure({ ...f.next(), homeserver: "https://new.example.org" }, 5); await first;
    assert.equal(f.codex.calls.deactivations, 1);
    assert.equal(f.store.pending("a").length, 0);
    f.codex.adapter.run = async (_a, _s, text) => { f.codex.calls.runs.push(text); return {text}; };
    await f.family.matrix.receive(f.event("$new"));
    assert.deepEqual(f.codex.calls.runs, ["$uncertain", "$new"]);
  } finally { active.reject(new Error("closed")); await f.close(); }
});

test("settings API rejects stale writes before touching a runtime", async () => {
  const f = fixture();
  let validations = 0; f.codex.adapter.validate = async () => { validations++; };
  try {
    const app = createApp(f.family);
    const response = await app.request("/api/settings", {method: "PUT", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({...f.next(), version: 999})});
    assert.equal(response.status, 409); assert.equal(validations, 0);
    assert.equal(f.store.settings().model, "original-model");
  } finally { await f.close(); }
});

test("homeserver changes isolate old inbox and outbox before queues resume", async () => {
  const f = fixture();
  try {
    f.store.enqueue("a", "$old-server", "!old:example.org", f.event("$old-server"));
    f.store.addOutbox("a", "!old:example.org", {text: "Old server reply"});
    await f.family.configure({...f.next(), homeserver: "https://new.example.org"});
    await f.family.store.host.drain();
    assert.equal(f.store.pending("a").length, 0);
    assert.equal(f.store.outbox("a").length, 0);
    assert.equal(f.codex.calls.runs.length, 0);
    assert.equal(f.gateway.calls.filter((c) => c.op === "send_message").length, 0);
    const starts = f.gateway.calls.filter((c) => c.op === "start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].args.homeserver, "https://new.example.org");
  } finally { await f.close(); }
});

test("authentication recovery starts missing Matrix clients and preserves existing devices", async () => {
  const f = fixture();
  try {
    f.store.saveSettings(f.next());
    f.store.runtimeStatus("a", "Error", "Sign in with ChatGPT again.");
    f.store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('b',?,'@second:example.org','Second','Error')")
      .run(f.store.people()[0].id);
    await f.family.refreshRuntimeAgents();
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.store.agent("b").status, "Running");
    const starts = f.gateway.calls.filter((call) => call.op === "start");
    assert.deepEqual(starts.map((call) => call.args.agent_id), ["b"]);
    assert.equal(f.gateway.calls.filter((call) => call.op === "stop").length, 0);
    f.codex.adapter.initializeAgent = async () => { throw new Error("Sign in with ChatGPT again."); };
    await f.family.refreshRuntimeAgents();
    assert.equal(f.store.agent("a").status, "Error");
    assert.match(f.store.agent("a").error ?? "", /Sign in/);
    assert.equal(f.gateway.calls.filter((call) => call.op === "stop").length, 0);
  } finally { await f.close(); }
});

test("a stuck effect cannot hold the settings lock indefinitely or cross the homeserver change", async (t) => {
  const f = fixture(), active = deferred<{ text: string }>(), entered = deferred();
  const previous = f.store.settings();
  f.codex.adapter.run = async () => { entered.resolve(); return active.promise; };
  const turn = f.family.matrix.receive(f.event("$busy"));
  try {
    await entered.promise;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const changing = f.family.writeSettings(() => f.family.configure({ ...f.next(), homeserver: "https://new.example.org" }, 30));
    const failed = assert.rejects(changing, /did not stop in time/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(30);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.codex.calls.deactivations, 1);
    t.mock.timers.tick(30);
    await failed;
    assert.deepEqual(f.store.settings(), previous);
    assert.equal(f.family.paused, false);
    assert.equal(f.gateway.calls.some(({ op }) => op === "stop"), false);
    await f.family.writeSettings(() => f.family.configure(f.next()));
    assert.equal(f.store.settings().model, "dynamic-model");
  } finally {
    t.mock.timers.reset();
    active.resolve({ text: "Finished" });
    await turn;
    await f.close();
  }
});
