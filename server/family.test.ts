import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";
import { FamilyAgents } from "./family.js";
import { createApp } from "./app.js";

class FakeGateway extends EventEmitter {
  ready = true;
  calls: Array<{ op: string; args: any }> = [];
  safe = true;
  failSend = false;
  async request(op: string, args: any) {
    this.calls.push({ op, args });
    if (op === "validate_room" && !this.safe) throw new Error("Unsafe room.");
    if (this.failSend && (op === "send_message" || op === "send_media"))
      throw new Error("Temporary Matrix send failure.");
    return {
      is_direct: true,
      encrypted: true,
      members: ["@owner:example.org", "@bot:example.org"],
    };
  }
  async start() {}
  async close() {}
}
test("owner-only DM routing, persistent duplicates, images and outbound transaction IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "family-"));
  const s = new Store(dir),
    g = new FakeGateway();
  let runs = 0;
  const codex = {
    initializeAgent: async () => {},
    sanitizeError: (e: unknown) => String(e),
    run: async (_a: any, _s: any, text: string, images: any[]) => {
      runs++;
      assert.equal(text, "Hello");
      assert.equal(images.length, 1);
      return { text: "Reply" };
    },
    stopAgent: async () => {},
    close: async () => {},
  };
  const m = new FamilyAgents(s, g as any, codex as any);
  try {
    s.saveSettings({ ...s.settings(), homeserver: "https://matrix.example.org", model: "fixture-model" });
    const p = s.addPerson("@owner:example.org", "Owner");
    s.db
      .prepare(
        "INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('a',?,'@bot:example.org','Bot','Running')",
      )
      .run(p.id);
    g.emit("event", { event: "status", agent_id: "a", status: "running" });
    const event = {
      event: "message" as const,
      agent_id: "a",
      event_id: "$1",
      room_id: "!dm:example.org",
      sender: p.matrix_id,
      body: "Hello",
      is_direct: true,
      members: [p.matrix_id, "@bot:example.org"],
      media: { data: "aGVsbG8=", mime_type: "image/png" },
    };
    await m.matrix.receive({ ...event, sender: "@stranger:example.org" });
    await m.matrix.receive({
      ...event,
      members: [...event.members, "@third:example.org"],
    });
    await m.matrix.receive({ ...event, is_direct: false });
    assert.equal(runs, 0);
    await m.matrix.receive(event);
    await m.matrix.receive(event);
    assert.equal(runs, 1);
    const sends = g.calls.filter((c) => c.op === "send_message");
    assert.equal(sends.length, 1);
    assert.ok(sends[0].args.txn_id);
    assert.equal(sends[0].args.room_id, event.room_id);
    assert.equal(s.outbox("a").length, 0);
    g.safe = false;
    await m.matrix.receive({ ...event, event_id: "$2" });
    assert.equal(runs, 1);
    assert.equal(s.agent("a").status, "Error");
    const app = createApp(m);
    assert.equal((await app.request("/api/people")).status, 200);
    const cross = await app.request("/api/people", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://evil.invalid",
      },
      body: JSON.stringify({ matrix_id: "@bad:example.org" }),
    });
    assert.equal(cross.status, 403);
  } finally {
    await m.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(connected = true) {
  const dir = mkdtempSync(join(tmpdir(), "family-lifecycle-")),
    store = new Store(dir),
    gateway = new FakeGateway();
  const owner = store.addPerson("@owner:example.org", "Owner");
  store.db
    .prepare(
      "INSERT INTO agents(id,person_id,matrix_id,display_name,status) VALUES('a',?,'@bot:example.org','Bot','Running')",
    )
    .run(owner.id);
  store.setPassword("a", "matrix-password");
  store.saveSettings({
    ...store.settings(),
    homeserver: "https://matrix.example.org",
    model: "fixture-model",
  });
  const calls = { runs: 0, stops: 0, initializations: 0 };
  const codex = {
    sanitizeError: (error: unknown) => String(error),
    selection: async () => ({ thinking_level: "low" }),
    validate: async () => {},
    initializeAgent: async () => {
      calls.initializations++;
    },
    run: async (..._args: unknown[]) => {
      calls.runs++;
      return { text: "Reply" };
    },
    stopAgent: async () => {
      calls.stops++;
    },
    close: async () => {},
  };
  const family = new FamilyAgents(store, gateway as any, codex as any);
  if (connected) gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
  const event = {
    event: "message" as const,
    agent_id: "a",
    event_id: "$one",
    room_id: "!dm:example.org",
    sender: owner.matrix_id,
    body: "Hello",
    is_direct: true,
    members: [owner.matrix_id, "@bot:example.org"],
  };
  return {
    dir,
    store,
    gateway,
    codex,
    calls,
    family,
    event,
    close: async () => {
      await family.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("only an explicit memory read returns the selected Agent's summary and count", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const app = createApp(f.family);
  const view = { consolidated_sessions: 4, summary: [{ title: "User preferences", text: "Metric units" }] };
  const reads: string[] = [];
  f.family.codex.memory = async (id) => { reads.push(id); return view; };
  const path = "/api/agents/a/memory";
  const before = f.store.agent("a");
  for (const route of ["/api/health", "/api/people", "/api/agents", "/api/agents/a"]) {
    const response = await app.request(route);
    assert.doesNotMatch(await response.text(), /Metric units|consolidated_sessions/);
  }
  for (const method of ["POST", "PUT", "DELETE"])
    assert.equal((await app.request(path, { method })).status, 404);
  assert.equal((await app.request(path, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await app.request("/api/agents/unknown/memory")).status, 404);
  assert.deepEqual(reads, []);
  const response = await app.request(path + "?threadId=other&agentId=b");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(await response.json(), view);
  assert.deepEqual(reads, ["a"]);
  assert.deepEqual(f.store.agent("a"), before);
  assert.equal(f.calls.runs + f.calls.initializations, 0);
  assert.equal(f.gateway.calls.length, 0);

  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<typeof view>();
  f.family.codex.memory = () => { started.resolve(); return ready.promise; };
  const pending = app.request(path);
  await started.promise;
  f.store.db.prepare("UPDATE agents SET desired=0,version=version+1 WHERE id='a'").run();
  ready.resolve(view);
  const stale = await pending;
  assert.equal(stale.status, 409);
  assert.doesNotMatch(await stale.text(), /Metric units/);
  assert.equal((await app.request(path)).status, 503);
});

test("runtime readiness alone cannot mark a Matrix account connected", async () => {
  const f = fixture(false);
  try {
    assert.equal(f.family.matrix.connected("a"), false);
    assert.equal(f.store.agent("a").status, "Stopped");
    await f.family.matrix.receive(f.event);
    assert.equal(f.calls.runs, 0);
    assert.equal(f.store.pending("a").length, 1);
    await f.family.restore();
    await f.store.host.drain();
    assert.equal(f.family.matrix.connected("a"), true);
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.calls.runs, 1);
  } finally { await f.close(); }
});

test("Agent creation snapshots panel input and commits credentials before activation", async () => {
  const f = fixture();
  const body = { person_id: f.store.people()[0].id, matrix_id: "@new:example.org", display_name: "New",
    instructions: "Original", password: "fixture-secret" };
  try {
    f.store.db.exec("CREATE TRIGGER fail_credentials BEFORE INSERT ON credentials BEGIN SELECT RAISE(ABORT, 'storage failed'); END");
    await assert.rejects(f.family.create(body), /storage failed/);
    assert.equal(f.store.agents().length, 1);
    assert.equal(f.gateway.calls.length, 0);
    f.store.db.exec("DROP TRIGGER fail_credentials");
    const pending = f.family.create(body);
    body.instructions = "Changed";
    body.password = "Different";
    const agent = await pending;
    assert.equal(agent.instructions, "Original");
    assert.equal(f.store.password(agent.id), "fixture-secret");
    assert.equal(agent.status, "Running");
    assert.equal(f.gateway.calls.find(({ op }) => op === "start")?.args.password, "fixture-secret");
    assert.doesNotMatch(JSON.stringify(agent), /fixture-secret|password/);
  } finally { await f.close(); }
});

test("rejected attachments are acknowledged and a fresh message can continue after a model error", async () => {
  const f = fixture();
  try {
    await f.family.matrix.receive({
      ...f.event,
      event_id: "$unsupported",
      media: { data: "aGVsbG8=", mime_type: "image/svg+xml" },
    });
    assert.equal(f.calls.runs, 0);
    assert.equal(
      f.store.db
        .prepare("SELECT state FROM inbox WHERE event_id='$unsupported'")
        .get()!.state,
      "rejected",
    );
    assert.ok(
      f.gateway.calls.some(
        (call) =>
          call.op === "ack_event" && call.args.event_id === "$unsupported",
      ),
    );
    f.codex.run = async () => {
      f.calls.runs++;
      throw new Error("Model temporarily unavailable.");
    };
    await f.family.matrix.receive({ ...f.event, event_id: "$failed" });
    assert.equal(f.store.agent("a").status, "Error");
    f.codex.run = async () => {
      f.calls.runs++;
      return { text: "Recovered" };
    };
    await f.family.matrix.receive({ ...f.event, event_id: "$fresh" });
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.calls.runs, 2);
    await f.family.matrix.receive({ ...f.event, event_id: "$failed" });
    assert.equal(
      f.calls.runs,
      2,
      "the failed earlier turn must never be rerun",
    );
  } finally {
    await f.close();
  }
});

test("file messages and old Gateway spools produce one notice without storing bytes or executing the caption", async () => {
  const f = fixture();
  try {
    const cases = [
      { event_id: "$file", rejected: "m.file" },
      { event_id: "$old-rejection", rejected: "Unsupported document. Send a PDF." },
      { event_id: "$old-file", document: { data: "c2VjcmV0", mime_type: "text/plain", filename: "private.txt" } },
      { event_id: "$mixed", document: false, media: { data: "c2VjcmV0", mime_type: "image/png" } },
    ];
    for (const item of cases) {
      const event = { ...f.event, ...item, body: "cancel", thread_root_id: "$thread" };
      await f.family.matrix.receive({ ...event, sender: "@stranger:example.org" });
      assert.equal(f.store.db.prepare("SELECT 1 FROM inbox WHERE event_id=?").get(item.event_id), undefined);
      await f.family.matrix.receive(event);
      await f.family.matrix.receive(event);
      const row = f.store.db.prepare("SELECT state,payload FROM inbox WHERE event_id=?").get(item.event_id)!;
      assert.equal(row.state, "rejected");
      const payload = JSON.parse(String(row.payload));
      assert.deepEqual(payload, { body: "", rejected: "File attachments are not supported. Paste the text or send a screenshot as an image." });
      assert.equal(f.gateway.calls.filter(({ op, args }) => op === "ack_event" && args.event_id === item.event_id).length, 2);
    }
    assert.equal(f.calls.runs, 0);
    assert.equal(f.calls.stops, 0);
    assert.equal(f.gateway.calls.some(({ op }) => op === "set_typing"), false);
    const notices = f.gateway.calls.filter(({ op }) => op === "send_message");
    assert.deepEqual(notices.map(({ args }) => [args.thread_root_id, args.reply_to_event_id]),
      cases.map(({ event_id }) => ["$thread", event_id]));
    for (const { args } of notices) {
      assert.match(args.text, /Paste the text or send a screenshot/);
      assert.doesNotMatch(args.text, /c2VjcmV0|private.txt|cancel|PDF/);
    }
  } finally { await f.close(); }
});

test("an old queued document is rejected atomically before the next owner turn", async () => {
  const f = fixture();
  try {
    const file = { ...f.event, body: "cancel", thread_root_id: "$thread",
      document: { data: "c2VjcmV0", mime_type: "text/plain", filename: "private.txt" } };
    f.store.enqueue("a", file.event_id, file.room_id, file);
    f.store.enqueue("a", "$two", file.room_id, { body: "Next" });
    f.store.db.exec("CREATE TRIGGER fail_notice BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'storage failed'); END");
    await assert.rejects(f.family.send("a", { type: "inbox" }), /storage failed/);
    assert.deepEqual(f.store.pending("a").map((item) => item.event_id), ["$one", "$two"]);
    f.store.db.exec("DROP TRIGGER fail_notice");
    await f.family.send("a", { type: "inbox" });
    await f.family.matrix.receive(file);
    assert.equal(f.calls.runs, 1);
    assert.equal(f.store.pending("a").length, 0);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "rejected");
    const replies = f.gateway.calls.filter(({ op }) => op === "send_message").map(({ args }) => args);
    assert.equal(replies.length, 2);
    assert.equal(replies[0].thread_root_id, "$thread");
    assert.equal(replies[0].reply_to_event_id, "$one");
    assert.match(replies[0].text, /Paste the text or send a screenshot/);
    assert.equal(replies[1].text, "Reply");
  } finally { await f.close(); }
});

test("Matrix reconnection restores processing after a transient transport failure", async () => {
  const f = fixture();
  f.codex.sanitizeError = (error: unknown) => String(error).replaceAll("fixture-private-key", "[redacted]");
  try {
    f.gateway.emit("event", {
      event: "status", agent_id: "a", status: "reconnecting",
      error: "Temporary Matrix connection failure: fixture-private-key",
    });
    assert.equal(f.store.agent("a").status, "Stopped");
    assert.ok(f.store.agent("a").error);
    assert.ok(!f.store.agent("a").error?.includes("fixture-private-key"));
    await f.family.matrix.receive(f.event);
    assert.equal(f.calls.runs, 0);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "queued");
    f.gateway.emit("event", { event: "status", agent_id: "a", status: "reconnecting", error: "Matrix is still reconnecting." });
    assert.equal(f.store.agent("a").error, "Matrix is still reconnecting.");

    f.gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.store.agent("a").error, null);
    await f.family.store.host.drain();
    assert.equal(f.calls.runs, 1);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "done");
    assert.equal(f.gateway.calls.filter((call) => call.op === "start").length, 0);
  } finally { await f.close(); }
});

