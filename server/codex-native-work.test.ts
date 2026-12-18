import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexClient } from "./codex-client.js";
import { CodexActor, type ChatGptAuthentication } from "./codex-actor.js";
import { familyToolDefinitions, readOnlyToolDefinitions } from "./app-tools.js";
import type { RuntimeTools } from "./runtime.js";

const options = { skip: !process.env.CODEX_BIN && "Set CODEX_BIN to exercise native work.", timeout: 25_000 };
const defaults = { model: "gpt-6.1-terra", thinking_level: "low" };
const exec = (input: string) => ({ type: "custom_tool_call", name: "exec", namespace: "functions", input });
const call = (namespace: string, name: string, args: object) => ({ type: "function_call", namespace, name, arguments: JSON.stringify(args) });
const spawn = call("collaboration", "spawn_agent", { task_name: "review", message: "Check this fixture.", fork_turns: "none" });
const wait = call("collaboration", "wait_agent", { timeout_ms: 10_000 });
const readClock = exec('text(await tools.clock__curr_time({}));');
const inventory = exec('text(ALL_TOOLS.map(t => t.name));');
const list = 'text(await tools.mcp__family_app__task_list({}));';
const patch = (path: string) => 'text(await tools.apply_patch(' + JSON.stringify(
  "*** Begin Patch\n*** Add File: " + path + "\n+private text\n*** End Patch\n") + "));";
type Action = string | ReturnType<typeof call> | ReturnType<typeof exec> | ((threadId: string) => void);

// Only the model responses are scripted. Real Codex runs the tools,
// starts child threads and handles interrupts.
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
      // Leave the model request pending so the test can interrupt it.
      if (typeof action === "function") return action(meta.thread_id);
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
  return { client, runtime, dir, root, child, requests, childRequests, loaded, run, thread, executions };
}

test("an older writable thread resumes with its history and no file access", options, async (t) => {
  const f = await fixture(t);
  const old = join(f.dir, "workspace");
  mkdirSync(old, { recursive: true, mode: 0o700 });
  await f.client.setAccessToken("dummy-native-work-token");
  const { thread } = await f.client.request<{ thread: { id: string } }>("thread/start", {
    model: defaults.model, modelProvider: "openai_chatgpt_plan", cwd: old, runtimeWorkspaceRoots: [old],
    permissions: "family_agent", approvalPolicy: "on-request",
    config: { permissions: { family_agent: { filesystem: { ":root": "deny", ":workspace_roots": { ".": "write" } } } } },
  });
  const completed = new Promise<void>((resolve) => {
    f.client.on("notification", (method, params) => {
      if (method === "turn/completed" && params.threadId === thread.id) resolve();
    });
  });
  f.root.push(exec(patch("draft.txt")), "Draft saved.");
  await f.client.request("turn/start", {
    threadId: thread.id, permissions: "family_agent", input: [{ type: "text", text: "Original draft request", text_elements: [] }],
  });
  await completed;
  const draft = join(old, "draft.txt");
  assert.equal(readFileSync(draft, "utf8"), "private text\n");
  await f.client.close();
  writeFileSync(join(f.dir, "thread.json"), JSON.stringify({ version: 1, threadId: thread.id, submitted: true }), { mode: 0o600 });

  f.root.push(exec(patch(join(old, "new.txt"))), "No file access.");
  await f.run("Continue.");
  assert.equal(f.thread(), thread.id);
  assert.match(JSON.stringify(f.requests[2].input), /Original draft request/);
  const result = f.requests[3].input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.match(JSON.stringify(result.output), /no execution environment/i);
  assert.equal(existsSync(join(old, "new.txt")), false);
  assert.equal(readFileSync(draft, "utf8"), "private text\n");
  await f.runtime.deactivate();
  f.root.push("Same conversation.");
  await f.run("After restart.");
  assert.equal(f.thread(), thread.id);
  assert.equal(f.requests.length, 5);
});

