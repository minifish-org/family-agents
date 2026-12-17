import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexClient } from "./codex-client.js";
import { CodexActor, type ChatGptAuthentication } from "./codex-actor.js";
import { familyToolDefinitions } from "./app-tools.js";
import type { RuntimeTools } from "./runtime.js";

const options = { skip: !process.env.CODEX_BIN && "Set CODEX_BIN to exercise native owner work.", timeout: 25_000 };
const defaults = { model: "gpt-6.1-terra", thinking_level: "low" };
const exec = (input: string) => ({ type: "custom_tool_call", name: "exec", namespace: "functions", input });
const call = (namespace: string, name: string, args: object) => ({ type: "function_call", namespace, name, arguments: JSON.stringify(args) });
const spawn = call("collaboration", "spawn_agent", { task_name: "review", message: "Check this fixture.", fork_turns: "none" });
const wait = call("collaboration", "wait_agent", { timeout_ms: 10_000 });
const sleep = (duration_ms: number) => call("clock", "sleep", { duration_ms });
const goal = exec('text(await tools.goals__create_goal({objective:"Finish the fixture"}));');
const list = 'text(await tools.mcp__family_app__task_list({}));';
const patch = (path: string) => 'text(await tools.apply_patch(' + JSON.stringify(
  "*** Begin Patch\n*** Add File: " + path + "\n+private text\n*** End Patch\n") + "));";
type Action = string | ReturnType<typeof call> | ReturnType<typeof exec>;