test("a disconnect during owner validation keeps unclaimed input in order", async () => {
  for (const failRead of [false, true]) {
    const f = fixture();
    const validated = f.gateway.request.bind(f.gateway);
    let validations = 0;
    const inputs: string[] = [];
    f.gateway.request = async (op, args) => {
      const response = await validated(op, args);
      if (op === "validate_room" && ++validations === 1) {
        f.gateway.emit("event", { event: "status", agent_id: "a", status: "reconnecting", error: "Sync interrupted." });
        if (failRead) throw new Error("Membership read failed");
      }
      return response;
    };
    f.codex.run = async (...args) => {
      inputs.push(String(args[2]));
      return { text: "Reply" };
    };
    try {
      await f.family.matrix.receive(f.event);
      await f.family.matrix.receive({ ...f.event, event_id: "$two", body: "Next" });
      assert.equal(f.store.agent("a").error, "Sync interrupted.");
      assert.deepEqual(f.store.pending("a").map((item) => item.event_id), ["$one", "$two"]);
      assert.deepEqual(inputs, []);
      assert.equal(f.store.outbox("a").length, 0);
      f.gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
      await f.store.host.drain();
      assert.deepEqual(inputs, ["Hello", "Next"]);
      assert.equal(f.store.pending("a").length, 0);
      assert.equal(f.store.agent("a").error, null);
    } finally { await f.close(); }
  }
});