test("an ordinary owner turn can read the clock and use its tools without Sleep or Goals", options, async (t) => {
  const f = await fixture(t);
  f.root.push(inventory, readClock, exec(list), "Final answer");
  assert.equal((await f.run("Check the time and list my tasks.")).text, "Final answer");
  const metadata = f.requests.map((body) => JSON.parse(body.client_metadata["x-codex-turn-metadata"]));
  assert.equal(metadata.length, 4);
  assert.equal(new Set(metadata.map((m) => m.turn_id)).size, 1);
  const output = f.requests[1].input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.match(JSON.stringify(output), /mcp__family_app__task_list/);
  assert.doesNotMatch(JSON.stringify(output), /goals__|clock__sleep/);
  const tools = f.requests[0].input.filter((item: any) => item.type === "additional_tools").flatMap((item: any) => item.tools);
  assert.ok(!tools.some((tool: any) => tool.name === "clock" && tool.tools.some((fn: any) => fn.name === "sleep")));
  const time = f.requests[2].input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.match(JSON.stringify(time.output), /current_time/);
  assert.deepEqual(f.executions, ["task_list"]);
});

test("a resumed wake rejects Sleep and can use a restricted helper in one turn", options, async (t) => {
  const f = await fixture(t);
  f.root.push("Saved");
  await f.run("Review this later.");
  const threadId = f.thread();
  const result = JSON.stringify({ tasks: [{ id: "task", status: "done", message: "Checked", progress: null }], next_check: null });
  f.root.push(call("clock", "sleep", { duration_ms: 1 }), spawn, wait, result);
  f.child.push(exec('text(ALL_TOOLS.map(t => t.name));' + patch("wake.txt")), "Reviewed");
  const reply = await f.runtime.run({ id: "a", taskSource: "owner" }, defaults, "Review this now.");
  assert.deepEqual(reply, { text: result });
  const denied = f.requests[2].input.findLast((item: any) => item.type === "function_call_output");
  assert.match(denied.output, /unsupported call.*sleep/i);
  const turns = f.requests.slice(1).map((body) => JSON.parse(body.client_metadata["x-codex-turn-metadata"]).turn_id);
  assert.equal(new Set(turns).size, 1);
  assert.equal(f.childRequests.length, 2);
  const output = f.childRequests[1].input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.doesNotMatch(JSON.stringify(output), /goals__|family_app|web__run|image_gen|exec_command|write_stdin/);
  assert.match(JSON.stringify(output), /no execution environment/i);
  assert.equal(existsSync(join(f.dir, "wake.txt")), false);
  assert.deepEqual(await f.loaded(), [threadId]);
  f.root.push(exec(list), "Owner reply");
  assert.equal((await f.run("List tasks.")).text, "Owner reply");
  assert.equal(f.thread(), threadId);
  assert.deepEqual(f.executions, ["task_list"]);
});

test("a wake can use its read-only tools without granting them to a native helper", options, async (t) => {
  const f = await fixture(t);
  const calls: string[] = [];
  const tools: RuntimeTools = {
    definitions: readOnlyToolDefinitions,
    async execute(name) {
      calls.push(name);
      return { text: "PRIVATE MAIL RESULT" };
    },
  };
  const lookup = exec('text(await tools.mcp__family_app__gmail_search({query:"subject:receipt"}));');
  const reply = JSON.stringify({ tasks: [{ id: "task", status: "done", message: null, progress: null }], next_check: null });
  f.root.push(spawn, wait, lookup, reply);
  f.child.push(lookup, "No access");
  assert.equal((await f.runtime.run({ id: "a", taskSource: "owner", tools }, defaults, "Review mail.")).text, reply);
  assert.deepEqual(calls, ["gmail_search"]);
  const helper = JSON.stringify(f.childRequests[1].input);
  assert.match(helper, /Only the active main turn/);
  assert.doesNotMatch(helper, /PRIVATE MAIL RESULT/);
  assert.match(JSON.stringify(f.requests.at(-1).input), /PRIVATE MAIL RESULT/);
  assert.deepEqual(await f.loaded(), [f.thread()]);
});

