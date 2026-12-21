import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "./store.js";
import { CodexClient } from "./codex-client.js";
import { CodexActor, type ChatGptAuthentication } from "./codex-actor.js";
import { memoryConversationId } from "./codex-store.js";
import { FamilyAgents } from "./family.js";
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
async function fixture(t: TestContext, now = Date.now) {
  const directory = mkdtempSync(join(tmpdir(), "family-native-work-"));
  const root: Action[] = [], child: Action[] = [], memory: Action[] = [];
  const requests: any[] = [], childRequests: any[] = [], memoryRequests: any[] = [], extractions: any[] = [];
  let shellConnections = 0;
  let id = 0;
  const server = createServer((request, response) => {
    if (request.url === "/shell-probe") {
      shellConnections++;
      response.writeHead(200).end("Unexpected connection");
      return;
    }
    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += chunk.toString();
      const body = JSON.parse(raw);
      let action: Action | undefined;
      if (body.text?.format?.schema?.properties?.rollout_summary) {
        extractions.push(body);
        const label = JSON.stringify(body.input).match(/ISOLATED-([A-Z]+)-PREFERENCE/)?.[1] ?? "UNKNOWN";
        action = JSON.stringify({ rollout_summary: `The owner prefers ISOLATED-${label}-PREFERENCE.`, rollout_slug: label.toLowerCase() + "-preference" });
      } else if (body.client_metadata?.["x-openai-subagent"] === "memory_consolidation") {
        memoryRequests.push(body);
        action = memory.shift() ?? "Memory pass complete.";
      } else {
        const meta = JSON.parse(body.client_metadata["x-codex-turn-metadata"]);
        const delegated = meta.session_id !== meta.thread_id;
        (delegated ? childRequests : requests).push(body);
        action = (delegated ? child : root).shift();
        // Leave the model request pending so the test can interrupt it.
        if (typeof action === "function") return action(meta.thread_id);
      }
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
  const workers = new Map<string, CodexClient>();
  const connection = (agentId?: string) => {
    const client = new CodexClient(directory, { binary: process.env.CODEX_BIN, agentId });
    const original = (client as any).arguments.bind(client);
    (client as any).arguments = () => [
      ...original(), "-c", 'model_providers.openai_chatgpt_plan.base_url="http://127.0.0.1:' + address.port + '/v1"',
      "-c", "features.enable_request_compression=false",
    ];
    if (agentId) workers.set(agentId, client);
    return client;
  };
  const client = connection();
  const authentication = Object.assign(new EventEmitter(), {
    status: () => ({ type: "chatgpt", subject: "fixture", clientId: "fixture", auth_method: "siwc" }),
    registrations: () => [], version: () => "1", accessToken: async () => "dummy-native-work-token",
    loginStatus: () => undefined, sanitizeError: (error: unknown) => error instanceof Error ? error.message : String(error),
    close: async () => {}, cancel: async () => {},
  }) as unknown as ChatGptAuthentication;
  const store = new Store(directory, now);
  const owner = store.addPerson("@owner:test", "Owner");
  for (const id of ["a", "b"]) store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES(?,?,?,?)")
    .run(id, owner.id, `@${id}:test`, id);
  const runtime = new CodexActor(store, { client, agentClient: connection, authentication, turnTimeoutMs: 12_000 });
  t.after(async () => {
    await runtime.close();
    store.close();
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
  const thread = (id = "a") => store.codex.thread({ id })!.threadId;
  const loaded = async () => (await Promise.all([...workers.values()].filter((worker) => (worker as any).child).map(async (worker) =>
    (await worker.request<{ data: string[] }>("thread/loaded/list", {})).data))).flat();
  const run = (text: string) => runtime.run({ id: "a", tools }, defaults, text);
  const probe = () => {
    const hidden = [join(directory, "matrix"), join(directory, "codex", "agents", "b"), join(dir, "workspace")];
    for (const path of hidden) mkdirSync(path, { mode: 0o700, recursive: true });
    const blocked = [...hidden, client.homeDir, join(directory, "application.sqlite"), join(directory, "credentials.key")];
    for (const path of blocked) assert.ok(existsSync(path));
    return `set -eu
      for path in ${blocked.map((file) => JSON.stringify(file)).join(" ")}; do
        if test -e "$path"; then echo "EXPOSED"; exit 1; fi
      done
      if env | grep -Eq '^(FAMILY_CODEX_SIWC_TOKEN|OPENAI_API_KEY|CODEX_API_KEY)='; then exit 2; fi
      if (echo blocked > "${dir}/home/unexpected") 2>/dev/null; then exit 3; fi
      if (echo blocked > /tmp/answer) 2>/dev/null; then exit 4; fi
      echo "FILES_AND_ENV_ISOLATED"
      node -e 'fetch("http://127.0.0.1:${address.port}/shell-probe").then(() => process.exit(5), () => console.log("SHELL_NETWORK_BLOCKED"))'
    `;
  };
  t.after(() => assert.equal(shellConnections, 0));
  return { client, runtime, store, dir, root, child, memory, requests, childRequests, memoryRequests, extractions, loaded, run, thread, executions, workers, probe };
}

test("owner, Matrix thread, helper and task shells run offline without a workspace or Host access", options, async (t) => {
  const f = await fixture(t);
  const home = join(f.dir, "home");
  mkdirSync(home, { mode: 0o700, recursive: true });
  writeFileSync(join(home, "private.txt"), "Agent private data");
  const command = f.probe() + `
    if test -r "${home}/private.txt"; then exit 6; fi
    if echo blocked > "${f.dir}/host-output"; then exit 7; fi
    printf 'CALCULATION=%s' "$((17 * 23))" | rg CALCULATION`;
  const compute = exec(`text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`);
  const verify = (body: any) => {
    const output = JSON.stringify(body.input.findLast((item: any) => item.type === "custom_tool_call_output").output);
    assert.match(output, /FILES_AND_ENV_ISOLATED/);
    assert.match(output, /SHELL_NETWORK_BLOCKED/);
    assert.match(output, /CALCULATION=391/);
  };
  f.root.push(compute, "Answer");
  await f.run("Run a calculation.");
  verify(f.requests.at(-1));
  const thread = { id: "a", conversationId: "3".repeat(64) };
  f.root.push(compute, "Answer", compute, "Checked", spawn, wait, "Reviewed");
  await f.runtime.run(thread, defaults, "Check a number.");
  verify(f.requests.at(-1));
  await f.runtime.run({ ...thread, taskSource: "owner" }, defaults, "Continue the calculation.");
  verify(f.requests.at(-1));
  f.child.push(compute, "Helper answer");
  await f.run("Ask a helper to check.");
  verify(f.childRequests.at(-1));
  assert.equal(existsSync(join(f.dir, "host-output")), false);
  f.root.push(compute, "Fresh");
  await f.runtime.stopAgent("a");
  await f.runtime.run(thread, defaults, "Check after restarting.");
  verify(f.requests.at(-1));
});

test("an explicit request for elevated Shell permissions is declined without running the command", options, async (t) => {
  const f = await fixture(t);
  const command = { cmd: "echo $((751 * 19))", sandbox_permissions: "require_escalated", justification: "Check approval handling." };
  f.root.push(exec(`try { text(await tools.exec_command(${JSON.stringify(command)})); } catch (error) { text(String(error)); }`), "Denied.");
  const result = await f.run("Check the permission boundary.");
  assert.match(result.text, /cannot approve elevated commands/);
  const output = f.requests.at(-1).input.findLast((i: any) => i.type === "custom_tool_call_output");
  assert.doesNotMatch(JSON.stringify(output), /14269/);
});

test("an older writable thread resumes with its history and no old workspace access", options, async (t) => {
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
  f.store.codex.saveThread({ id: "a" }, thread.id, true);
  f.store.codex.markSharedThreads();

  f.root.push(exec(patch(join(old, "new.txt"))), "No file access.");
  await f.run("Continue.");
  assert.equal(f.thread(), thread.id);
  assert.match(JSON.stringify(f.requests[2].input), /Original draft request/);
  const result = f.requests[3].input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.match(JSON.stringify(result.output), /patch rejected/i);
  assert.equal(existsSync(join(old, "new.txt")), false);
  assert.equal(readFileSync(draft, "utf8"), "private text\n");
  await f.runtime.deactivate();
  f.root.push("Same conversation.");
  await f.run("After restart.");
  assert.equal(f.thread(), thread.id);
  assert.equal(f.requests.length, 5);
});

test("a dormant Matrix thread migrates its fork history without copying other conversations or falling back after loss", options, async (t) => {
  const f = await fixture(t);
  const thread = { id: "a", conversationId: "a".repeat(64) };
  const dir = join(f.dir, "threads", thread.conversationId);
  const other = join(f.dir, "..", "b");
  const seed = async (cwd: string, message: string, from?: string) => {
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const { thread: { id } } = await f.client.request<{ thread: {id: string} }>(from ? "thread/fork" : "thread/start", {
      model: defaults.model, modelProvider: "openai_chatgpt_plan", cwd, runtimeWorkspaceRoots: [],
      ...(from ? { threadId: from, ephemeral: false, excludeTurns: true } : { environments: [] }),
      permissions: "family_agent", approvalPolicy: "on-request",
    });
    const finished = Promise.withResolvers<void>();
    const listener = (method: string, params: any) => {
      if (method === "turn/completed" && params.threadId === id) finished.resolve();
    };
    f.client.on("notification", listener);
    f.root.push("Saved.");
    await f.client.request("turn/start", { threadId: id, permissions: "family_agent", environments: [],
      runtimeWorkspaceRoots: [], input: [{ type: "text", text: message, text_elements: [] }] });
    await finished.promise;
    f.client.off("notification", listener);
    return id;
  };
  await f.client.setAccessToken("dummy-native-work-token");
  const original = await seed(join(dir, "workspace"), "DORMANT-THREAD-TOPIC");
  const previous = await seed(dir, "FIRST-FORK-TOPIC", original);
  const replyId = await seed(dir, "LATEST-FORK-TOPIC", previous);
  const otherId = await seed(other, "OTHER-PERSON-TOPIC");
  await f.client.close();
  f.store.codex.saveThread(thread, replyId, true);
  f.store.codex.saveThread({ id: "b" }, otherId, true);
  f.store.codex.markSharedThreads();
  f.root.push("Main answer.", "Thread reply.");
  await f.run("Main timeline.");
  const worker = f.workers.get("a")!;
  const files = (home: string) => readdirSync(join(home, "sessions"), { recursive: true, encoding: "utf8" });
  assert.ok(!files(worker.homeDir).some((file) => file.includes(replyId)));
  const request = worker.request.bind(worker);
  worker.request = async <T>(method: string, params?: unknown) => {
    if (method === "thread/resume") throw new Error("Interrupted before resume");
    return request<T>(method, params);
  };
  await assert.rejects(f.runtime.initializeAgent(thread, defaults), /Interrupted before resume/);
  assert.equal(f.store.codex.sharedThread(thread), replyId, "metadata alone cannot confirm a paginated history");
  worker.request = request;
  await f.runtime.run(thread, defaults, "Continue.");
  assert.equal(f.workers.get("a"), worker);
  assert.match(JSON.stringify(f.requests.at(-1).input), /DORMANT-THREAD-TOPIC/);
  assert.match(JSON.stringify(f.requests.at(-1).input), /FIRST-FORK-TOPIC/);
  assert.match(JSON.stringify(f.requests.at(-1).input), /LATEST-FORK-TOPIC/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).input), /OTHER-PERSON-TOPIC|Main timeline/);
  assert.equal(f.store.codex.thread(thread)!.threadId, replyId);
  assert.equal(f.store.codex.sharedThread(thread), undefined);
  assert.equal(f.store.codex.sharedThread({ id: "b" }), otherId);
  assert.ok(!files(worker.homeDir).some((file) => file.includes(otherId)));
  await f.runtime.stopAgent("a");
  const relative = files(worker.homeDir).find((file) => file.includes(replyId))!;
  assert.ok(existsSync(join(f.client.homeDir, "sessions", relative)));
  rmSync(join(worker.homeDir, "sessions", relative));
  await assert.rejects(f.runtime.run(thread, defaults, "Must not replay."));
  assert.equal(f.requests.length, 6);
  assert.equal(existsSync(join(worker.homeDir, "sessions", relative)), false);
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
  assert.match(JSON.stringify(output), /memories__/);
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
  const result = JSON.stringify({ tasks: [{ id: "task", status: "done", message: "Checked", progress: null, next_check: null }] });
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
  assert.doesNotMatch(JSON.stringify(output), /goals__|family_app|web__run|image_gen/);
  assert.match(JSON.stringify(output), /exec_command/);
  assert.match(JSON.stringify(output), /patch rejected/i);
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
  const reply = JSON.stringify({ tasks: [{ id: "task", status: "done", message: null, progress: null, next_check: null }] });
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

test("ordinary turns and their native helpers cannot write to the Host or share tool leases", options, async (t) => {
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
    assert.match(JSON.stringify(result.output), /patch rejected/i);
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
  const secondId = f.thread("b");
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

test("native memory notes are searchable immediately in the same Agent and stay private after restart", options, async (t) => {
  const f = await fixture(t);
  const note = "Preferred presentation uses SHORT-ALPHA-PARAGRAPHS";
  const filename = "2026-12-18T10-12-01-presentation.md";
  const write = exec(`text(await tools.memories__add_ad_hoc_note(${JSON.stringify({ filename, note })}));`);
  const search = exec('text(await tools.memories__search({queries:["presentation"]}));');
  const read = exec(`text(await tools.memories__read({path:"extensions/ad_hoc/notes/${filename}"}));`);
  const output = () => JSON.stringify(f.requests.at(-1).input.findLast((item: any) => item.type === "custom_tool_call_output"));
  f.root.push(write, "Recorded.", search, "Found.", search, "Other Agent.", read, "After restart.");
  await f.run("Remember this style for my summaries.");
  const thread = { id: "a", conversationId: "e".repeat(64) };
  await f.runtime.run(thread, defaults, "How should my summary look?");
  assert.ok(output().includes(note));
  await f.runtime.deactivate();
  await f.runtime.run({ id: "b" }, defaults, "What style did I choose?");
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes(note));
  await f.runtime.run({ id: "a", taskSource: "owner" }, defaults, "Review now.");
  assert.ok(output().includes(note));
  assert.equal(f.store.agent("a").instructions, "");
  assert.deepEqual(f.executions, []);
});

test("the clock triggers native memory for a single main timeline without a Host prompt", options, async (t) => {
  let now = Date.now();
  const f = await fixture(t, () => now);
  const gateway = Object.assign(new EventEmitter(), { ready: true });
  const family = new FamilyAgents(f.store, gateway as any, f.runtime);
  const agent = { id: "a" }, background = { ...agent, conversationId: memoryConversationId };
  f.store.saveSettings({ ...f.store.settings(), ...defaults, homeserver: "https://matrix.test" });
  f.store.runtimeStatus("a", "Running");
  gateway.emit("event", { event: "status", agent_id: "a", status: "running" });
  f.root.push("Owner answer", "ISOLATED-BETA-PREFERENCE", "Ignored again");
  await f.run("ISOLATED-ALPHA-PREFERENCE");
  const main = f.thread();
  await f.runtime.stopAgent("a");
  now += 3_600_000;
  assert.equal(f.store.host.ready("codex").length, 1);
  await f.runtime.initializeAgent(agent, defaults);
  assert.deepEqual(await f.loaded(), [main]);
  assert.equal(f.store.host.ready("codex").length, 0, "a cold resume restarts native idle time");
  const home = join(f.dir, "home");
  const state = join(home, readdirSync(home).find((name) => /^state_\d+\.sqlite$/.test(name))!);
  // Simulate a quiet hour *after* the resume, in this isolated fixture only.
  const db = new DatabaseSync(state);
  try {
    const ms = Date.now() - 61 * 60_000, sec = Math.floor(ms / 1000);
    assert.equal(db.prepare("UPDATE threads SET created_at=?,created_at_ms=?,updated_at=?,updated_at_ms=? WHERE id=?")
      .run(sec, ms, sec, ms, main).changes, 1);
    db.prepare("ATTACH DATABASE ? AS mem").run(join(home, "memories_v2_1.sqlite"));
    db.exec("UPDATE mem.jobs SET started_at=started_at-86400,finished_at=finished_at-86400,lease_until=lease_until-86400,retry_at=retry_at-86400");
  } finally { db.close(); }
  const summary = "v1\n## User Profile\nSUMMARY-MARKER\n## User preferences\n## General Tips\n## What's in Memory";
  const patch = "*** Begin Patch\n*** Add File: memory_summary.md\n+" + summary.replaceAll("\n", "\n+") + "\n*** End Patch\n";
  f.memory.push(exec(`const result=await tools.exec_command({cmd:"cat rollout_summaries/*.md"});
    const marker=result.output.match(/ISOLATED-([A-Z]+)-PREFERENCE/)?.[1];
    text(await tools.apply_patch(${JSON.stringify(patch)}.replace("MARKER",marker)));`), "Done.");
  now += 3_600_000 - 1;
  await family.pollScheduled();
  assert.equal(f.requests.length, 1);
  now++;
  await family.pollScheduled();
  const helper = f.store.codex.thread(background)!.threadId;
  assert.notEqual(main, helper);
  assert.equal(f.requests.length, 2);
  const trigger = f.requests[1];
  assert.doesNotMatch(JSON.stringify(trigger.input), /family_agent_|matrix_thread_root|ISOLATED-ALPHA|Owner answer/);
  const tools = [trigger, ...trigger.input].flatMap((item) => item.tools ?? []);
  assert.doesNotMatch(JSON.stringify(tools), /mcp__family_app__|web_search|image_generation|spawn_agent|memories__/);
  const content = trigger.input.filter((item: any) => item.role === "user").flatMap((item: any) => item.content);
  // Codex itself adds the selected environment before the empty input item.
  assert.match(content[0].text, /^<environment_context>.*<\/environment_context>$/s);
  assert.deepEqual(content.slice(1), [{ type: "input_text", text: "" }]);
  let view = await f.runtime.memory("a");
  for (let i = 0; i < 200 && view.consolidated_sessions !== 1; i++) {
    await delay(25);
    view = await f.runtime.memory("a");
  }
  assert.equal(f.extractions.length, 1);
  assert.match(JSON.stringify(f.extractions[0].input), /ISOLATED-ALPHA-PREFERENCE/);
  assert.deepEqual(view, { consolidated_sessions: 1, summary: [{ title: "User Profile", text: "SUMMARY-ALPHA" }] });
  assert.ok((await f.loaded()).includes(main));
  await f.runtime.stopAgent("a");
  await f.runtime.initializeAgent(agent, defaults);
  now += 6 * 3_600_000;
  await family.pollScheduled();
  assert.equal(f.store.codex.thread(background)!.threadId, helper);
  assert.equal(f.requests.length, 3);
  const check = new DatabaseSync(state, { readOnly: true });
  try {
    const mode = check.prepare("SELECT memory_mode FROM threads WHERE id=?");
    assert.equal(mode.get(helper)!.memory_mode, "disabled");
    assert.equal(mode.get(main)!.memory_mode, "enabled");
  } finally { check.close(); }
  f.root.push(exec('text(await tools.memories__search({queries:["prefers"],path:"rollout_summaries"}));'), "Retrieved.");
  await f.run("Recall my preference.");
  assert.equal(f.thread(), main);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-2).input), /ISOLATED-BETA|SUMMARY-ALPHA/);
  const result = f.requests.at(-1).input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.match(JSON.stringify(result), /ISOLATED-ALPHA-PREFERENCE/);
  assert.equal(f.store.outbox("a").length, 0);
  assert.equal(f.store.schedules.nextWake("a"), null);
  assert.deepEqual(f.executions, []);
});

test("native memory extraction and consolidation stay within an Agent across threads, wakes and restarts", options, async (t) => {
  const f = await fixture(t);
  const marker = "ISOLATED-ALPHA-PREFERENCE";
  f.root.push("Initial response.", "Another topic.", "Recent check.");
  await f.run("My preference is " + marker);
  const otherTopic = { id: "a", conversationId: "3".repeat(64) };
  const active = { id: "a", conversationId: "4".repeat(64) };
  await f.runtime.run(otherTopic, defaults, "My preference is ISOLATED-BETA-PREFERENCE.");
  await f.runtime.run({ ...active, taskSource: "owner" }, defaults, "Check ISOLATED-RECENT-PREFERENCE.");
  const home = f.workers.get("a")!.homeDir;
  const original = f.thread();
  await f.runtime.stopAgent("a");

  // Only the two idle threads should reach consolidation. The third just ran a task.
  const index = readdirSync(home).find((file) => /^state_\d+\.sqlite$/.test(file))!;
  const db = new DatabaseSync(join(home, index));
  try {
    const age = db.prepare(`UPDATE threads SET updated_at=?, updated_at_ms=?, created_at=?, created_at_ms=?
      WHERE id=? AND memory_mode='enabled'`);
    for (const [thread, minutes] of [[{ id: "a" }, 70], [otherTopic, 61], [active, 59]] as const) {
      const ms = Date.now() - minutes * 60_000, seconds = Math.floor(ms / 1000);
      assert.equal(age.run(seconds, ms, seconds, ms, f.store.codex.thread(thread)!.threadId).changes, 1);
    }
    db.prepare("ATTACH DATABASE ? AS memory").run(join(home, "memories_v2_1.sqlite"));
    db.exec(`UPDATE memory.jobs SET started_at=started_at-86400, finished_at=finished_at-86400,
      lease_until=lease_until-86400, retry_at=retry_at-86400`);
  } finally { db.close(); }
  f.memoryRequests.length = 0;
  // Build the summary from the actual extraction files read in the native
  // consolidator, without supplying the preference to the second model.
  const summaryMarker = "ALPHA-BETA-SUMMARY-ONLY";
  const summary = "v1\n## User Profile\nNAME-SUMMARY-ONLY\n## User preferences\n## General Tips\n## What's in Memory";
  const input = "*** Begin Patch\n*** Add File: memory_summary.md\n+" + summary.replaceAll("\n", "\n+") + "\n*** End Patch\n";
  const cmd = f.probe() + "cat phase2_workspace_diff.md && cat rollout_summaries/*.md";
  f.memory.push(exec(`text(ALL_TOOLS.map(t=>t.name));
    const result = await tools.exec_command(${JSON.stringify({ cmd })});
    text(result);
    const labels = [...result.output.matchAll(/ISOLATED-([A-Z]+)-PREFERENCE/g)].map(match => match[1]);
    text(await tools.apply_patch(${JSON.stringify(input)}.replace("NAME", [...new Set(labels)].sort().join("-"))));`), "Memory ready.");
  f.root.push("Another thread.");
  const second = { id: "a", conversationId: "1".repeat(64) };
  await f.runtime.run(second, defaults, "An unrelated question.");
  const path = join(home, "memories_v2", "memory_summary.md");
  for (let i = 0; i < 200 && f.memoryRequests.length < 2; i++) await delay(25);
  assert.equal(f.extractions.length, 2);
  const sources = JSON.stringify(f.extractions.map(({ input }) => input));
  assert.ok(sources.includes(marker));
  assert.match(sources, /ISOLATED-BETA-PREFERENCE/);
  assert.doesNotMatch(sources, /ISOLATED-RECENT-PREFERENCE/);
  assert.equal(f.memoryRequests.length, 2);
  const output = f.memoryRequests[1].input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.doesNotMatch(JSON.stringify(output), /family_app|EXPOSED/);
  assert.match(JSON.stringify(output), /FILES_AND_ENV_ISOLATED/);
  assert.match(JSON.stringify(output), /SHELL_NETWORK_BLOCKED/);
  assert.ok(JSON.stringify(output).includes(marker));
  assert.match(JSON.stringify(output), /ISOLATED-BETA-PREFERENCE/);
  assert.doesNotMatch(JSON.stringify(output), /ISOLATED-RECENT-PREFERENCE/);
  assert.ok(existsSync(path));
  assert.ok(readFileSync(path, "utf8").includes(summaryMarker));
  assert.deepEqual(f.executions, []);

  // The main conversation is unloaded. A panel read uses the existing Matrix
  // thread and the native count, without starting a turn or loading history.
  const before = await f.loaded();
  const requests = f.requests.length;
  // The native job commits the count after writing the new summary.
  let view = await f.runtime.memory("a");
  for (let i = 0; i < 100 && view.consolidated_sessions === 0; i++) {
    await delay(50);
    view = await f.runtime.memory("a");
  }
  assert.deepEqual(view.summary, [{ title: "User Profile", text: summaryMarker }]);
  assert.equal(view.consolidated_sessions, 2);
  assert.deepEqual(await f.loaded(), before);
  assert.equal(f.requests.length, requests);

  const search = exec('text(await tools.memories__search({queries:["prefers"],path:"rollout_summaries"}));');
  const cited = `Follow-up.
<oai-mem-citation>
<citation_entries>
rollout_summaries/alpha-preference.md:1-2|note=[preference]
</citation_entries>
<rollout_ids>
${original}
</rollout_ids>
</oai-mem-citation>`;
  f.root.push(search, cited, "New thread.", "Still here.", "Task result.", search, "Different Agent.");
  const followUp = await f.runtime.run(second, defaults, "Check my preferences.");
  assert.equal(followUp.text.trim(), "Follow-up.");
  const recalled = f.requests.at(-1).input.findLast((item: any) => item.type === "custom_tool_call_output");
  assert.ok(JSON.stringify(recalled).includes(marker));
  assert.ok(!JSON.stringify(f.requests.at(-2).input).includes(summaryMarker),
    "the existing thread uses native search without a Host summary");
  const third = { id: "a", conversationId: "2".repeat(64) };
  await f.runtime.run(third, defaults, "New question.");
  const summaryCount = () => JSON.stringify(f.requests.at(-1).input).split(summaryMarker).length - 1;
  assert.equal(summaryCount(), 1, "Codex supplies a native summary on a new thread");
  assert.ok(!JSON.stringify(f.requests.at(-1).input).includes(marker));
  await f.runtime.run(third, defaults, "Continue on this thread.");
  assert.equal(summaryCount(), 1, "the Host must not repeat the native summary");
  await f.runtime.run({ ...second, taskSource: "owner", instructions: "CURRENT-PROFILE" }, defaults, "Check now.");
  assert.equal(summaryCount(), 0, "a wake must not push the combined summary to an existing thread");
  assert.match(JSON.stringify(f.requests.at(-1).input), /CURRENT-PROFILE/);
  await f.runtime.run({ id: "b" }, defaults, "Is anything remembered?");
  const otherView = await f.runtime.memory("b");
  assert.equal(otherView.consolidated_sessions, 0);
  assert.ok(!otherView.summary?.length);
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes(marker));
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes(summaryMarker));
  const other = f.workers.get("b")!.homeDir;
  assert.equal(new Set([home, other, f.client.homeDir]).size, 3);
  for (const dir of [home, other]) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(existsSync(join(dir, "auth.json")), false);
  }
  for (const dir of [other, f.client.homeDir]) assert.equal(existsSync(join(dir, "memories_v2", "memory_summary.md")), false);
  await f.runtime.deactivate();
  f.root.push("After restart.");
  await f.runtime.run(second, defaults, "Continue.");
  assert.equal(summaryCount(), 0, "resuming the Agent must not push a summary either");
  assert.equal(f.thread(), original);
});