for (const [status, expected] of [["reconnecting", "Stopped"], ["error", "Error"]]) {
  test(`a model finishing during Matrix ${status} preserves transport health and queues its reply`, { timeout: 5000 }, async () => {
    const f = fixture(), entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const app = createApp(f.family);
    const health = async () => (await (await app.request("/api/health")).json()).agents[0];
    f.codex.run = async () => {
      f.calls.runs++;
      entered.resolve();
      await finish.promise;
      return { text: "Saved reply" };
    };
    const active = f.family.matrix.receive(f.event);
    try {
      await entered.promise;
      f.gateway.emit("event", { event: "status", agent_id: "a", status, error: "Sync interrupted." });
      finish.resolve();
      await active;
      assert.equal(f.family.matrix.connected("a"), false);
      assert.deepEqual(await health(), { id: "a", status: expected, error: "Sync interrupted." });
      const [pending] = f.store.outbox("a");
      assert.ok(pending);
      assert.equal(f.gateway.calls.filter(({ op }) => op === "send_message").length, 0);
      if (status === "reconnecting") {
        f.gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
      } else await f.family.lifecycle("a", "restart", 1);
      await f.store.host.drain();
      assert.deepEqual(await health(), { id: "a", status: "Running", error: null });
      assert.deepEqual(f.gateway.calls.filter(({ op }) => op === "send_message").map(({ args }) => args.txn_id), [pending.id]);
      assert.equal(f.calls.runs, 1);
    } finally { finish.resolve(); await active; await f.close(); }
  });
}