test("ordinary turns and their native helpers have no filesystem access or shared tool lease", options, async (t) => {
  const f = await fixture(t);
  await f.runtime.initializeAgent({ id: "b" }, defaults);
  const other = join(f.dir, "..", "b", "other.txt");
  f.root.push(exec(patch("root.txt")), spawn, wait, exec(list), "Root answer");
  f.child.push(exec(list + patch(other)), "Private child result");
  const reply = await f.run("Ask a helper to check my work.");
  assert.match(reply.text, /^Root answer/);
  assert.doesNotMatch(reply.text, /Private child result/);
  assert.equal(f.childRequests.length, 2);
  assert.match(JSON.stringify(f.childRequests[1].input), /Only the active main turn/);
  assert.doesNotMatch(JSON.stringify(f.childRequests[1].input), /PRIVATE TASKS/);
  for (const request of [f.requests[1], f.childRequests[1]]) {
    const result = request.input.findLast((item: any) => item.type === "custom_tool_call_output");
    assert.match(JSON.stringify(result.output), /no execution environment/i);
  }
  assert.deepEqual(f.executions, ["task_list"]);
  assert.match(JSON.stringify(f.requests.at(-1).input), /PRIVATE TASKS/);
  for (const path of [other, join(f.dir, "root.txt"), join(f.dir, "workspace"), resolve(f.dir, "../..", "workspace")])
    assert.equal(existsSync(path), false, path);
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

test("same-named helpers in concurrent conversations have independent histories and cancellation", options, async (t) => {
  const f = await fixture(t);
  const parent = Promise.withResolvers<string>(), helper = Promise.withResolvers<string>();
  f.root.push(spawn, parent.resolve);
  f.child.push(helper.resolve);
  const cancelled = assert.rejects(f.run("Delegate a slow check."), /cancelled/);
  const [parentId, firstHelper] = await Promise.all([parent.promise, helper.promise]);
  assert.equal(parentId, f.thread());
  assert.notEqual(firstHelper, f.thread());
  f.root.push(spawn, wait, "Second answer");
  f.child.push(readClock, "Second helper result");
  assert.equal((await f.runtime.run({ id: "b" }, defaults, "Delegate a quick check.")).text, "Second answer");
  const second = join(f.dir, "..", "b");
  const secondId = JSON.parse(readFileSync(join(second, "thread.json"), "utf8")).threadId;
  assert.notEqual(secondId, parentId);
  assert.match(JSON.stringify(f.childRequests.at(-1).input), /current_time/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).input), /Delegate a slow check/);
  assert.deepEqual(new Set(await f.loaded()), new Set([f.thread(), firstHelper, secondId]));
  await f.runtime.stopAgent("a");
  await cancelled;
  assert.deepEqual(await f.loaded(), [secondId]);
  await f.runtime.stopAgent("b");
  assert.deepEqual(await f.loaded(), []);
  assert.equal(f.childRequests.length, 3);
});

test("an interrupted model request does not replay on a fresh owner message", options, async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers<string>();
  f.root.push(started.resolve);
  const cancelled = assert.rejects(f.run("Check the order."), /deactivated/);
  assert.equal(await started.promise, f.thread());
  const threadId = f.thread();
  await f.runtime.deactivate();
  await cancelled;
  f.root.push("Fresh answer");
  const fresh = await f.run("Fresh message");
  assert.equal(f.thread(), threadId);
  assert.equal(fresh.text, "Fresh answer");
  assert.equal(f.requests.length, 2);
  assert.match(JSON.stringify(f.requests.at(-1).input), /Fresh message/);
});

for (const taskSource of [undefined, "owner"] as const) {
  test(`cancelling a pending ${taskSource ? "wake" : "owner request"} releases the session without another turn`, options, async (t) => {
    const f = await fixture(t);
    const started = Promise.withResolvers<string>();
    f.root.push(started.resolve);
    const request = taskSource ? f.runtime.run({ id: "a", taskSource }, defaults, "Continue the review.") : f.run("Check the order.");
    const cancelled = assert.rejects(request, /cancelled/);
    assert.equal(await started.promise, f.thread());
    await f.runtime.stopAgent("a");
    await cancelled;
    assert.deepEqual(await f.loaded(), []);
    assert.equal(f.requests.length, 1);
  });
}