// Only the model responses are scripted. Real Codex runs the tools, starts
// child threads and decides when to continue a goal or stop an interrupt.
async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "family-native-work-"));
  const client = new CodexClient(directory, { binary: process.env.CODEX_BIN });
  const root: Action[] = [], child: Action[] = [];
  const requests: any[] = [], childRequests: any[] = [];
  let id = 0;
  const server = createServer((request, response) => {
    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += chunk.toString();
      const body = JSON.parse(raw);
      const meta = JSON.parse(body.client_metadata["x-codex-turn-metadata"]);
      const delegated = meta.session_id !== meta.thread_id;
      (delegated ? childRequests : requests).push(body);
      const action = (delegated ? child : root).shift();
      const key = String(++id);
      const item = typeof action === "string" || !action
        ? { type: "message", id: "answer-" + key, role: "assistant", content: [{ type: "output_text", text: action ?? "UNEXPECTED REQUEST" }] }
        : { ...action, call_id: "call-" + key };
      response.writeHead(action ? 200 : 400, { "Content-Type": "text/event-stream" }).end([
        { type: "response.created", response: { id: key } }, { type: "response.output_item.done", item },
        { type: "response.completed", response: { id: key, usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90 } } },
      ].map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
    })().catch(() => response.writeHead(500).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const original = (client as any).arguments.bind(client);
  (client as any).arguments = () => [
    ...original(), "-c", 'model_providers.openai_chatgpt_plan.base_url="http://127.0.0.1:' + address.port + '/v1"',
    "-c", "features.enable_request_compression=false",
  ];
  const authentication = Object.assign(new EventEmitter(), {
    status: () => ({ type: "chatgpt", subject: "fixture", clientId: "fixture", auth_method: "siwc" }),
    registrations: () => [], version: () => "1", accessToken: async () => "dummy-native-work-token",
    loginStatus: () => undefined, sanitizeError: (error: unknown) => error instanceof Error ? error.message : String(error),
    close: async () => {}, cancel: async () => {},
  }) as unknown as ChatGptAuthentication;
  const runtime = new CodexActor(directory, { client, authentication, turnTimeoutMs: 12_000 });
  t.after(async () => {
    await runtime.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const executions: string[] = [];
  const tools: RuntimeTools = {
    definitions: familyToolDefinitions.filter((tool) => tool.name === "task_list"),
    execute: async (name) => { executions.push(name); return { text: "PRIVATE TASKS" }; },
  };
  const dir = join(directory, "codex", "agents", "a");
  const thread = () => JSON.parse(readFileSync(join(dir, "thread.json"), "utf8")).threadId;
  const loaded = async () => (await client.request<{ data: string[] }>("thread/loaded/list", {})).data;
  const run = (text: string) => runtime.run({ id: "a", tools }, defaults, text);
  const sleeping = Promise.withResolvers<string>();
  client.on("notification", (method, params) => {
    if (method === "item/started" && params.item.type === "sleep") sleeping.resolve(params.threadId);
  });
  return { client, runtime, dir, root, child, requests, childRequests, loaded, run, thread, executions, sleeping: sleeping.promise };
}

test("a native goal continues across turns and Sleep, returning one final owner response", options, async (t) => {
  const f = await fixture(t);
  f.root.push(goal, "Private intermediate answer", sleep(20), exec(list), spawn, wait,
    exec('text(await tools.goals__update_goal({status:"complete"}));'), "Final answer");
  f.child.push("Helper result");
  assert.equal((await f.run("Complete this goal.")).text, "Final answer");
  assert.equal(f.requests.length, 8);
  assert.equal(f.childRequests.length, 1);
  assert.deepEqual(await f.loaded(), [f.thread()]);
  const metadata = f.requests.map((body) => JSON.parse(body.client_metadata["x-codex-turn-metadata"]));
  assert.equal(new Set(metadata.map((m) => m.turn_id)).size, 2);
  assert.ok(metadata.every((m) => m.thread_id === f.thread()));
  assert.match(JSON.stringify(f.requests[3].input), /Sleep completed/);
  assert.match(JSON.stringify(f.requests[4].input), /Only the active owner turn/);
  assert.deepEqual(f.executions, []);
  const current: any = await f.client.request("thread/goal/get", { threadId: f.thread() });
  assert.equal(current.goal.status, "complete");
});

test("a native child shares the owner workspace without acquiring account tools or another conversation", options, async (t) => {
  const f = await fixture(t);
  await f.runtime.initializeAgent({ id: "b" }, defaults);
  const other = join(f.dir, "..", "b", "workspace", "other.txt");
  const sibling = join(f.dir, "threads", "1".repeat(64), "workspace", "other.txt");
  f.root.push(exec(patch("root.txt")), spawn, wait, exec(list), "Root answer");
  const forbidden = [other, sibling, "../escaped.txt", ".codex/config.toml", ".agents/test", ".git/config", "AGENTS.md", "AGENTS.override.md"];
  f.child.push(exec(list + patch("child.txt") + forbidden.map(patch).join("")), "Private child result");
  const reply = await f.run("Ask a helper to check my work.");
  assert.match(reply.text, /^Root answer/);
  assert.doesNotMatch(reply.text, /Private child result/);
  assert.equal(f.childRequests.length, 2);
  assert.match(JSON.stringify(f.childRequests[1].input), /Only the active owner turn/);
  assert.doesNotMatch(JSON.stringify(f.childRequests[1].input), /PRIVATE TASKS/);
  assert.deepEqual(f.executions, ["task_list"]);
  assert.match(JSON.stringify(f.requests.at(-1).input), /PRIVATE TASKS/);
  for (const path of ["root.txt", "child.txt"])
    assert.equal(readFileSync(join(f.dir, "workspace", path), "utf8"), "private text\n");
  for (const path of forbidden) assert.equal(existsSync(resolve(f.dir, "workspace", path)), false, path);
  assert.deepEqual(await f.loaded(), [f.thread()]);

  f.root.push(call("collaboration", "followup_task", { target: "review", message: "Check it again." }), wait, "Follow-up answer");
  f.child.push("Second helper result");
  assert.equal((await f.run("Ask the same helper again.")).text, "Follow-up answer");
  assert.equal(f.childRequests.length, 3);
  assert.deepEqual(await f.loaded(), [f.thread()]);
});

test("a parent reply retires nested delegation, including a helper starting after the parent finishes", options, async (t) => {
  const f = await fixture(t);
  f.root.push(spawn, wait, "Parent done");
  f.child.push(call("collaboration", "spawn_agent", { task_name: "nested", message: "Nested fixture", fork_turns: "none" }),
    "Review done", "Nested result");
  assert.equal((await f.run("Delegate a nested check.")).text, "Parent done");
  assert.match(JSON.stringify(f.childRequests.map((body) => body.input)), /\/root\/review\/nested/);
  assert.deepEqual(await f.loaded(), [f.thread()]);
});

test("same-named helpers in two concurrent conversations have independent workspaces and cancellation", options, async (t) => {
  const f = await fixture(t);
  f.root.push(spawn, wait);
  f.child.push(sleep(60_000));
  const cancelled = assert.rejects(f.run("Delegate a slow check."), /cancelled/);
  const firstHelper = await f.sleeping;
  assert.notEqual(firstHelper, f.thread());
  f.root.push(spawn, wait, "Second answer");
  f.child.push(exec(patch("review.txt")), "Second helper result");
  assert.equal((await f.runtime.run({ id: "b" }, defaults, "Delegate a quick check.")).text, "Second answer");
  const second = join(f.dir, "..", "b");
  const secondId = JSON.parse(readFileSync(join(second, "thread.json"), "utf8")).threadId;
  assert.equal(readFileSync(join(second, "workspace", "review.txt"), "utf8"), "private text\n");
  assert.equal(existsSync(join(f.dir, "workspace", "review.txt")), false);
  assert.deepEqual(new Set(await f.loaded()), new Set([f.thread(), firstHelper, secondId]));
  await f.runtime.stopAgent("a");
  await cancelled;
  assert.deepEqual(await f.loaded(), [secondId]);
  await f.runtime.stopAgent("b");
  assert.deepEqual(await f.loaded(), []);
  assert.equal(f.childRequests.length, 3);
});

test("an interrupted native goal cannot restart itself on a fresh owner message", options, async (t) => {
  const f = await fixture(t);
  f.root.push(goal, "Progress", sleep(60_000));
  const cancelled = assert.rejects(f.run("Start an explicit goal."), /deactivated/);
  assert.equal(await f.sleeping, f.thread());
  const threadId = f.thread();
  await f.runtime.deactivate();
  await cancelled;
  f.root.push("Fresh answer");
  const fresh = await f.run("Fresh message");
  assert.equal(f.thread(), threadId);
  assert.equal(fresh.text, "Fresh answer");
  assert.equal(f.requests.length, 4);
  assert.match(JSON.stringify(f.requests.at(-1).input), /Fresh message/);
  assert.deepEqual(await f.client.request("thread/goal/get", { threadId }), { goal: null });
});

test("stopping Sleep in a goal continuation clears the active goal before releasing the session", options, async (t) => {
  const f = await fixture(t);
  f.root.push(goal, "Progress", sleep(60_000));
  const cancelled = assert.rejects(f.run("Start a goal and wait."), /cancelled/);
  assert.equal(await f.sleeping, f.thread());
  await f.runtime.stopAgent("a");
  await cancelled;
  assert.deepEqual(await f.loaded(), []);
  assert.deepEqual(await f.client.request("thread/goal/get", { threadId: f.thread() }), { goal: null });
});