test("a late start acknowledgement or running event cannot revive terminal sync failure", async () => {
  const f = fixture(), request = f.gateway.request.bind(f.gateway);
  try {
    f.gateway.request = async (op, args) => {
      if (op === "start") {
        f.gateway.emit("event", { event: "status", agent_id: "a", status: "error", error: "Sync storage failed." });
        f.gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
      }
      return request(op, args);
    };
    await f.family.lifecycle("a", "restart", 1);
    assert.equal(f.family.matrix.connected("a"), false);
    assert.equal(f.store.agent("a").error, "Sync storage failed.");
    await f.family.matrix.receive(f.event);
    assert.equal(f.calls.runs, 0);
    f.gateway.request = request;
    await f.family.lifecycle("a", "start", 2);
    await f.store.host.drain();
    assert.equal(f.calls.runs, 1);
    assert.equal(f.store.agent("a").error, null);
  } finally { await f.close(); }
});

test("transport, runtime and delivery failures recover independently, even with identical diagnostics", async () => {
  const f = fixture();
  try {
    f.gateway.failSend = true;
    f.store.addOutbox("a", f.event.room_id, { text: "Retry this" });
    assert.equal(await f.family.matrix.flush("a"), false);
    const delivery = f.store.agent("a").error!;
    assert.match(delivery, /^Reply delivery pending:/);
    f.store.runtimeStatus("a", "Error", delivery);
    f.gateway.emit("event", { event: "status", agent_id: "a", status: "reconnecting", error: "Offline." });
    assert.equal(f.store.agents()[0].error, "Offline.");
    f.gateway.failSend = false;
    f.gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
    await f.store.host.drain();
    assert.equal(f.store.outbox("a").length, 0);
    assert.equal(f.store.agent("a").error, delivery);
    assert.equal(f.store.agent("a").status, "Error");
    await f.family.refreshRuntimeAgents();
    assert.equal(f.store.agent("a").error, null);
    assert.equal(f.store.agent("a").status, "Running");
  } finally { await f.close(); }
});

