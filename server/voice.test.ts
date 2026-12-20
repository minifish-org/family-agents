import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "./store.js";
import { FamilyAgents } from "./family.js";
import type { RuntimeAgent, RuntimeCall } from "./runtime.js";

const ring = {
  event: "call", agent_id: "agent", sender: "@owner:test", room_id: "!dm:test", event_id: "$ring",
  call_id: "call-1", offer: "sensitive-offer", members: ["@agent:test", "@owner:test"], is_direct: true,
};
const ended = {
  event: "call_ended", agent_id: "agent", room_id: "!dm:test", event_id: "$ring", call_id: "call-1", failed: false,
};

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "family-voice-"));
  const store = new Store(dir);
  store.saveSettings({ ...store.settings(), homeserver: "https://matrix.test", model: "model" });
  const owner = store.addPerson("@owner:test", "Owner");
  store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,instructions,status) VALUES('agent',?,'@agent:test','Voice Agent','Be brief','Running')").run(owner.id);
  const requests: { op: string; args: any }[] = [];
  const gateway = Object.assign(new EventEmitter(), {
    ready: true, safe: true, async close() {},
    async request(op: string, args: any) {
      requests.push({ op, args });
      return { encrypted: this.safe, is_direct: true, members: ring.members };
    },
  });
  const calls: RuntimeCall[] = [];
  const runtime = {
    async call(agent: RuntimeAgent, _: unknown, call: RuntimeCall) {
      assert.deepEqual(agent, { id: "agent", instructions: "Be brief" });
      calls.push(call);
      await call.answer("sensitive-answer");
      await new Promise<void>((resolve) => {
        if (call.signal.aborted) resolve();
        else call.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    async close() {}, async stopAgent() {}, nativeLoginAvailable: () => true,
    sanitizeError: (e: unknown) => String(e),
  };
  const family = new FamilyAgents(store, gateway as any, runtime as any);
  const emit = (event: object) => gateway.emit("event", { timestamp: store.now(), ...event });
  emit({ event: "status", agent_id: "agent", status: "running" });
  t.after(async () => {
    await family.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = (op: string) => requests.filter((r) => r.op === op);
  const answer = async () => {
    emit(ring);
    for (let n = 0; n < 200 && !ops("call_answer").length; n++) await delay(1);
    assert.equal(ops("call_answer").length, 1);
  };
  return { calls, ops, family, store, gateway, emit, answer, runtime };
}

test("one voice call per ring, no stored SDP, no typing, no replay or cross-call hangup", async (t) => {
  const { calls, ops, store, emit, answer } = fixture(t);
  await answer();
  assert.equal(calls[0].offer, ring.offer);
  assert.equal(calls[0].name, "Voice Agent");
  assert.equal(ops("validate_room").length, 2);
  assert.deepEqual(ops("call_answer")[0].args, {
    agent_id: "agent", room_id: "!dm:test", call_id: "call-1", sdp: "sensitive-answer",
  });
  emit(ring);
  emit({ ...ended, call_id: "stale" });
  emit({ ...ended, room_id: "!other:test" });
  emit({ ...ended, event_id: "$old" });
  assert.ok(!calls[0].signal.aborted);
  emit(ended);
  await store.host.drain();
  assert.ok(calls[0].signal.aborted);
  emit({ ...ring, call_id: "later" });
  await store.host.drain();
  assert.equal(calls.length, 1);
  assert.equal(ops("set_typing").length, 0);
  assert.equal(ops("send_message").length, 0);
  const [receipt] = store.db.prepare("SELECT state,payload FROM inbox").all();
  assert.equal(receipt.state, "done");
  assert.deepEqual(JSON.parse(String(receipt.payload)), { call: true });
  assert.equal(store.host.ready("agent", "agent").length, 0);
});

test("routing checks fail closed at admission and again before applying an answer", async (t) => {
  const { calls, store, ops, gateway, runtime, emit } = fixture(t);
  for (const bad of [
    { sender: "@other:test" }, { is_direct: false }, { members: [...ring.members, "@invited:test"] },
    { thread_root_id: "$thread" }, { timestamp: store.now() - 95000 }, { offer: "x".repeat(65537) },
  ]) emit({ ...ring, ...bad });
  await store.host.drain();
  assert.equal(calls.length, 0);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM inbox").get()!.n, 0);
  runtime.call = async (_agent, _defaults, call) => {
    gateway.safe = false;
    calls.push(call);
    await call.answer("stale");
  };
  emit(ring);
  await store.host.drain();
  assert.equal(calls.length, 1);
  assert.equal(ops("call_answer").length, 0);
  assert.equal(ops("send_message").length, 0);
});

test("only a current lifecycle change ends a call", async (t) => {
  const { calls, store, ops, family, answer } = fixture(t);
  await answer();
  const version = store.agent("agent").version;
  await assert.rejects(family.lifecycle("agent", "stop", version - 1), /changed/);
  assert.ok(!calls[0].signal.aborted);
  await family.lifecycle("agent", "stop", version);
  assert.ok(calls[0].signal.aborted);
  assert.equal(ops("call_end").length, 1);
  assert.equal(ops("stop").length, 1);
  assert.equal(ops("send_message").length, 0);
});

test("an immediate stop during admission cancels the ring before any negotiation", async (t) => {
  const { calls, store, ops, family, emit } = fixture(t);
  emit(ring);
  await family.lifecycle("agent", "stop", store.agent("agent").version);
  await store.host.drain();
  assert.equal(calls.length, 0);
  assert.equal(ops("call_end").length, 1);
  assert.equal(ops("call_answer").length, 0);
  assert.equal(ops("send_message").length, 0);
});

test("an occupied Agent declines immediately and never replays the ring", async (t) => {
  const { calls, store, ops, family, emit } = fixture(t);
  const busy = family.send("agent", { type: "inbox" });
  emit(ring);
  await busy;
  await store.host.drain();
  assert.equal(calls.length, 0);
  assert.equal(ops("call_end")[0].args.decline, true);
  assert.match(ops("send_message")[0].args.text, /busy/);
  assert.equal(store.host.ready("agent", "agent").length, 0);
});

test("an unavailable account declines with one safe notice to the verified caller", async (t) => {
  const { store, ops, runtime, emit } = fixture(t);
  runtime.nativeLoginAvailable = () => false;
  runtime.call = async () => { throw new Error("private auth details"); };
  emit(ring);
  await store.host.drain();
  assert.equal(ops("call_end")[0].args.decline, true);
  assert.equal(ops("call_answer").length, 0);
  const [message] = ops("send_message");
  assert.equal(message.args.room_id, ring.room_id);
  assert.match(message.args.text, /Native Login/);
  assert.doesNotMatch(JSON.stringify(message), /private|sensitive/);
  emit({ ...ring, call_id: "replay" });
  await store.host.drain();
  assert.equal(ops("send_message").length, 1);
});

test("a crash releases the voice execution lease without retry or a failure ping", async (t) => {
  const { calls, store, ops, gateway, answer } = fixture(t);
  await answer();
  gateway.emit("crash");
  assert.ok(calls[0].signal.aborted);
  await store.host.drain();
  assert.equal(calls.length, 1);
  assert.equal(ops("send_message").length, 0);
});