test("Matrix status failures retain useful details while redacting provider secrets", async () => {
  const f = fixture();
  f.codex.sanitizeError = (error: unknown) => String(error).replaceAll("fixture-private-key", "[redacted]");
  try {
    f.gateway.emit("event", {
      event: "status", agent_id: "a", status: "error",
      error: "Matrix synchronization failed: fixture-private-key",
    });
    assert.equal(f.store.agent("a").status, "Error");
    assert.equal(f.store.agent("a").error, "Matrix synchronization failed: [redacted]");
  } finally { await f.close(); }
});

test("Matrix reconnection preserves unrelated Agent errors before and during a disconnect", async () => {
  for (const [status, error] of [
    ["Error", "Saved model session cannot be resumed."],
    ["Error", "Reply delivery pending: Temporary Matrix send failure."],
    ["Running", "A previous reply was interrupted. Send a new message to continue."],
  ]) {
    const f = fixture();
    try {
      for (const duringReconnect of [false, true]) {
        if (duringReconnect) {
          f.store.runtimeStatus("a", "Running");
          f.gateway.emit("event", { event: "status", agent_id: "a", status: "reconnecting", error: "Temporary Matrix connection failure." });
        }
        f.store.runtimeStatus("a", status, error);
        f.gateway.emit("event", { event: "status", agent_id: "a", status: "reconnecting", error: "Temporary Matrix connection failure." });
        f.gateway.emit("event", { event: "status", agent_id: "a", status: "Running" });
        assert.equal(f.store.agent("a").status, status);
        assert.equal(f.store.agent("a").error, error);
      }
      assert.equal(f.calls.runs, 0);
    } finally { await f.close(); }
  }
});

test("Matrix running notifications preserve Agent errors until verified runtime recovery", async () => {
  const f = fixture();
  try {
    const run = f.codex.run;
    f.codex.run = async () => { throw new Error("Saved model session cannot be resumed."); };
    await f.family.matrix.receive(f.event);
    for (const status of ["running", "Running"]) {
      f.gateway.emit("event", { event: "status", agent_id: "a", status });
      assert.equal(f.store.agent("a").status, "Error");
      assert.match(f.store.agent("a").error ?? "", /Saved model session/);
    }
    const health = await (await createApp(f.family).request("/api/health")).json();
    assert.equal(health.agents[0].status, "Error");
    assert.match(health.agents[0].error, /Saved model session/);
    f.codex.run = run;
    await f.family.matrix.receive({ ...f.event, event_id: "$fresh" });
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.store.agent("a").error, null);
    assert.equal(f.store.db.prepare("SELECT state FROM inbox WHERE event_id='$one'").get()!.state, "failed");

    const initializeAgent = f.codex.initializeAgent;
    f.codex.initializeAgent = async () => { throw new Error("Reconnect the model account."); };
    await f.family.refreshRuntimeAgents();
    f.gateway.emit("event", { event: "status", agent_id: "a", status: "Running" });
    assert.equal(f.store.agent("a").status, "Error");
    assert.match(f.store.agent("a").error ?? "", /Reconnect the model account/);
    f.codex.initializeAgent = initializeAgent;
    await f.family.refreshRuntimeAgents();
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.store.agent("a").error, null);
    assert.equal(f.gateway.calls.filter((call) => call.op === "start").length, 0);
    assert.equal(f.calls.runs, 1, "recovery never replays the failed earlier message");
  } finally { await f.close(); }
});

test("stale lifecycle and configuration edits never interrupt the active Agent", async () => {
  const f = fixture();
  let entered!: () => void, release!: () => void;
  const began = new Promise<void>((resolve) => (entered = resolve)),
    gate = new Promise<void>((resolve) => (release = resolve));
  f.codex.run = async () => {
    f.calls.runs++;
    entered();
    await gate;
    return { text: "Completed before stale edit" };
  };
  try {
    const receive = f.family.matrix.receive(f.event);
    await began;
    const staleStop = f.family.lifecycle("a", "stop", 999);
    assert.equal(f.calls.stops, 0);
    release();
    await receive;
    await assert.rejects(staleStop, { status: 409 });
    await assert.rejects(f.family.delete("a", 999), { status: 409 });
    await assert.rejects(
      f.family.edit("a", {
        version: 999,
        matrix_id: "@bot:example.org",
        display_name: "Changed",
        instructions: "Changed",
      }),
      { status: 409 },
    );
    assert.equal(f.calls.stops, 0);
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(
      f.gateway.calls.filter((call) => call.op === "stop").length,
      0,
    );
    assert.equal(
      f.gateway.calls.filter((call) => call.op === "send_message").length,
      1,
    );
  } finally {
    release();
    await f.close();
  }
});

test("changing a stopped Agent Matrix identity isolates old queued work and stores", async () => {
  const f = fixture();
  try {
    f.store.db
      .prepare("UPDATE agents SET desired=0,status='Stopped' WHERE id='a'")
      .run();
    f.store.enqueue("a", "$old", "!old:example.org", f.event);
    f.store.addOutbox("a", "!old:example.org", { text: "Old reply" });
    const oldStore = join(f.dir, "matrix", "a");
    mkdirSync(oldStore, { recursive: true });
    writeFileSync(join(oldStore, "old-device"), "old");
    const agent = await f.family.edit("a", {
      version: 1,
      matrix_id: "@replacement:example.org",
      password: "replacement-password",
      display_name: "Replacement",
      instructions: "New instructions",
    });
    assert.equal(agent.matrix_id, "@replacement:example.org");
    assert.equal(agent.status, "Stopped");
    assert.equal(f.store.password("a"), "replacement-password");
    assert.equal(f.store.pending("a").length, 0);
    assert.equal(f.store.outbox("a").length, 0);
    assert.equal(existsSync(oldStore), false);
    assert.equal(readdirSync(join(f.dir, "matrix-archives")).length, 1);
    assert.equal(
      f.gateway.calls.filter((call) => call.op === "send_message").length,
      0,
    );
    assert.equal(f.calls.runs, 0);
  } finally {
    await f.close();
  }
});

test("homeserver changes isolate work and crypto stores for running and stopped Agents", async () => {
  const f = fixture();
  try {
    const owner = f.store.people()[0];
    f.store.db
      .prepare(
        "INSERT INTO agents(id,person_id,matrix_id,display_name,status,desired) VALUES('b',?,'@second:example.org','Second','Stopped',0)",
      )
      .run(owner.id);
    for (const id of ["a", "b"]) {
      f.store.enqueue(id, "$old", "!old:example.org", f.event);
      f.store.addOutbox(id, "!old:example.org", { text: "Old server reply" });
      const path = join(f.dir, "matrix", id);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "device"), "old");
    }
    await f.family.configure({
      ...f.store.settings(),
      homeserver: "https://new.example.org",
    });
    for (const id of ["a", "b"]) {
      assert.equal(f.store.pending(id).length, 0);
      assert.equal(f.store.outbox(id).length, 0);
    }
    const starts = f.gateway.calls.filter((call) => call.op === "start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].args.homeserver, "https://new.example.org");
    assert.equal(existsSync(join(f.dir, "matrix", "b")), false);
    assert.equal(readdirSync(join(f.dir, "matrix-archives")).length, 2);
    assert.equal(f.calls.runs, 0);
    assert.equal(
      f.gateway.calls.filter((call) => call.op === "send_message").length,
      0,
    );
  } finally {
    await f.close();
  }
});

test("failed outbound delivery is visible and retry keeps the original transaction without rerunning Codex", async () => {
  const f = fixture();
  try {
    f.gateway.failSend = true;
    await f.family.matrix.receive(f.event);
    assert.equal(f.calls.runs, 1);
    assert.equal(f.store.agent("a").status, "Error");
    assert.match(f.store.agent("a").error ?? "", /^Reply delivery pending:/);
    const pending = f.store.outbox("a");
    assert.equal(pending.length, 1);
    f.gateway.failSend = false;
    await f.family.lifecycle("a", "start", f.store.agent("a").version);
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.store.outbox("a").length, 0);
    assert.equal(f.calls.runs, 1);
    const sends = f.gateway.calls.filter((call) => call.op === "send_message");
    assert.equal(sends.length, 2);
    assert.equal(sends[0].args.txn_id, pending[0].id);
    assert.equal(sends[1].args.txn_id, pending[0].id);
    await f.family.proactive("a", {
      room_id: f.event.room_id,
      txn_id: "operator-one",
      text: "Proactive reply",
    });
    await assert.rejects(
      f.family.proactive("a", {
        room_id: f.event.room_id,
        txn_id: "operator-one",
        text: "Different reply",
      }),
      { status: 409 },
    );
    const count = f.gateway.calls.filter(
      (call) => call.op === "send_message",
    ).length;
    await f.family.proactive("a", {
      room_id: f.event.room_id,
      txn_id: "operator-one",
      text: "Proactive reply",
    });
    assert.equal(
      f.gateway.calls.filter((call) => call.op === "send_message").length,
      count,
      "reusing an identical completed transaction must not send twice",
    );
  } finally {
    await f.close();
  }
});

test("restart preserves interrupted-run warning without replaying the old Agent prompt", async () => {
  const f = fixture();
  let restored: Store | undefined, family: FamilyAgents | undefined;
  try {
    f.store.enqueue("a", "$interrupted", "!dm:example.org", f.event);
    assert.ok(f.store.claim(f.store.pending("a")[0].mail));
    f.store.close();
    restored = new Store(f.dir);
    family = new FamilyAgents(restored, f.gateway as any, f.codex as any);
    await family.restore();
    assert.equal(restored.agent("a").status, "Running");
    assert.match(
      restored.agent("a").error ?? "",
      /previous reply was interrupted/i,
    );
    assert.equal(f.calls.runs, 0);
    await family.matrix.receive({ ...f.event, event_id: "$interrupted" });
    assert.equal(f.calls.runs, 0);
    await family.matrix.receive({ ...f.event, event_id: "$new" });
    assert.equal(f.calls.runs, 1);
    assert.equal(restored.agent("a").error, null);
  } finally {
    if (family) await family.close();
    else restored?.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a failed identity change rolls back credentials, tasks and mailbox state and reconnects the original account", async () => {
  const f = fixture();
  try {
    const scope = f.store.scope("a", f.event.room_id);
    const task = f.store.schedules.create(scope, { text: "Original", completion_criteria: "The original goal is met.", delay_seconds: 5 },
      { source_event_id: f.event.event_id, call_id: "original" });
    f.store.db.exec(`CREATE TRIGGER fail_reset BEFORE INSERT ON matrix_resets BEGIN SELECT RAISE(ABORT, 'reset failure'); END`);
    await assert.rejects(f.family.edit("a", {
      version: 1, matrix_id: "@new:example.org", password: "new-password", display_name: "New",
    }), /reset failure/);
    assert.equal(f.store.password("a"), "matrix-password");
    assert.deepEqual(f.store.scope("a", f.event.room_id), scope);
    assert.equal(f.store.agent("a").version, 1);
    assert.equal(f.store.agent("a").status, "Running");
    assert.equal(f.store.schedules.get(scope, task.id)?.state, "pending");
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM actor_messages WHERE actor='task'").get()!.n, 1);
    assert.equal(f.gateway.calls.find(({ op }) => op === "start")!.args.matrix_id, scope.agent_matrix_id);
  } finally { await f.close(); }
});

test("a reset committed just before termination archives the old Matrix device before reconnecting", async () => {
  const f = fixture();
  const device = join(f.dir, "matrix", "a");
  const spool = join(device, "pending-events.json");
  mkdirSync(device, { recursive: true });
  writeFileSync(spool, "retired");
  let restored: FamilyAgents | undefined;
  try {
    const scope = f.store.scope("a", f.event.room_id);
    const task = f.store.schedules.create(scope, { text: "Old", completion_criteria: "The previous goal is met.", delay_seconds: 1 },
      { source_event_id: f.event.event_id, call_id: "old" });
    f.store.enqueue("a", "$old", f.event.room_id, f.event);
    f.store.addOutbox("a", f.event.room_id, { text: "Old reply" });
    f.store.transaction(() => {
      f.family.isolate("a");
      f.store.saveSettings({ ...f.store.settings(), homeserver: "https://new.example.org" });
    });
    await f.family.close();
    const store = new Store(f.dir);
    const request = f.gateway.request.bind(f.gateway);
    let cleanAtStart = false;
    f.gateway.request = async (op, args) => {
      if (op === "start") cleanAtStart = !existsSync(spool) && args.homeserver === "https://new.example.org";
      return request(op, args);
    };
    restored = new FamilyAgents(store, f.gateway as any, f.codex as any);
    await restored.restore();
    assert.ok(cleanAtStart);
    assert.equal(store.db.prepare("SELECT count(*) n FROM matrix_resets").get()!.n, 0);
    assert.equal(store.db.prepare("SELECT count(*) n FROM actor_messages").get()!.n, 0);
    assert.equal(store.schedules.get(scope, task.id)?.state, "cancelled");
    assert.equal(readdirSync(join(f.dir, "matrix-archives")).length, 1);
    assert.equal(f.calls.runs, 0);
    assert.equal(f.gateway.calls.some(({ op }) => op === "send_message"), false);
  } finally { await restored?.close(); await f.close(); }
});
