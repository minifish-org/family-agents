import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "./store.js";
import { CodexActor, type CodexConnection, type ChatGptAuthentication } from "./codex-actor.js";
import { CodexAgent } from "./codex-agent.js";
import { memoryConversationId } from "./codex-store.js";

class FakeCodex extends EventEmitter implements CodexConnection {
  readonly workers = new Map<string, FakeAgentClient>();
  token = "fixture-native-token";
  workspace = "fixture-workspace";
  userId = "fixture-user";
  createWorker(id: string) {
    const worker = new FakeAgentClient(this, id);
    this.workers.set(id, worker);
    return worker;
  }
  override emit(event: string | symbol, ...args: any[]): boolean {
    for (const worker of this.workers.values()) worker.emit(event, ...args);
    return super.emit(event, ...args);
  }
  readonly homeDir: string;
  calls: Array<{ method: string; params: any }> = [];
  onTurn?: (params: any, id: string) => unknown | Promise<unknown>;
  authenticated = true;
  inputModalities = ["text", "image"];
  accountType: "apiKey" | "chatgpt" = "apiKey";
  accessToken?: string;
  providerChanges: Array<string | undefined> = [];
  rejectResume = false;
  closes = 0;
  turnCounter = 0;
  threadCounter = 0;
  readonly loadedThreads = new Set<string>();
  readonly threadDirectories = new Map<string, string>();
  private loadedCredential?: string;
  constructor(dir: string) {
    super();
    this.homeDir = join(dir, "codex", "home");
    mkdirSync(this.homeDir, { recursive: true });
    writeFileSync(join(this.homeDir, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fixture-original-key" }));
    this.loadedCredential = readFileSync(join(this.homeDir, "auth.json"), "utf8");
  }
  async start() {
    const path = join(this.homeDir, "auth.json");
    const serialized = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    const saved = serialized ? JSON.parse(serialized) : undefined;
    if (serialized !== this.loadedCredential) this.authenticated = !!saved;
    this.loadedCredential = serialized;
    if (saved) this.accountType = saved.auth_mode === "chatgpt" ? "chatgpt" : "apiKey";
  }
  async setAccessToken(token?: string) {
    if (this.accessToken === token) return;
    this.accessToken = token; this.providerChanges.push(token); await this.close();
  }
  async close() { this.closes++; this.loadedThreads.clear(); }
  async request<T = unknown>(method: string, params: any = null): Promise<T> {
    this.calls.push({ method, params });
    let result: any = {};
    if (method === "getAuthStatus") result = this.accountType === "apiKey"
      ? { authMethod: "apikey", authToken: "fixture-original-key" } : { authMethod: "chatgpt", authToken: this.token };
    if (method === "account/read") result = {
      account: this.authenticated ? { type: this.accountType } : null, requiresOpenaiAuth: true,
      userId: this.userId, workspaceRouting: { chatgptAccountId: this.workspace },
    };
    if (method === "model/list") result = { data: [{ id: "catalog-id", model: "codex-model", displayName: "Codex Model", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }], defaultReasoningEffort: "low", inputModalities: this.inputModalities, hidden: false }], nextCursor: null };
    if (method === "thread/start") result = { thread: { id: `thread-${++this.threadCounter}`, turns: [] } };
    if (method === "thread/fork") result = { thread: { id: `thread-${++this.threadCounter}`, turns: [] }, modelProvider: params.modelProvider };
    if (method === "thread/resume") {
      if (this.rejectResume) throw new Error("Saved conversation unavailable.");
      result = { thread: { id: params.threadId, turns: [] } };
    }
    if (result.thread) {
      this.loadedThreads.add(result.thread.id);
      this.threadDirectories.set(result.thread.id, params.cwd);
      Object.assign(result, {
        cwd: params.cwd, runtimeWorkspaceRoots: params.runtimeWorkspaceRoots, approvalPolicy: params.approvalPolicy,
        activePermissionProfile: { id: params.permissions },
      });
    }
    if (method === "thread/read") result = { thread: {
      id: params.threadId, cwd: this.threadDirectories.get(params.threadId), parentThreadId: null,
    } };
    if (method === "thread/unsubscribe") result = { status: this.loadedThreads.delete(params.threadId) ? "unsubscribed" : "notLoaded" };
    if (method === "thread/loaded/list") result = { data: [...this.loadedThreads] };
    if (method === "turn/start") {
      const id = `turn-${++this.turnCounter}`;
      await this.onTurn?.(params, id);
      result = { turn: { id, status: "inProgress" } };
    }
    if (method === "turn/interrupt") this.complete(params.threadId, params.turnId, "", "interrupted");
    if (method === "account/login/start") {
      if (params.type === "apiKey") {
        this.authenticated = true;
        this.accountType = "apiKey";
        writeFileSync(join(this.homeDir, "auth.json"), JSON.stringify({auth_mode: "apikey", OPENAI_API_KEY: params.apiKey}));
      }
      result = params.type === "chatgpt" ? { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.openai.com/example" }
        : params.type === "chatgptDeviceCode" ? { type: "chatgptDeviceCode", loginId: "login-1", verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-CODE" }
        : { type: "apiKey" };
    }
    if (method === "account/logout") { this.authenticated = false; if (existsSync(join(this.homeDir, "auth.json"))) unlinkSync(join(this.homeDir, "auth.json")); }
    return result as T;
  }
  notify(method: string, params: any) { this.emit("notification", method, params); }
  complete(threadId: string, turnId: string, text: string, status = "completed") {
    this.notify("turn/completed", { threadId, turn: { id: turnId, status, items: text ? [{ type: "agentMessage", id: "answer", text, phase: "final_answer" }] : [], error: status === "failed" ? { message: "Provider unavailable" } : null } });
  }
}
/** Keep a common request trace for the existing conversation tests, with distinct process lifetimes. */
class FakeAgentClient extends EventEmitter implements CodexConnection {
  readonly homeDir: string;
  refreshTokens?: CodexConnection["refreshTokens"];
  login?: { type: string; accessToken?: string; chatgptAccountId?: string };
  closed = false;
  constructor(private owner: FakeCodex, private id: string) {
    super();
    this.homeDir = join(owner.homeDir, "..", "agents", id, "home");
    mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
  }
  async start() { assert.ok(!this.closed); }
  async setAccessToken(token?: string) { assert.equal(token, this.owner.accessToken); }
  async request<T>(method: string, params?: any): Promise<T> {
    assert.ok(!this.closed, "retired Agent process received a request");
    if (method === "account/login/start") {
      this.login = params;
      return { type: params.type } as T;
    }
    return this.owner.request<T>(method, params);
  }
  async close() {
    this.closed = true;
    const root = join(this.homeDir, "..");
    for (const [threadId, cwd] of this.owner.threadDirectories)
      if (cwd === root || cwd?.startsWith(root + "/")) this.owner.loadedThreads.delete(threadId);
    if (this.owner.workers.get(this.id) === this) this.owner.workers.delete(this.id);
  }
}
class FakeAuthentication extends EventEmitter implements ChatGptAuthentication {
  token?: string;
  revision = 0;
  beforeCommit?: (reason: "login" | "logout") => Promise<void | (() => void)>;
  state?: { status: string; loginId?: string; authUrl?: string; redirectUri?: string; prompt?: string };
  status() { return this.token ? { type: "chatgpt" as const, email: "fixture@example.org", subject: "subject", clientId: "client", auth_method: "siwc" as const } : null; }
  registrations() { return this.token ? [{id: "saved-account", email: "fixture@example.org", active: true}] : []; }
  version() { return String(this.revision); }
  async accessToken() { return this.token; }
  sanitizeError(error: unknown) { return error instanceof Error ? error.message : String(error); }
  async begin() {
    this.state = { status: "pending", loginId: "login-1", authUrl: "https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client", redirectUri: "http://127.0.0.1:1455/auth/callback", prompt: "callback_url" };
    return { type: "chatgpt" as const, loginId: "login-1", authUrl: this.state.authUrl!, redirectUri: this.state.redirectUri! };
  }
  async submit(loginId: string, callbackUrl: string) {
    assert.equal(loginId, "login-1"); assert.match(callbackUrl, /auth\/callback/);
    const release = await this.beforeCommit?.("login");
    try { this.token = "fixture-siwc-access-token"; this.revision++; this.state = {status: "complete", loginId}; this.emit("changed", "login"); }
    finally { release?.(); }
  }
  loginStatus() { return this.state; }
  async logout() {
    const release = await this.beforeCommit?.("logout");
    try { this.token = undefined; this.revision++; this.emit("changed", "logout"); return {revocationConfirmed: true}; }
    finally { release?.(); }
  }
  async cancel() { if (this.state?.status === "pending") this.state = {...this.state, status: "cancelled"}; }
  async close() { await this.cancel(); }
}
const defaults = { model: "codex-model", thinking_level: "ultra" };
const generatedPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
function fixture(options: { turnTimeoutMs?: number; interruptTimeoutMs?: number; loginTimeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "family-codex-actor-"));
  const store = new Store(dir);
  const owner = store.addPerson("@owner:test", "Owner");
  for (const id of ["a", "b", "c"]) store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES(?,?,?,?)")
    .run(id, owner.id, `@${id}:test`, id);
  const client = new FakeCodex(dir), authentication = new FakeAuthentication(), runtime = new CodexActor(store, {
    client, authentication, agentClient: (id) => client.createWorker(id), ...options,
  });
  authentication.beforeCommit = (reason) => (runtime as any).beforeCredentialCommit(reason);
  return { dir, store, client, authentication, runtime, async close() { await runtime.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
async function waitFor(condition: () => boolean) {
  for (let count = 0; count < 100; count++) { if (condition()) return; await delay(1); }
  assert.fail("Expected protocol request did not arrive.");
}

async function nativeAgents(t: test.TestContext, options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options);
  t.after(() => f.close());
  writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", tokens: { access_token: f.client.token, refresh_token: "owner-only-refresh" },
  }));
  await f.runtime.selectAuthMethod({ method: "codex", version: (await f.runtime.account()).version });
  await Promise.all(["a", "b"].map((id) => f.runtime.initializeAgent({ id }, defaults)));
  for (const worker of f.client.workers.values()) {
    assert.equal(worker.login?.type, "chatgptAuthTokens");
    assert.equal(worker.login.accessToken, f.client.token);
    assert.doesNotMatch(JSON.stringify(worker.login), /refresh|owner-only/);
  }
  const expired = { reason: "unauthorized" as const, previousAccountId: f.client.workspace };
  return { ...f, a: f.client.workers.get("a")!, b: f.client.workers.get("b")!, expired };
}

test("a concurrent token read and two 401s use one renewal and a retired handler loses access", async (t) => {
  const { client, runtime, a, b, expired } = await nativeAgents(t);
  const read = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const original = client.request.bind(client);
  let renewals = 0;
  client.request = async <T>(method: string, params?: any) => {
    if (method === "getAuthStatus") {
      if (params.refreshToken) client.token = "replacement-" + ++renewals;
      else { read.resolve(); await resume.promise; }
    }
    return original<T>(method, params);
  };
  const coldStart = runtime.initializeAgent({ id: "c" }, defaults);
  await read.promise;
  const first = a.refreshTokens!(expired), second = b.refreshTokens!(expired);
  resume.resolve();
  const [one, two] = await Promise.all([first, second, coldStart]);
  assert.equal(renewals, 1);
  assert.equal(one.accessToken, "replacement-1");
  assert.deepEqual(one, two);
  assert.deepEqual(await client.workers.get("c")!.refreshTokens!(expired), one);
  const stale = a.refreshTokens!;
  await runtime.stopAgent("a");
  await assert.rejects(stale(expired), /could not be renewed/);
  assert.equal(renewals, 1);
  assert.equal(b.closed, false);
});

test("a retiring login drains an in-flight renewal without releasing new credentials to old workers", async (t) => {
  const { client, runtime, a, b, expired } = await nativeAgents(t);
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const original = client.request.bind(client);
  client.request = async <T>(method: string, params?: any) => {
    if (method === "getAuthStatus" && params.refreshToken) {
      started.resolve();
      await resume.promise;
      client.token = "rotated-before-logout";
    }
    return original<T>(method, params);
  };
  const version = (await runtime.account()).version;
  const stale = assert.rejects(a.refreshTokens!(expired), /could not be renewed/);
  await started.promise;
  const logout = runtime.logout(version);
  await waitFor(() => a.closed && b.closed);
  assert.equal(client.calls.some(({ method }) => method === "account/logout"), false);
  resume.resolve();
  await Promise.all([stale, logout]);
  assert.equal(a.refreshTokens, undefined);
  assert.equal(b.refreshTokens, undefined);
  assert.equal((await runtime.account()).authenticated, false);
  assert.equal(client.calls.filter(({ method }) => method === "account/logout").length, 1);
});

test("shutdown snapshots a rotation already in progress before closing the login owner", async (t) => {
  const { client, runtime, store, a, expired } = await nativeAgents(t);
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const original = client.request.bind(client);
  const before = client.closes;
  client.request = async <T>(method: string, params?: any) => {
    if (method === "getAuthStatus" && params.refreshToken) {
      started.resolve();
      await resume.promise;
      writeFileSync(join(client.homeDir, "auth.json"), JSON.stringify({
        auth_mode: "chatgpt", tokens: { access_token: "rotated-on-shutdown" },
      }));
    }
    return original<T>(method, params);
  };
  const stale = assert.rejects(a.refreshTokens!(expired), /could not be renewed/);
  await started.promise;
  const shutdown = runtime.deactivate();
  await waitFor(() => a.closed);
  const during = client.closes;
  resume.resolve();
  await Promise.all([stale, shutdown]);
  assert.equal(during, before);
  assert.ok(client.closes > before);
  assert.match(store.codex.credential("codex")!.toString(), /rotated-on-shutdown/);
});

test("only the authenticated workspace and user may renew a live worker", async (t) => {
  const { client, a, b, expired } = await nativeAgents(t);
  await assert.rejects(a.refreshTokens!({ ...expired, previousAccountId: "foreign" }), /could not be renewed/);
  assert.equal(a.closed, true);
  client.userId = "someone-else";
  await assert.rejects(b.refreshTokens!(expired), /could not be renewed/);
  assert.equal(b.closed, true);
  assert.equal(client.calls.some(({ method, params }) => method === "getAuthStatus" && params.refreshToken), false);
});

test("a failed renewal and Stop share one interrupt until the matching turn ends", async (t) => {
  const { client, runtime, a, expired } = await nativeAgents(t);
  const request = client.request.bind(client);
  let interrupts = 0;
  client.request = async <T>(method: string, params?: any) => {
    if (method !== "turn/interrupt") return request<T>(method, params);
    interrupts++;
    return {} as T;
  };
  const rejected = assert.rejects(runtime.run({ id: "a" }, defaults, "Start"), /could not be renewed/);
  await waitFor(() => client.turnCounter === 1);
  await assert.rejects(a.refreshTokens!({ ...expired, previousAccountId: "foreign" }), /could not be renewed/);
  await rejected;
  const stopping = runtime.stopAgent("a");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(a.closed, false);
  client.complete("thread-1", "turn-1", "", "interrupted");
  await stopping;
  assert.equal(interrupts, 1);
  assert.equal(a.closed, true);
});

test("a disconnected worker cannot be resurrected when an owner token read returns", async (t) => {
  const { client, runtime } = await nativeAgents(t);
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const original = client.request.bind(client);
  client.request = async <T>(method: string, params?: any) => {
    if (method === "getAuthStatus") { started.resolve(); await resume.promise; }
    return original<T>(method, params);
  };
  const failed = assert.rejects(runtime.run({ id: "c" }, defaults, "No retry"), /could not be renewed/);
  await started.promise;
  const worker = client.workers.get("c")!;
  worker.emit("disconnect");
  resume.resolve();
  await failed;
  assert.equal(worker.closed, true);
  assert.equal(worker.login, undefined);
  assert.equal(client.turnCounter, 0);
});

test("native generated images survive early completion and are delivered once per item", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, turnId) => {
      const item = { type: "imageGeneration", id: "generated-1", status: "completed", result: generatedPng, revisedPrompt: null, generationId: null, failure: null };
      f.client.notify("item/completed", { threadId: params.threadId, turnId, item });
      f.client.notify("item/completed", { threadId: params.threadId, turnId, item });
      f.client.notify("turn/completed", { threadId: params.threadId, turn: { id: turnId, status: "completed", items: [item] } });
    };
    const reply = await f.runtime.run({ id: "a" }, defaults, "Draw a small image.");
    assert.ok(reply.attachments);
    assert.equal(reply.attachments.length, 1);
    assert.equal(reply.attachments[0].data, generatedPng);
    assert.equal(reply.attachments[0].mimeType, "image/png");
  } finally { await f.close(); }
});

test("generated image events obey active turn ownership, cancellation, and SIWC availability", async () => {
  const f = fixture();
  try {
    const a = f.runtime.run({ id: "a" }, defaults, "Draw A.");
    const b = f.runtime.run({ id: "b" }, defaults, "Draw B.");
    await waitFor(() => f.client.calls.filter((call) => call.method === "turn/start").length === 2);
    const calls = f.client.calls.filter((call) => call.method === "turn/start");
    const image = { type: "imageGeneration", id: "generated", status: "completed", result: generatedPng };
    f.client.notify("item/completed", { threadId: calls[0].params.threadId, turnId: "turn-2", item: image });
    f.client.notify("item/completed", { threadId: calls[1].params.threadId, turnId: "turn-2", item: image });
    await f.runtime.stopAgent("b");
    await assert.rejects(b, /cancelled/);
    f.client.notify("item/completed", { threadId: calls[1].params.threadId, turnId: "turn-2", item: image });
    f.client.complete(calls[0].params.threadId, "turn-1", "No image for A.");
    assert.equal((await a).attachments, undefined);
    const account = await f.runtime.account();
    await f.runtime.login({ type: "chatgpt", version: account.version });
    await f.runtime.submitLogin({ version: (await f.runtime.account()).version, loginId: "login-1", callbackUrl: "http://127.0.0.1:1455/auth/callback" });
    f.client.onTurn = (params, turnId) => {
      f.client.notify("item/completed", { threadId: params.threadId, turnId, item: image });
      f.client.complete(params.threadId, turnId, "The selected connection has no native image generation.");
    };
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "Draw again.")).attachments, undefined);
  } finally { await f.close(); }
});

test("invalid generated bytes and untrusted artifact paths never become outbound images", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, turnId) => {
      for (const item of [
        { type: "imageGeneration", id: "invalid", status: "completed", result: Buffer.from("private text").toString("base64") },
        { type: "imageGeneration", id: "private-path", status: "completed", fileId: "file", savedPath: join(f.client.homeDir, "auth.json") },
      ]) f.client.notify("item/completed", { threadId: params.threadId, turnId, item });
      f.client.complete(params.threadId, turnId, "Finished.");
    };
    const reply = await f.runtime.run({ id: "a" }, defaults, "Draw something.");
    assert.equal(reply.attachments, undefined);
    assert.match(reply.text, /could not be delivered/);
    assert.doesNotMatch(reply.text, /auth.json|fixture-original-key/);
  } finally { await f.close(); }
});

test("a reply bounds generated-image count without dropping earlier valid images", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, turnId) => {
      for (let index = 0; index < 5; index++) f.client.notify("item/completed", {
        threadId: params.threadId, turnId,
        item: { type: "imageGeneration", id: `image-${index}`, status: "completed", result: generatedPng },
      });
      f.client.complete(params.threadId, turnId, "Generated images.");
    };
    const reply = await f.runtime.run({ id: "a" }, defaults, "Create several images.");
    assert.equal(reply.attachments?.length, 4);
    assert.match(reply.text, /could not be delivered/);
  } finally { await f.close(); }
});

test("Codex models and reasoning levels use native metadata", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.runtime.models(), [{ id: "codex-model", name: "Codex Model", thinking_levels: ["low", "ultra"], input_modalities: ["text", "image"], available: true }]);
    assert.deepEqual(await f.runtime.selection({ ...defaults, thinking_level: "max" }), { thinking_level: "low", thinking_levels: ["low", "ultra"] });
    await assert.rejects(f.runtime.validate({ ...defaults, model: "invented" }), /available Codex model/);
    f.client.authenticated = false;
    await assert.rejects(f.runtime.validate(defaults), /authentication/);
  } finally { await f.close(); }
});

test("voice input requires current model support and goes inline with a caption or a spoken request", async () => {
  const f = fixture();
  const voice = { data: "T2dnUw==", mimeType: "audio/ogg" };
  try {
    await assert.rejects(f.runtime.run({ id: "a" }, defaults, "Do not run this caption alone", [voice]), /does not support audio input/);
    assert.equal(f.client.calls.some(({ method }) => method === "thread/start" || method === "turn/start"), false);
    f.client.inputModalities.push("audio");
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Answer");
    await f.runtime.run({ id: "a" }, defaults, "", [voice]);
    await f.runtime.run({ id: "a" }, defaults, "Which language is this?", [voice]);
    const turns = f.client.calls.filter(({ method }) => method === "turn/start").map(({ params }) => params);
    assert.equal(turns.length, 2);
    assert.equal(turns[0].threadId, turns[1].threadId);
    assert.deepEqual(turns[0].input.map((item: any) => item.type), ["audio"]);
    assert.deepEqual(turns[1].input.map((item: any) => item.type), ["text", "audio"]);
    assert.equal(turns[1].input[0].text, "Which language is this?");
    for (const turn of turns) {
      assert.equal(turn.permissions, "family_agent");
      assert.deepEqual(turn.input.at(-1), { type: "audio", url: "data:audio/ogg;base64,T2dnUw==" });
    }
    assert.equal(f.runtime.sanitizeError("Invalid data:audio/ogg;base64,T2dnUw=="), "Invalid [private media]");
  } finally { await f.close(); }
});

test("early streaming completion returns final text only and preserves image input and citations", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, id) => {
      f.client.notify("item/agentMessage/delta", { threadId: params.threadId, turnId: id, itemId: "answer", delta: "partial" });
      f.client.notify("item/completed", { threadId: params.threadId, turnId: id, item: { type: "reasoning", id: "private", summary: ["secret"] } });
      f.client.notify("item/completed", { threadId: params.threadId, turnId: id, item: { type: "agentMessage", id: "commentary", text: "Internal progress", phase: "commentary" } });
      f.client.complete(params.threadId, id, "Final [source](https://example.org)");
    };
    const reply = await f.runtime.run({ id: "a", instructions: "Agent A only" }, defaults, "What is this?", [{ data: "aGVsbG8=", mimeType: "image/png" }]);
    assert.equal(reply.text, "Final [source](https://example.org)");
    assert.equal(reply.attachments, undefined);
    const turn = f.client.calls.find((call) => call.method === "turn/start")!.params;
    assert.deepEqual(turn.input[1], { type: "image", url: "data:image/png;base64,aGVsbG8=" });
    assert.equal(turn.input[0].text, "What is this?");
    assert.deepEqual(Object.keys(turn.additionalContext).sort(), ["family_agent_clock", "family_agent_instructions"]);
    assert.equal(turn.permissions, "family_agent");
    assert.equal(turn.sandboxPolicy, undefined);
    assert.deepEqual(turn.runtimeWorkspaceRoots, []);
    const local = [{ environmentId: "local", cwd: join(f.dir, "codex", "agents", "a"), runtimeWorkspaceRoots: [] }];
    assert.deepEqual(turn.environments, local);
    assert.equal(turn.cwd, undefined);
    const start = f.client.calls.find((call) => call.method === "thread/start")!.params;
    assert.equal(start.developerInstructions, undefined);
    assert.equal(start.baseInstructions, undefined);
    assert.equal(turn.additionalContext.family_agent_instructions.kind, "application");
    assert.equal(turn.additionalContext.family_agent_instructions.value, "Agent A only");
    assert.equal(start.config.web_search, "live");
    assert.equal(start.approvalPolicy, "on-request");
    assert.equal(start.permissions, "family_agent");
    assert.deepEqual(start.runtimeWorkspaceRoots, []);
    assert.deepEqual(start.environments, local);
    assert.equal(start.config.permissions, undefined);
    assert.equal(start.cwd, join(f.dir, "codex", "agents", "a"));
    assert.equal(existsSync(join(start.cwd, "workspace")), false);
    assert.equal(start.config.features, undefined);
    assert.equal(statSync(start.cwd).mode & 0o777, 0o700);
    assert.equal(start.dynamicTools, undefined);
    assert.equal(existsSync(join(start.cwd, "thread.json")), false);
    assert.deepEqual(f.store.codex.thread({ id: "a" }), { threadId: "thread-1", submitted: true });
  } finally { await f.close(); }
});

test("private Codex paths are omitted from replies and diagnostics", async () => {
  const f = fixture();
  try {
    const cwd = join(f.dir, "codex", "agents", "a");
    f.client.onTurn = ({ threadId }, turnId) =>
      f.client.complete(threadId, turnId, `Saved \`${cwd}/note.txt\` and sandbox:${cwd}/copy.txt [source](https://example.org)`);
    const reply = await f.runtime.run({ id: "a" }, defaults, "Summarize my notes.");
    assert.equal(reply.text, "Saved `[private path]` and [private path] [source](https://example.org)");
    assert.equal(f.runtime.sanitizeError(`Failed to read file://${f.client.homeDir}/auth.json`), "Failed to read [private path]");
  } finally { await f.close(); }
});

test("private state directories and thread mappings cannot alias another owner", async () => {
  const f = fixture();
  try {
    const agents = join(f.dir, "codex", "agents");
    const a = join(agents, "a"), b = join(agents, "b");
    await f.runtime.initializeAgent({ id: "a" }, defaults);
    await f.runtime.initializeAgent({ id: "b" }, defaults);
    const target = join(b, "private.txt");
    const foreign = JSON.stringify({ version: 1, threadId: "other-owner", submitted: true });
    writeFileSync(target, foreign);
    symlinkSync(b, join(agents, "alias"));
    symlinkSync(b, join(a, "threads"));
    await assert.rejects(f.runtime.run({ id: "alias" }, defaults, "Linked Agent"), /unsafe/);
    await assert.rejects(f.runtime.run({ id: "a", conversationId: "a".repeat(64) }, defaults, "Linked threads"), /unsafe/);
    for (const link of [symlinkSync, linkSync]) {
      link(target, join(a, "thread.json"));
      await f.runtime.initializeAgent({ id: "a" }, defaults);
      assert.equal(f.store.codex.thread({ id: "a" }), undefined);
      assert.equal(f.client.calls.some(({ method }) => method === "thread/read"), false);
      unlinkSync(join(a, "thread.json"));
    }
    assert.equal(f.client.turnCounter, 0);
    await f.runtime.stopAgent("a");
    await f.runtime.stopAgent("alias");
    await f.runtime.stopAgent("unused");
    assert.equal(existsSync(join(agents, "unused")), false);
    assert.equal(f.client.loadedThreads.size, 0);
    assert.equal(readFileSync(target, "utf8"), foreign);
  } finally { await f.close(); }
});

test("one private memory thread per Agent carries no prompt, tools, task or Matrix context", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const main = { id: "a", instructions: "Private preferences" };
  const topic = { ...main, conversationId: "1".repeat(64), initialContext: "Private root" };
  const background = { id: main.id, conversationId: memoryConversationId };
  const trigger = (id = main.id) => f.runtime.triggerMemory(id, defaults, new AbortController().signal);
  f.client.onTurn = ({ threadId }, turnId) => f.client.complete(threadId, turnId, "Ignored");
  await f.runtime.initializeAgent(main, defaults);
  assert.equal(f.store.db.prepare("SELECT 1 FROM actor_messages WHERE actor='codex'").get(), undefined);
  await f.runtime.run(main, defaults, "Question");
  await f.runtime.run(topic, defaults, "Follow up");
  const original = f.store.codex.thread(main)!.threadId, reply = f.store.codex.thread(topic)!.threadId;
  assert.equal(f.store.codex.thread(background), undefined);
  assert.equal(await trigger(), undefined);
  const helper = f.store.codex.thread(background)!.threadId;
  assert.deepEqual(f.client.loadedThreads, new Set([original, reply, helper]));
  await f.runtime.run({ ...main, taskSource: "owner" }, defaults, "Task");
  await f.runtime.run({ ...topic, taskSource: "owner" }, defaults, "Thread task");
  await trigger();
  assert.deepEqual(f.client.loadedThreads, new Set([original, reply, helper]));
  await f.runtime.stopAgent(main.id);
  await f.runtime.initializeAgent(main, defaults);
  assert.deepEqual([...f.client.loadedThreads], [original]);
  await trigger();
  await f.runtime.run(main, defaults, "Same timeline");
  assert.equal(f.store.codex.thread(background)!.threadId, helper);
  assert.equal(f.store.codex.thread(main)!.threadId, original);
  assert.equal(f.store.codex.thread(topic)!.threadId, reply);
  const turns = f.client.calls.filter(({ method }) => method === "turn/start").map(({ params }) => params);
  assert.deepEqual(turns.map((p) => p.threadId), [original, reply, helper, original, reply, helper, helper, original]);
  for (const params of turns.filter((p) => p.threadId === helper)) {
    assert.deepEqual(params.input, [{ type: "text", text: "", text_elements: [] }]);
    assert.ok(!("additionalContext" in params) && !("outputSchema" in params));
    assert.equal(params.permissions, "family_agent");
    assert.deepEqual(params.runtimeWorkspaceRoots, []);
    assert.deepEqual(params.environments, [{ environmentId: "local", cwd: f.client.threadDirectories.get(helper), runtimeWorkspaceRoots: [] }]);
  }
  const opens = f.client.calls.filter(({ method, params }) =>
    method.startsWith("thread/") && params.cwd === f.client.threadDirectories.get(helper));
  assert.deepEqual(opens.map(({ method }) => method), ["thread/start", "thread/resume"]);
  assert.equal(opens[0].params.ephemeral, false);
  for (const { params } of opens) {
    assert.ok(!("developerInstructions" in params) && !("baseInstructions" in params) && !("dynamicTools" in params));
    assert.equal(params.permissions, "family_agent");
    assert.equal(params.approvalPolicy, "on-request");
    assert.deepEqual(params.runtimeWorkspaceRoots, []);
    assert.equal(params.config.web_search, "disabled");
    assert.equal(params.config.mcp_servers.family_app.enabled, false);
    assert.equal(params.config.features.memories, true);
    assert.equal(params.config.features.multi_agent_v2, false);
    assert.equal(params.config.agents.enabled, false);
    assert.equal(params.config.features.image_generation, false);
    assert.deepEqual(params.config.memories, {
      generate_memories: false, use_memories: false, dedicated_tools: false, min_rollout_idle_hours: 1,
    });
  }
  assert.ok(!f.client.calls.some(({ method }) => method === "memory/status" || method === "thread/memory/read"));
  await assert.rejects(f.runtime.run(background, defaults, "Do not route here"), /Invalid conversation/);
  await trigger("b");
  assert.notEqual(f.store.codex.thread({ ...background, id: "b" })!.threadId, helper);
  assert.equal(f.store.codex.thread({ id: "b" }), undefined);
  assert.equal(f.store.outbox("a").length, 0);
});

test("interrupting a memory trigger releases only the background turn before the next message", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const controller = new AbortController();
  const pending = f.runtime.triggerMemory("a", defaults, controller.signal);
  await waitFor(() => f.client.turnCounter === 1);
  const next = f.runtime.run({ id: "a" }, defaults, "New message");
  f.client.onTurn = ({ threadId }, turnId) => f.client.complete(threadId, turnId, "Owner reply");
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal((await next).text, "Owner reply");
  assert.deepEqual(f.client.calls.filter(({ method }) => method === "turn/interrupt").map(({ params }) => params),
    [{ threadId: "thread-1", turnId: "turn-1" }]);
  assert.equal(f.store.codex.thread({ id: "a" })!.threadId, "thread-2");
  await assert.rejects(f.runtime.triggerMemory("a", defaults, controller.signal));
  assert.equal(f.client.turnCounter, 2);
});

test("an unconfirmed background interrupt retires only that Agent before resuming its main thread", async (t) => {
  const f = fixture({ interruptTimeoutMs: 25 });
  t.after(() => f.close());
  const main = { id: "a" };
  f.client.onTurn = ({ threadId, input }, id) => {
    if (input[0].text) f.client.complete(threadId, id, "Answered");
  };
  await f.runtime.run(main, defaults, "Original");
  await f.runtime.run({ id: "b" }, defaults, "Sibling");
  const original = f.store.codex.thread(main);
  const a = f.client.workers.get("a")!, b = f.client.workers.get("b")!;
  const request = a.request.bind(a);
  a.request = async <T>(method: string, params?: unknown) => {
    if (method === "turn/interrupt") throw new Error("Lost acknowledgement.");
    return request<T>(method, params);
  };
  const controller = new AbortController();
  const pending = f.runtime.triggerMemory(main.id, defaults, controller.signal);
  await waitFor(() => f.client.turnCounter === 3);
  controller.abort();
  await assert.rejects(pending, /not confirmed/);
  assert.ok(a.closed);
  assert.ok(!b.closed);
  assert.equal((await f.runtime.run(main, defaults, "Still here?")).text, "Answered");
  assert.deepEqual(f.store.codex.thread(main), original);
  assert.equal(f.client.turnCounter, 4);
});

test("a failed memory alarm write does not replace a completed reply or task decision", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const warnings = t.mock.method(console, "warn", () => {});
  f.store.db.exec(`CREATE TRIGGER reject_memory BEFORE INSERT ON actor_messages WHEN NEW.actor='codex'
    BEGIN SELECT RAISE(ABORT, 'sensitive diagnostic'); END`);
  f.client.onTurn = ({ threadId, outputSchema }, id) => f.client.complete(threadId, id, outputSchema ? "Decision" : "Answer");
  assert.equal((await f.runtime.run({ id: "a" }, defaults, "Owner")).text, "Answer");
  assert.equal((await f.runtime.run({ id: "a", taskSource: "owner" }, defaults, "Task")).text, "Decision");
  assert.equal(warnings.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map((call) => call.arguments)), /sensitive diagnostic/);
  assert.equal(f.store.db.isTransaction, false);
});

test("panel memory reads only the requested worker and its verified live session", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  await assert.rejects(f.runtime.memory("a"), /unavailable/);
  assert.equal(f.client.workers.size, 0);
  await f.runtime.initializeAgent({ id: "a" }, defaults);
  const worker = f.client.workers.get("a")!;
  const original = worker.request.bind(worker);
  const reads: unknown[] = [];
  let status: unknown = { v2ConsolidatedThreads: 0, v2Ready: true };
  const template = "v1\n\n## User Profile\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n";
  let summary: unknown = template;
  worker.request = async <T>(method: string, params: unknown) => {
    if (method === "memory/status") {
      reads.push(params);
      if (status instanceof Error) throw status;
      return status as T;
    }
    if (method === "thread/memory/read") {
      reads.push(params);
      return { summary, private: "PRIVATE" } as T;
    }
    return original<T>(method, params);
  };
  assert.deepEqual(await f.runtime.memory("a"), { consolidated_sessions: 0, summary: null });
  assert.deepEqual(reads.splice(0), [{}]);
  assert.equal(f.store.codex.thread({ id: "a" }), undefined);
  f.client.onTurn = (params, turnId) => f.client.complete(params.threadId, turnId, "OK");
  for (const agent of [{ id: "a" }, { id: "a", conversationId: "f".repeat(64) }, { id: "b" }])
    await f.runtime.run(agent, defaults, "Hello");
  const main = f.store.codex.thread({ id: "a" })!;
  const calls = f.client.calls.length;
  assert.deepEqual(await f.runtime.memory("a"), { consolidated_sessions: 0, summary: [] });
  assert.deepEqual(reads.splice(0), [{}, { threadId: main.threadId }]);
  status = { v2ConsolidatedThreads: 7, v2Ready: false, private: "PRIVATE" };
  summary = template.replace("## General Tips",
    "Prefers metric units.\n- client_secret: PRIVATE\n- rollout_summaries/PRIVATE.md\n## General Tips\nfixture-original-key " + worker.homeDir)
    + "### PRIVATE\n- rollout_summaries/PRIVATE.md — private task details; thread_id=PRIVATE\n## User Profile\nPRIVATE";
  const visible = [{ title: "User preferences", text: "Prefers metric units." },
    { title: "General Tips", text: "[redacted] [private path]" }];
  assert.deepEqual(await f.runtime.memory("a"), { consolidated_sessions: 7, summary: visible });
  status = new Error("PRIVATE");
  assert.deepEqual(await f.runtime.memory("a"), { consolidated_sessions: null, summary: visible });
  status = { v2ConsolidatedThreads: -2 };
  summary = { arbitrary: "PRIVATE" };
  await assert.rejects(f.runtime.memory("a"), /unavailable/);
  assert.equal(f.client.calls.length, calls, "no login, turn, other worker or additional RPC");
  assert.deepEqual(f.store.codex.thread({ id: "a" }), main);
  assert.equal(f.store.agent("a").instructions, "");
  status = { v2ConsolidatedThreads: 2 };
  summary = "## User Profile\nPRIVATE";
  const pending = f.runtime.memory("a");
  f.store.codex.saveThread({ id: "a" }, "replacement", true);
  await assert.rejects(pending, /unavailable/);
});

test("a stopped worker cannot return a late memory summary or restart itself", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "OK");
  await f.runtime.run({ id: "a" }, defaults, "Hello");
  const worker = f.client.workers.get("a")!;
  const delayed = Promise.withResolvers<{ summary: string }>();
  worker.request = async <T>(method: string) => (method === "memory/status"
    ? { v2ConsolidatedThreads: 1 } : await delayed.promise) as T;
  const reading = assert.rejects(f.runtime.memory("a"), /unavailable/);
  await f.runtime.stopAgent("a");
  delayed.resolve({ summary: "## User Profile\nPRIVATE" });
  await reading;
  assert.equal(f.client.workers.size, 0);
});

test("an Agent never accepts another home, linked memory or a worker credential file", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  await f.runtime.initializeAgent({ id: "a" }, defaults);
  const home = f.client.workers.get("a")!.homeDir;
  const other = join(f.dir, "codex", "agents", "b");
  mkdirSync(other);
  symlinkSync(home, join(other, "home"));
  const run = (id: string) => f.runtime.run({ id }, defaults, "Use memory");
  await assert.rejects(run("b"), /unsafe/);
  assert.equal(f.client.workers.has("b"), false);

  const memories = join(home, "memories_v2");
  symlinkSync(other, memories);
  await assert.rejects(run("a"), /unsafe/);
  unlinkSync(memories);
  mkdirSync(memories);
  const foreign = join(other, "memory_summary.md");
  writeFileSync(foreign, "An unrelated preference.");
  for (const link of [symlinkSync, linkSync]) {
    const path = join(memories, "memory_summary.md");
    link(foreign, path);
    await assert.rejects(run("a"), /unsafe/);
    await assert.rejects(f.runtime.memory("a"), /unavailable/);
    assert.ok(!f.client.calls.some(({ method }) => method === "memory/status"));
    unlinkSync(path);
  }
  writeFileSync(join(home, "auth.json"), "untrusted credential");
  await assert.rejects(run("a"), /unsafe/);
  assert.equal(f.client.turnCounter, 0);
});

test("Codex must confirm the conversation, empty roots and profile before a turn or saved mapping", async () => {
  const f = fixture();
  try {
    const request = f.client.request.bind(f.client);
    for (const override of [
      { cwd: f.dir }, { runtimeWorkspaceRoots: [f.client.homeDir] }, { runtimeWorkspaceRoots: undefined }, { runtimeWorkspaceRoots: "" },
      { activePermissionProfile: null }, { approvalPolicy: "never" },
    ]) {
      f.client.request = async <T>(method: string, params: any) => {
        const result = await request<T>(method, params);
        return method === "thread/start" ? { ...result, ...override } : result;
      };
      await assert.rejects(f.runtime.run({ id: "a" }, defaults, "Try"), /confirm the conversation permissions/);
    }
    assert.equal(f.client.turnCounter, 0);
    assert.equal(f.store.codex.thread({ id: "a" }), undefined);
  } finally { await f.close(); }
});

test("cold recovery rejects a copied thread mapping before resuming another owner's history", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Private reply");
    await f.runtime.run({ id: "a" }, defaults, "Private message");
    await f.runtime.initializeAgent({ id: "b" }, defaults);
    await f.runtime.deactivate();
    assert.throws(() => f.store.codex.saveThread({ id: "b" }, "thread-1", true), /UNIQUE/);
    f.store.db.exec("UPDATE codex_threads SET agent_id='b' WHERE agent_id='a'");
    await assert.rejects(f.runtime.run({ id: "b" }, defaults, "New message"), /does not belong/);
    assert.equal(f.client.turnCounter, 1);
    assert.equal(f.client.calls.some(({ method }) => method === "thread/resume"), false);
  } finally { await f.close(); }
});

test("an older thread needs no scratch directory and cannot be reassigned to another Agent", async () => {
  const f = fixture();
  try {
    const dir = join(f.dir, "codex", "agents", "a");
    await f.runtime.initializeAgent({ id: "a" }, defaults);
    f.store.codex.saveThread({ id: "a" }, "previous", true);
    f.client.threadDirectories.set("previous", join(dir, "..", "b", "workspace"));
    await assert.rejects(f.runtime.initializeAgent({ id: "a" }, defaults), /does not belong/);
    f.client.threadDirectories.set("previous", join(dir, "workspace"));
    await f.runtime.initializeAgent({ id: "a" }, defaults);
    assert.equal(existsSync(join(dir, "workspace")), false);
    assert.equal(f.client.threadDirectories.get("previous"), dir);
    assert.equal(f.client.turnCounter, 0);
  } finally { await f.close(); }
});

test("fork migration rejects foreign, mapped and cyclic ancestors before copying history", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const agent = { id: "a" };
  const dir = join(f.dir, "codex", "agents", agent.id);
  f.store.codex.saveThread(agent, "leaf", true);
  f.store.codex.saveThread({ id: "b" }, "mapped", true);
  f.store.codex.markSharedThreads();
  const request = f.client.request.bind(f.client);
  let base = "foreign";
  f.client.request = async <T>(method: string, params?: any) => {
    if (method !== "thread/read") return request<T>(method, params);
    const id = params.threadId;
    assert.notEqual(id, "mapped");
    return { thread: {
      id, parentThreadId: null, cwd: id === "foreign" ? join(dir, "..", "b") : dir,
      historyMode: "paginated", forkedFromId: id === "leaf" ? base : "leaf",
    } } as T;
  };
  await assert.rejects(f.runtime.initializeAgent(agent, defaults), /does not belong/);
  for (base of ["mapped", "cycle"]) {
    await assert.rejects(f.runtime.initializeAgent(agent, defaults), /conflicts with a conversation/);
    assert.equal(f.store.codex.sharedThread(agent), "leaf");
  }
  assert.equal(existsSync(join(dir, "home", "sessions")), false);
  assert.equal(f.client.turnCounter, 0);
});

test("every turn carries a complete Agent profile, even an unchanged or cleared one on the same live thread", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Reply");
    const profile = ["Original preference", "New preference", "New preference", "", "On the wake", "After the wake"];
    for (const [index, instructions] of profile.entries()) {
      await f.runtime.run({ id: "a", instructions, taskSource: index === 4 ? "owner" : undefined }, defaults, "Request " + index);
      if (index === 3) assert.equal(f.client.calls.filter((call) => call.method === "thread/resume").length, 0);
    }
    const turns = f.client.calls.filter((call) => call.method === "turn/start");
    assert.deepEqual(turns.map((call) => call.params.threadId), profile.map(() => "thread-1"));
    assert.ok(!f.client.calls.some((call) => call.method === "thread/memory/read"));
    const threads = f.client.calls.filter((call) => ["thread/start", "thread/resume"].includes(call.method));
    assert.ok(threads.every(({ params }) => params.developerInstructions === undefined && params.baseInstructions === undefined));
    for (const [index, { params }] of turns.entries()) {
      const keys = ["family_agent_instructions"];
      if (index !== 4) keys.push("family_agent_clock");
      assert.deepEqual(Object.keys(params.additionalContext).sort(), keys.sort());
      assert.deepEqual(params.additionalContext.family_agent_instructions, { kind: "application", value: profile[index] });
      assert.equal(params.input[0].text, "Request " + index);
      assert.equal(!!params.outputSchema, index === 4);
    }
  } finally { await f.close(); }
});

test("persistent Codex threads resume after deactivation and never silently replace missing history", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "First reply");
    await f.runtime.run({ id: "a", instructions: "First" }, defaults, "First message");
    await f.runtime.deactivate();
    await f.runtime.initializeAgent({ id: "a", instructions: "Updated" }, defaults);
    const resume = f.client.calls.find((call) => call.method === "thread/resume")!.params;
    assert.equal(resume.threadId, "thread-1");
    assert.deepEqual(resume.runtimeWorkspaceRoots, []);
    assert.equal(resume.config.permissions, undefined);
    assert.equal(resume.excludeTurns, true);
    assert.deepEqual(resume.initialTurnsPage, { limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    assert.equal(resume.developerInstructions, undefined);
    await f.runtime.run({ id: "a", instructions: "Updated" }, defaults, "Continue");
    const continued = f.client.calls.findLast((call) => call.method === "turn/start")!.params;
    assert.equal(continued.threadId, "thread-1");
    assert.match(continued.additionalContext.family_agent_instructions.value, /Updated/);
    await f.runtime.deactivate();
    f.client.rejectResume = true;
    await assert.rejects(f.runtime.initializeAgent({ id: "a" }, defaults), /unavailable/);
    assert.equal(f.client.calls.filter((call) => call.method === "thread/start").length, 1);
    assert.equal(f.store.codex.thread({ id: "a" })!.threadId, "thread-1");
  } finally { await f.close(); }
});

test("Matrix threads keep separate Codex history while the Agent's main conversation survives", async () => {
  const f = fixture();
  const main = { id: "a" };
  const budget = { ...main, conversationId: "1".repeat(64), initialContext: "Earlier root context: Budget" };
  const travel = { ...main, conversationId: "2".repeat(64), initialContext: "Earlier root context: Travel" };
  try {
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Answer");
    await f.runtime.run(main, defaults, "Main topic");
    await f.runtime.run(budget, defaults, "What about groceries?");
    await f.runtime.run(travel, defaults, "What about hotels?");
    assert.deepEqual([...f.client.loadedThreads].sort(), ["thread-1", "thread-3"]);
    await f.runtime.run(budget, defaults, "Compare with last month");
    assert.deepEqual([...f.client.loadedThreads].sort(), ["thread-1", "thread-2"]);

    await f.runtime.stopAgent(main.id);
    assert.equal(f.client.loadedThreads.size, 0);
    await f.runtime.deactivate();
    await f.runtime.initializeAgent(main, defaults);
    assert.deepEqual([...f.client.loadedThreads], ["thread-1"]);
    await f.runtime.run(travel, defaults, "Compare with flights");
    await f.runtime.run(main, defaults, "Continue main topic");
    const turns = f.client.calls.filter((call) => call.method === "turn/start");
    assert.deepEqual(turns.map(({ params }) => [params.threadId, params.input[0].text]), [
      ["thread-1", "Main topic"],
      ["thread-2", "What about groceries?"],
      ["thread-3", "What about hotels?"],
      ["thread-2", "Compare with last month"],
      ["thread-3", "Compare with flights"],
      ["thread-1", "Continue main topic"],
    ]);
    const root = (value: string) => ({ kind: "untrusted", name: "matrix_thread_root", value });
    assert.deepEqual(turns.map(({ params }) => params.additionalContext.matrix_thread_root),
      [undefined, root(budget.initialContext), root(travel.initialContext), undefined, undefined, undefined]);
    const agentDir = join(f.dir, "codex", "agents", main.id);
    assert.equal(f.store.codex.thread(main)!.threadId, "thread-1");
    for (const [conversation, nativeThread] of [[budget, "thread-2"], [travel, "thread-3"]] as const) {
      const dir = join(agentDir, "threads", conversation.conversationId);
      assert.equal(existsSync(join(dir, "thread.json")), false);
      assert.equal(f.store.codex.thread(conversation)!.threadId, nativeThread);
      assert.equal(f.client.threadDirectories.get(nativeThread), dir);
      assert.equal(existsSync(join(dir, "workspace")), false);
    }
    assert.equal(f.client.threadCounter, 3);
  } finally { await f.close(); }
});

test("stopping an Agent cancels queued Matrix threads and releases the active one before fresh work", async () => {
  const f = fixture();
  const active = { id: "a", conversationId: "1".repeat(64) };
  const sibling = { ...active, conversationId: "2".repeat(64) };
  try {
    const interrupted = assert.rejects(f.runtime.run(active, defaults, "Active topic"), /cancelled/);
    const cancelled = assert.rejects(f.runtime.run(sibling, defaults, "Previously queued topic"), /cancelled/);
    await waitFor(() => f.client.turnCounter === 1);
    assert.equal(f.client.threadCounter, 1);
    const stopping = f.runtime.stopAgent(active.id);
    const fresh = f.runtime.run(sibling, defaults, "Fresh topic after Stop");
    await Promise.all([interrupted, cancelled, stopping]);
    await waitFor(() => f.client.turnCounter === 2);
    assert.deepEqual([...f.client.loadedThreads], ["thread-2"]);
    f.client.complete("thread-2", "turn-2", "Fresh reply");
    assert.equal((await fresh).text, "Fresh reply");
    assert.deepEqual(f.client.calls.filter((call) => call.method === "turn/start")
      .map(({ params }) => params.input[0].text), ["Active topic", "Fresh topic after Stop"]);
  } finally { await f.close(); }
});

function applicationTool(client: FakeCodex) {
  const start = client.calls.find(({ method, params }) =>
    method === "thread/start" && params.config.mcp_servers?.family_app?.enabled);
  const config = start!.params.config.mcp_servers.family_app;
  return async (thread_id: string, turn_id: string) => {
    const params = { name: "task_list", arguments: {}, _meta: { "x-codex-turn-metadata": { thread_id, turn_id } } };
    const response = await fetch(config.url, { method: "POST", headers: config.http_headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) });
    return (await response.json() as any).result;
  };
}

const listTools = {
  definitions: [{ name: "task_list", description: "List tasks", inputSchema: { type: "object" } }],
  async execute() { return { text: "Current tasks" }; },
};

test("concurrent Agents isolate turns and application tool calls", async () => {
  const f = fixture();
  try {
    const a = f.runtime.run({ id: "a", tools: listTools }, defaults, "A");
    await waitFor(() => f.client.turnCounter === 1);
    const b = f.runtime.run({ id: "b" }, defaults, "B");
    await waitFor(() => f.client.turnCounter === 2);
    const turns = f.client.calls.filter((call) => call.method === "turn/start");
    const threadA = turns[0].params.threadId, threadB = turns[1].params.threadId;
    f.client.notify("item/agentMessage/delta", { threadId: threadA, turnId: "foreign-turn", itemId: "wrong", delta: "Leaked" });
    const list = applicationTool(f.client);
    assert.equal((await list(threadB, "turn-1")).isError, true);
    assert.equal((await list(threadA, "turn-2")).isError, true);
    assert.equal((await list(threadA, "turn-1")).content[0].text, "Current tasks");
    f.client.complete(threadB, "turn-2", "B answer");
    f.client.complete(threadA, "turn-1", "A answer");
    assert.deepEqual(await a, { text: "A answer" });
    assert.deepEqual(await b, { text: "B answer" });
  } finally { await f.close(); }
});

test("stopping one Agent interrupts only its turn while another Agent completes", async () => {
  const f = fixture();
  try {
    const a = f.runtime.run({ id: "a" }, defaults, "A");
    const rejected = assert.rejects(a, /cancelled/);
    const b = f.runtime.run({ id: "b" }, defaults, "B");
    await waitFor(() => f.client.turnCounter === 2);
    await f.runtime.stopAgent("a");
    await rejected;
    assert.deepEqual(f.client.calls.find((call) => call.method === "turn/interrupt")!.params, { threadId: "thread-1", turnId: "turn-1" });
    assert.equal(f.client.closes, 0);
    f.client.complete("thread-2", "turn-2", "Still running");
    assert.equal((await b).text, "Still running");
  } finally { await f.close(); }
});

test("a thread acknowledgement from a disconnected Codex process cannot start a turn on its successor", async () => {
  const f = fixture();
  const request = f.client.request.bind(f.client);
  let disconnect = true;
  f.client.request = async <T>(method: string, params?: unknown): Promise<T> => {
    const reply = await request<T>(method, params);
    if (method === "thread/start" && disconnect) {
      disconnect = false;
      f.client.emit("disconnect", new Error("Disconnected while opening the thread."));
    }
    return reply;
  };
  f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Fresh answer");
  try {
    await assert.rejects(f.runtime.run({ id: "a" }, defaults, "Old"), /disconnect/i);
    assert.equal(f.client.turnCounter, 0);
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "Fresh")).text, "Fresh answer");
    assert.equal(f.client.threadCounter, 2);
    assert.equal(f.client.turnCounter, 1);
    assert.equal(f.client.calls.find((call) => call.method === "turn/start")!.params.threadId, "thread-2");
  } finally { await f.close(); }
});

test("Codex crashes fail active turns and reconnect only for fresh input without replay", async () => {
  const f = fixture();
  try {
    const old = f.runtime.run({ id: "a" }, defaults, "Old");
    const failed = assert.rejects(old, /not replayed/);
    await waitFor(() => f.client.turnCounter === 1);
    f.client.emit("disconnect", new Error("Crash"));
    await failed;
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Fresh answer");
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "Fresh")).text, "Fresh answer");
    assert.equal(f.client.calls.filter((call) => call.method === "turn/start").length, 2);
    assert.equal(f.client.calls.filter((call) => call.method === "thread/resume").length, 1);
  } finally { await f.close(); }
});

test("an Agent crash and stale events cannot disturb another Agent or restart an uncertain turn", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const failed = assert.rejects(f.runtime.run({ id: "a" }, defaults, "Original"), /not replayed/);
  const other = f.runtime.run({ id: "b" }, defaults, "Other");
  await waitFor(() => f.client.turnCounter === 2);
  const a = f.client.workers.get("a")!, b = f.client.workers.get("b")!;
  const thread = f.store.codex.thread({ id: "a" })!.threadId;
  a.emit("disconnect");
  await failed;
  a.emit("notification", "turn/completed", { threadId: "thread-2", turn: { id: "turn-2", status: "failed" } });
  f.client.complete("thread-2", "turn-2", "Other answer");
  assert.equal((await other).text, "Other answer");
  const fresh = f.runtime.run({ id: "a" }, defaults, "Fresh");
  await waitFor(() => f.client.turnCounter === 3);
  a.emit("notification", "turn/completed", { threadId: thread, turn: { id: "turn-3", status: "failed" } });
  f.client.complete(thread, "turn-3", "Fresh answer");
  assert.equal((await fresh).text, "Fresh answer");
  assert.equal(f.client.closes, 0);
  assert.equal(a.closed, true);
  assert.notEqual(f.client.workers.get("a"), a);
  assert.equal(f.client.workers.get("b"), b);
  assert.equal(f.client.threadCounter, 2);
  assert.equal(f.client.turnCounter, 3);
});

test("authentication rejects stale writes, keeps provider secrets private, and uses app-owned SIWC", async () => {
  const f = fixture();
  try {
    const account = await f.runtime.account();
    await f.runtime.login({ type: "apiKey", apiKey: "sk-secret-key-do-not-show", version: account.version });
    await assert.rejects(f.runtime.logout(account.version), { status: 409 });
    assert.equal(f.runtime.sanitizeError("Bad key sk-secret-key-do-not-show"), "Bad key [redacted]");
    let fresh = await f.runtime.account();
    await f.runtime.login({ type: "chatgpt", version: fresh.version });
    assert.equal((await f.runtime.account()).login?.status, "pending");
    fresh = await f.runtime.account();
    await f.runtime.submitLogin({loginId: "login-1", callbackUrl: "http://127.0.0.1:1455/auth/callback?code=fixture", version: fresh.version});
    assert.equal((await f.runtime.account()).login?.status, "complete");
    assert.equal((await f.runtime.account()).auth_method, "siwc");
    assert.equal(f.client.calls.filter((call) => call.method === "account/login/start" && call.params.type !== "apiKey").length, 0);
    fresh = await f.runtime.account();
    const turn = f.runtime.run({ id: "a" }, defaults, "Busy");
    const failed = assert.rejects(turn, /cancelled/);
    await waitFor(() => f.client.turnCounter === 1);
    await assert.rejects(f.runtime.logout(fresh.version), { status: 409 });
    await f.runtime.stopAgent("a");
    await failed;
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({ tokens: { access_token: "private-access-token" } }));
    assert.equal(f.runtime.sanitizeError("Oops private-access-token"), "Oops [redacted]");
  } finally { await f.close(); }
});

test("failed turns reject their caller and denied approvals report a service limitation", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "", "failed");
    await assert.rejects(f.runtime.run({ id: "a" }, defaults, "Fail"), /Provider unavailable/);
    f.client.onTurn = (params, id) => {
      f.client.emit("approval-denied", { threadId: params.threadId, turnId: id });
      f.client.complete(params.threadId, id, "Answer");
    };
    assert.match((await f.runtime.run({ id: "a" }, defaults, "Needs permission")).text, /cannot approve/);
  } finally { await f.close(); }
});

test("an application tool can arrive before turn/start acknowledgement", async (t) => {
  const f = fixture();
  try {
    const checked = t.mock.method(CodexAgent.prototype as any, "activeToolAllowed");
    let tool: Promise<any> | undefined;
    f.client.onTurn = async (params, id) => {
      tool = applicationTool(f.client)(params.threadId, id);
      void tool.then(() => f.client.complete(params.threadId, id, "Listed tasks"));
      // Hold the acknowledgement until the HTTP request reaches the turn check.
      await waitFor(() => checked.mock.callCount() > 0);
    };
    const result = await f.runtime.run({ id: "a", tools: listTools }, defaults, "List tasks");
    assert.equal((await tool).content[0].text, "Current tasks");
    assert.equal(result.text, "Listed tasks");
  } finally { await f.close(); }
});

test("a rejected interrupt fails the caller and retains the turn slot until completion", async () => {
  const f = fixture();
  try {
    const nativeRequest = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "turn/interrupt") throw new Error("Cancellation unavailable");
      return nativeRequest<T>(method, params);
    };
    const turn = f.runtime.run({ id: "a" }, defaults, "Start");
    const failed = assert.rejects(turn, /not confirmed cancellation/);
    await waitFor(() => f.client.turnCounter === 1);
    await assert.rejects(f.runtime.stopAgent("a"), /Cancellation unavailable/);
    await failed;
    await assert.rejects(f.runtime.run({ id: "a" }, defaults, "Unsafe retry"), /already has an active/);
    await assert.rejects(f.runtime.run({ id: "a", conversationId: "1".repeat(64) }, defaults, "Unsafe sibling"), /already has an active/);
    assert.equal(f.client.turnCounter, 1, "never steer a turn whose cancellation is unconfirmed");
    f.client.complete("thread-1", "turn-1", "", "interrupted");
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Recovered");
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "Fresh")).text, "Recovered");
  } finally { await f.close(); }
});

test("a Stop before turn acknowledgement bounds the cancellation wait without releasing the turn", async () => {
  const f = fixture({ interruptTimeoutMs: 5 });
  let acknowledge!: () => void;
  const delayed = new Promise<void>((resolve) => { acknowledge = resolve; });
  try {
    f.client.onTurn = () => delayed;
    const nativeRequest = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "turn/interrupt") return {} as T;
      return nativeRequest<T>(method, params);
    };
    const failed = assert.rejects(f.runtime.run({ id: "a" }, defaults, "Start"), /not confirmed cancellation/);
    await waitFor(() => f.client.turnCounter === 1);
    const stopping = assert.rejects(f.runtime.stopAgent("a"), /active Codex turn/);
    acknowledge();
    await Promise.all([failed, stopping, delay(30)]);
    await assert.rejects(f.runtime.run({ id: "a", conversationId: "1".repeat(64) }, defaults, "Unsafe sibling"), /already has an active/);
    f.client.complete("thread-1", "turn-1", "", "interrupted");
  } finally { acknowledge(); await f.close(); }
});

test("turn timeouts cancel without replaying the prompt", async () => {
  const f = fixture({ turnTimeoutMs: 5 });
  try {
    const request = f.runtime.run({ id: "a" }, defaults, "Too slow");
    await Promise.all([assert.rejects(request, /cancelled/), delay(30)]);
    assert.equal(f.client.calls.filter((call) => call.method === "turn/start").length, 1);
    assert.equal(f.client.calls.filter((call) => call.method === "turn/interrupt").length, 1);
  } finally { await f.close(); }
});

test("an actually active resumed thread is interrupted before fresh input", async () => {
  const f = fixture();
  try {
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "First reply");
    await f.runtime.run({ id: "a" }, defaults, "First message");
    await f.runtime.deactivate();
    const nativeRequest = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "thread/resume") return {
        ...await nativeRequest<T>(method, params),
        thread: { id: "thread-1", status: { type: "active", activeFlags: [] }, turns: [] },
        initialTurnsPage: { data: [{ id: "old-turn", status: "inProgress", items: [] }] },
      } as T;
      return nativeRequest<T>(method, params);
    };
    await f.runtime.initializeAgent({ id: "a" }, defaults);
    assert.deepEqual(f.client.calls.find((call) => call.method === "turn/interrupt")!.params, { threadId: "thread-1", turnId: "old-turn" });
    assert.equal(f.client.turnCounter, 1);
  } finally { await f.close(); }
});

test("unused Agents defer thread creation until first input because empty native threads have no rollout", async () => {
  const f = fixture();
  try {
    await f.runtime.initializeAgent({ id: "a" }, defaults);
    await f.runtime.deactivate();
    await f.runtime.initializeAgent({ id: "a" }, defaults);
    assert.equal(f.client.threadCounter, 0);
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Created on first turn");
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "First")).text, "Created on first turn");
    assert.equal(f.client.threadCounter, 1);
    assert.equal(f.store.codex.thread({ id: "a" })!.submitted, true);
  } finally { await f.close(); }
});

test("cached native ChatGPT credentials require explicit selection before authorizing turns", async () => {
  const f = fixture();
  try {
    f.client.accountType = "chatgpt";
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "fixture-native-token"}}));
    const account = await f.runtime.account();
    const beforeCapabilityRead = f.client.calls.length;
    assert.equal(f.runtime.nativeWebSearchAvailable(), false);
    assert.equal(f.client.calls.length, beforeCapabilityRead, "capability checks must not acquire a nested model lease");
    assert.equal(account.authenticated, false); assert.equal(account.auth_method, "siwc");
    assert.equal(account.connections.codex.configured, true);
    await assert.rejects(f.runtime.run({id: "a"}, defaults, "Never legacy"), /authentication/);
    assert.equal(f.client.turnCounter, 0);
    await f.runtime.selectAuthMethod({method: "codex", version: (await f.runtime.account()).version});
    assert.equal((await f.runtime.account()).auth_method, "codex");
    assert.equal((await f.runtime.account()).authenticated, true);
    assert.equal(f.runtime.nativeWebSearchAvailable(), true);
    f.client.onTurn = (params, turnId) => f.client.complete(params.threadId, turnId, "Response");
    await f.runtime.run({ id: "a", taskSource: "web" }, defaults, "Web task");
    assert.equal(f.client.calls.findLast(({ method }) => method === "thread/start")!.params.config.web_search, "live");
    const turn = f.client.calls.findLast(({ method }) => method === "turn/start")!.params;
    assert.equal(turn.outputSchema.type, "object");
    assert.deepEqual(turn.additionalContext, { family_agent_instructions: { kind: "application", value: "" } });
  } finally { await f.close(); }
});

test("web activity still restricts tools without adding search metadata to replies", async () => {
  const f = fixture();
  try {
    for (const results of [[], [{ error: "Search denied" }], [{ url: "https://example.org/news" }]]) {
      let retrieved = false;
      f.client.onTurn = ({ threadId }, turnId) => {
        f.client.notify("item/completed", { threadId, turnId, item: { type: "webSearch", id: "search", results } });
        f.client.complete(threadId, turnId, "Search handled.");
      };
      const reply = await f.runtime.run({ id: "a", tools: {
        definitions: [], async execute() { return { text: "" }; }, onRetrieval() { retrieved = true; },
      } }, defaults, "Look up the event");
      assert.equal(retrieved, true);
      assert.deepEqual(reply, { text: "Search handled." });
    }
  } finally { await f.close(); }
});

test("private wakes reject unexpected web activity only on the current turn", async () => {
  const f = fixture();
  try {
    const agent = { id: "a", taskSource: "owner" as const };
    for (const stale of [true, false]) {
      f.client.onTurn = ({ threadId }, turnId) => {
        f.client.notify("item/started", { threadId, turnId: stale ? "earlier" : turnId, item: { type: "webSearch" } });
        f.client.complete(threadId, turnId, "Result");
      };
      const result = f.runtime.run(agent, defaults, "Private work");
      if (stale) assert.deepEqual(await result, { text: "Result" });
      else await assert.rejects(result, /Web search is unavailable for private tasks/);
    }
  } finally { await f.close(); }
});

test("scheduled turns are scoped to the selected connection and restore ordinary chat capabilities afterward", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.runtime.run({ id: "a", taskSource: "web" }, defaults, "No access"), /Native Login/);
    assert.equal(f.client.turnCounter, 0);
    const active = { id: "a", taskSource: "owner" as const };
    await assert.rejects(f.runtime.run({ ...active, tools: { definitions: [], async execute() { return { text: "" }; } } }, defaults, "Invalid"), /cannot register/);
    const tools = {
      definitions: [{ name: "task_list", description: "Not available on wakes", inputSchema: {} }],
      async execute() { return { text: "" }; },
    };
    await assert.rejects(f.runtime.run({ ...active, tools }, defaults, "Invalid"), /cannot register/);
    const opened = () => f.client.calls.filter((call) => ["thread/start", "thread/resume"].includes(call.method)).at(-1)!.params;
    f.client.onTurn = (params, turnId) => f.client.complete(params.threadId, turnId, "Response");
    await f.runtime.run(active, defaults, "Check with me");
    assert.equal(opened().config.web_search, "disabled");
    assert.equal(opened().config.mcp_servers.family_app.enabled, false);
    assert.equal(opened().config.features.image_generation, false);
    assert.equal(opened().config.features.shell_tool, true);
    assert.equal(opened().config.features.shell_snapshot, false);
    assert.equal(opened().config.features.goals, false);
    assert.equal(opened().config.features.sleep_tool, false);
    assert.equal(opened().config.features.multi_agent, undefined);
    assert.equal(opened().config.features.multi_agent_v2, undefined);
    assert.equal(opened().config.agents?.enabled, undefined);
    assert.equal(opened().config.permissions, undefined);
    assert.equal(f.client.calls.findLast(({ method }) => method === "turn/start")!.params.outputSchema.additionalProperties, false);
    assert.equal(opened().ephemeral, false);
    await f.runtime.run({ id: "a" }, defaults, "Ordinary chat");
    assert.equal(opened().config.web_search, "live");
    assert.equal(opened().config.features, undefined);
    assert.equal(opened().config.agents, undefined);
    assert.ok(f.client.calls.every(({ method }) => !method.startsWith("thread/goal/")));
    assert.equal(f.client.calls.findLast(({ method }) => method === "turn/start")!.params.outputSchema, undefined);
  } finally { await f.close(); }
});

test("web wakes return the same decision with or without search events and cannot use owner capabilities", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "fixture-native-token" } }));
    await f.runtime.selectAuthMethod({ method: "codex", version: (await f.runtime.account()).version });
    const agent = { id: "a", taskSource: "web" as const };
    const result = f.runtime.run(agent, defaults, "Check progress", [{ data: generatedPng, mimeType: "image/png" }]);
    await waitFor(() => f.client.turnCounter === 1);
    const threadId = "thread-1", turnId = "turn-1", source = "https://example.org/status";
    const start = f.client.calls.find((call) => call.method === "thread/start")!.params;
    assert.equal(start.config.features.shell_tool, true);
    assert.equal(start.permissions, "family_agent");
    assert.equal(start.dynamicTools, undefined);
    assert.equal(start.config.mcp_servers.family_app.enabled, false);
    f.client.notify("item/completed", { threadId, turnId, item: { type: "webSearch", results: [{ url: source }] } });
    f.client.notify("item/completed", { threadId, turnId: "other", item: { type: "webSearch", results: [{ url: "https://example.org/stale" }] } });
    f.client.notify("item/completed", { threadId, turnId, item: { type: "imageGeneration", id: "unexpected", status: "completed", result: generatedPng } });
    f.client.emit("approval-denied", { threadId, turnId });
    const text = JSON.stringify({ tasks: [{ id: "task", status: "done", progress: source, message: "Ready", next_check: null }] });
    f.client.complete(threadId, turnId, text);
    assert.deepEqual(await result, { text });
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, text);
    assert.deepEqual(await f.runtime.run(agent, defaults, "Next wake"), { text });
  } finally { await f.close(); }
});

test("deactivation waits for preparation and never resurrects the native process", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let starting = false;
  f.client.start = async () => { starting = true; await gate; };
  try {
    const turn = f.runtime.run({ id: "a" }, defaults, "Preparing");
    const failed = assert.rejects(turn, /stopping/);
    await waitFor(() => starting);
    const deactivation = f.runtime.deactivate();
    await waitFor(() => f.client.closes >= 1);
    release();
    await deactivation;
    await failed;
    assert.equal(f.client.calls.length, 0, "preparation must stop before sending any native request");
    assert.ok(f.client.closes >= 2, "any startup already in progress is settled before deactivation ends");
  } finally { release(); await f.close(); }
});

test("empty unsubmitted thread mappings are safely replaced while submitted history remains protected", async () => {
  const f = fixture();
  try {
    f.store.codex.saveThread({ id: "a" }, "empty-native-thread", false);
    f.client.rejectResume = true;
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Fresh conversation");
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "First input")).text, "Fresh conversation");
    assert.equal(f.client.calls.filter((call) => call.method === "thread/resume").length, 0);
    assert.equal(f.store.codex.thread({ id: "a" })!.submitted, true);
  } finally { await f.close(); }
});


test("SIWC refresh drains existing turn leases before restarting and resuming native threads", async () => {
  const f = fixture();
  try {
    f.authentication.token = "first-access-token";
    const first = f.runtime.run({id: "a"}, defaults, "First");
    await waitFor(() => f.client.turnCounter === 1);
    assert.equal(f.client.accessToken, "first-access-token");
    const closes = f.client.closes;
    f.authentication.token = "rotated-access-token"; f.authentication.revision++;
    const second = f.runtime.run({id: "b"}, defaults, "Second");
    await delay(5);
    assert.equal(f.client.turnCounter, 1); assert.equal(f.client.closes, closes);
    f.client.complete("thread-1", "turn-1", "First done"); await first;
    await waitFor(() => f.client.turnCounter === 2);
    assert.equal(f.client.accessToken, "rotated-access-token");
    assert.equal(f.client.closes, closes + 1);
    f.client.complete("thread-2", "turn-2", "Second done"); await second;
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Resumed");
    await f.runtime.run({id: "a"}, defaults, "Resume");
    const resume = f.client.calls.find((call) => call.method === "thread/resume");
    assert.equal(resume?.params.threadId, "thread-1"); assert.equal(resume?.params.modelProvider, "openai_chatgpt_plan");
    assert.equal(f.client.calls.filter((call) => call.method === "turn/start").length, 3, "no old turn was replayed");
  } finally { await f.close(); }
});

test("committed SIWC authorization notifies the Agent host without exposing the access token", async () => {
  const f = fixture(); let changes = 0;
  f.runtime.onAuthenticationChanged = () => { changes++; };
  try {
    let account = await f.runtime.account();
    await f.runtime.login({type: "chatgpt", version: account.version});
    account = await f.runtime.account();
    assert.equal(account.login?.prompt, "callback_url");
    await f.runtime.submitLogin({loginId: "login-1", callbackUrl: "http://127.0.0.1:1455/auth/callback?code=x", version: account.version});
    await delay(1);
    assert.equal(changes, 1);
    assert.equal((await f.runtime.account()).auth_method, "siwc");
    assert.doesNotMatch(JSON.stringify(await f.runtime.account()), /fixture-siwc-access-token/);
  } finally { await f.close(); }
});


test("token replacement waits for both Agents while stop can interrupt an existing turn", async () => {
  const f = fixture();
  try {
    f.authentication.token = "first-access-token";
    const first = f.runtime.run({id: "a"}, defaults, "First");
    const cancelled = assert.rejects(first, /cancelled/);
    const second = f.runtime.run({id: "b"}, defaults, "Second");
    await waitFor(() => f.client.turnCounter === 2);
    f.authentication.token = "new-access-token"; f.authentication.revision++;
    const third = f.runtime.run({id: "c"}, defaults, "Third");
    await delay(5);
    await f.runtime.stopAgent("a"); await cancelled;
    assert.equal(f.client.turnCounter, 2, "the other Agent still owns its process lease");
    assert.equal(f.client.accessToken, "first-access-token");
    f.client.complete("thread-2", "turn-2", "Second complete"); await second;
    await waitFor(() => f.client.turnCounter === 3);
    assert.equal(f.client.accessToken, "new-access-token");
    f.client.complete("thread-3", "turn-3", "Third complete"); await third;
    assert.equal(f.client.calls.filter((call) => call.method === "turn/interrupt").length, 1);
  } finally { await f.close(); }
});

test("stopping during a queued token replacement cannot resurrect the child process", async () => {
  const f = fixture();
  try {
    f.authentication.token = "first-access-token";
    const first = f.runtime.run({id: "a"}, defaults, "First");
    const cancelled = assert.rejects(first, /cancelled/);
    await waitFor(() => f.client.turnCounter === 1);
    f.authentication.token = "new-access-token"; f.authentication.revision++;
    const queued = f.runtime.run({id: "b"}, defaults, "Queued");
    const stopped = assert.rejects(queued, /stopping/);
    await delay(5); await f.runtime.deactivate(); await cancelled; await stopped;
    assert.deepEqual(f.client.providerChanges, ["first-access-token"]);
    assert.equal(f.client.turnCounter, 1);
  } finally { await f.close(); }
});

test("automatic SIWC completion drains an old turn and notifies recovery after its guard is released", async () => {
  const f = fixture();
  const guards: boolean[] = [];
  f.runtime.onAuthenticationChanged = () => { guards.push((f.runtime as any).authChanging); };
  try {
    await f.runtime.login({type: "chatgpt", version: (await f.runtime.account()).version});
    const first = f.runtime.run({id: "a"}, defaults, "Finishing with existing key");
    await waitFor(() => f.client.turnCounter === 1);
    const completion = f.authentication.submit("login-1", "http://127.0.0.1:1455/auth/callback?code=x");
    const queued = f.runtime.run({id: "b"}, defaults, "Use new authorization");
    await delay(5);
    assert.equal(f.client.turnCounter, 1);
    f.client.complete("thread-1", "turn-1", "Old turn complete"); await first; await completion;
    await waitFor(() => f.client.turnCounter === 2);
    assert.deepEqual(guards, [false]);
    assert.equal(f.client.accessToken, "fixture-siwc-access-token");
    f.client.complete("thread-2", "turn-2", "New turn complete"); await queued;
  } finally { await f.close(); }
});

test("API-key success clears a stale SIWC login error and logout keeps it cleared", async () => {
  const f = fixture();
  try {
    f.authentication.state = {status: "error", loginId: "older-attempt"};
    let account = await f.runtime.account();
    await f.runtime.login({type: "apiKey", apiKey: "fixture-api-key", version: account.version});
    account = await f.runtime.account();
    assert.equal(account.login?.status, "complete"); assert.equal(account.auth_method, "apiKey");
    await f.runtime.logout(account.version);
    assert.equal((await f.runtime.account()).login?.status, "cancelled");
  } finally { await f.close(); }
});

test("all three connections coexist and sign out removes only the selected credentials", async () => {
  const f = fixture();
  try {
    const native = {auth_mode: "chatgpt", tokens: {access_token: "fixture-native-access", refresh_token: "fixture-native-refresh"}};
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify(native));
    f.authentication.token = "fixture-retained-siwc-token";
    let account = await f.runtime.account();
    assert.equal(account.selected_auth_method, "siwc");
    assert.equal(account.connections.codex.configured, true);
    assert.equal(existsSync(join(f.client.homeDir, "auth.json")), false, "SIWC processes cannot use a hidden native grant");
    f.authentication.state = {status: "error", loginId: "stale-attempt"};
    await f.runtime.selectAuthMethod({method: "codex", version: account.version});
    assert.equal((await f.runtime.account()).login?.status, "complete");
    assert.equal(f.authentication.token, "fixture-retained-siwc-token");
    const rotated = {...native, tokens: {...native.tokens, refresh_token: "fixture-rotated-native-refresh"}};
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify(rotated));
    await f.runtime.login({type: "apiKey", apiKey: "fixture-new-api-key", version: (await f.runtime.account()).version});
    account = await f.runtime.account();
    assert.equal(account.auth_method, "apiKey");
    assert.deepEqual(Object.values(account.connections).map((connection) => connection.configured), [true, true, true]);
    assert.equal(f.authentication.token, "fixture-retained-siwc-token");
    await f.runtime.selectAuthMethod({method: "codex", version: account.version});
    assert.deepEqual(JSON.parse(readFileSync(join(f.client.homeDir, "auth.json"), "utf8")), rotated);
    await f.runtime.selectAuthMethod({method: "siwc", version: (await f.runtime.account()).version});
    await f.runtime.logout((await f.runtime.account()).version);
    account = await f.runtime.account();
    assert.equal(account.selected_auth_method, "siwc"); assert.equal(account.authenticated, false);
    assert.deepEqual(Object.values(account.connections).map((connection) => connection.configured), [false, true, true]);
    await f.runtime.selectAuthMethod({method: "codex", version: account.version});
    await f.runtime.logout((await f.runtime.account()).version);
    account = await f.runtime.account();
    assert.equal(account.selected_auth_method, "codex"); assert.equal(account.authenticated, false);
    assert.deepEqual(Object.values(account.connections).map((connection) => connection.configured), [false, false, true]);
    await f.runtime.selectAuthMethod({method: "apiKey", version: account.version});
    await f.runtime.logout((await f.runtime.account()).version);
    account = await f.runtime.account();
    assert.equal(account.selected_auth_method, "apiKey"); assert.equal(account.authenticated, false);
    assert.deepEqual(Object.values(account.connections).map((connection) => connection.configured), [false, false, false]);
    assert.equal(existsSync(join(f.dir, "codex", "auth-connections")), false);
    assert.equal(f.store.codex.selected, "apiKey");
    assert.equal(f.store.codex.credential("apiKey"), undefined);
    assert.doesNotMatch(JSON.stringify(account), /fixture-.*(?:token|refresh|key)/);
  } finally { await f.close(); }
});

test("saved authentication selection survives restart despite other configured connections", async () => {
  const f = fixture(); let restarted: CodexActor | undefined;
  try {
    f.authentication.token = "fixture-siwc-token";
    await f.runtime.account();
    await f.runtime.login({type: "apiKey", apiKey: "fixture-selected-api-key", version: (await f.runtime.account()).version});
    await f.runtime.close();
    restarted = new CodexActor(f.store, {client: f.client, authentication: f.authentication});
    const account = await restarted.account();
    assert.equal(account.selected_auth_method, "apiKey");
    assert.equal(account.connections.siwc.configured, true);
    assert.equal(account.authenticated, true);
    assert.deepEqual(f.store.codex.credential("apiKey"), readFileSync(join(f.client.homeDir, "auth.json")));
  } finally { await restarted?.close(); await f.close(); }
});

test("native browser completion is correlated before acknowledgement and switches after its queue clears", async () => {
  const f = fixture(); const guards: boolean[] = [];
  f.runtime.onAuthenticationChanged = () => {guards.push((f.runtime as any).authChanging);};
  try {
    f.authentication.token = "fixture-preserved-siwc-token";
    const request = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: any): Promise<T> => {
      const result = await request<T>(method, params);
      if (method === "account/login/start" && params.type === "chatgpt") {
        assert.equal(existsSync(join(f.client.homeDir, "auth.json")), false, "pending native login has no old managed grant to rotate");
        writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "fixture-new-native-token"}}));
        f.client.authenticated = true;
        f.client.notify("account/login/completed", {loginId: "foreign", success: false, error: "wrong flow"});
        f.client.notify("account/login/completed", {loginId: "login-1", success: true, error: null});
      }
      return result;
    };
    const result = await f.runtime.login({type: "codex", version: (await f.runtime.account()).version});
    assert.equal(result.method, "codex");
    await waitFor(() => (f.runtime as any).loginState?.status === "complete");
    await delay(1);
    const account = await f.runtime.account();
    assert.equal(account.auth_method, "codex"); assert.equal(account.authenticated, true);
    assert.equal(account.login?.method, "codex"); assert.equal(account.login?.status, "complete");
    assert.equal(f.authentication.token, "fixture-preserved-siwc-token");
    assert.deepEqual(guards, [false]);
    assert.deepEqual(f.store.codex.credential("codex"), readFileSync(join(f.client.homeDir, "auth.json")));
  } finally { await f.close(); }
});

test("native device sign in blocks turns, rejects callback paste, and cancellation restores even notFound races", async () => {
  const f = fixture();
  try {
    const original = readFileSync(join(f.client.homeDir, "auth.json"), "utf8");
    await f.runtime.login({type: "codexDeviceCode", version: (await f.runtime.account()).version});
    let account = await f.runtime.account();
    assert.equal(account.login?.method, "codex");
    assert.equal((account.login as any).userCode, "TEST-CODE");
    assert.equal((account.login as any).verificationUrl, "https://auth.openai.com/codex/device");
    await assert.rejects(f.runtime.run({id: "a"}, defaults, "Must wait"), /Complete or cancel native Codex sign in/);
    await assert.rejects(f.runtime.submitLogin({loginId: "login-1", callbackUrl: "http://127.0.0.1:1455/auth/callback?code=x", version: account.version}), /browser or device/);
    f.client.notify("account/login/completed", {loginId: "unrelated", success: true});
    await delay(1); assert.equal((await f.runtime.account()).login?.status, "pending");
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "late-native-token"}}));
    const request = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: any): Promise<T> => {
      if (method === "account/login/cancel") {
        f.client.notify("account/login/completed", {loginId: "login-1", success: true});
        return {status: "notFound"} as T;
      }
      return request<T>(method, params);
    };
    await f.runtime.cancelLogin((await f.runtime.account()).version);
    await delay(1);
    account = await f.runtime.account();
    assert.equal(account.selected_auth_method, "apiKey"); assert.equal(account.login?.status, "cancelled");
    assert.equal(readFileSync(join(f.client.homeDir, "auth.json"), "utf8"), original);
    assert.equal(account.connections.codex.configured, false);
  } finally { await f.close(); }
});

test("native login timeout, SDK crash, and deactivation restore the previous native checkpoint", async () => {
  for (const failure of ["timeout", "disconnect", "deactivate"] as const) {
    const f = fixture({loginTimeoutMs: failure === "timeout" ? 5 : 1000});
    try {
      const original = readFileSync(join(f.client.homeDir, "auth.json"), "utf8");
      await f.runtime.login({type: "codex", version: (await f.runtime.account()).version});
      writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "uncommitted-native-token"}}));
      if (failure === "disconnect") f.client.emit("disconnect", new Error("SDK exited"));
      else if (failure === "deactivate") await f.runtime.deactivate();
      await waitFor(() => (f.runtime as any).loginState?.status !== "pending");
      assert.equal(readFileSync(join(f.client.homeDir, "auth.json"), "utf8"), original);
      const account = await f.runtime.account();
      assert.equal(account.selected_auth_method, "apiKey");
      assert.equal(account.connections.codex.configured, false);
      assert.equal(account.login?.status, failure === "deactivate" ? "cancelled" : "error");
      if (failure === "timeout") assert.equal(f.client.calls.some((call) => call.method === "account/login/cancel"), true);
    } finally { await f.close(); }
  }
});

test("failed native start restores credentials and leaves no background callback process", async () => {
  const f = fixture();
  try {
    const original = readFileSync(join(f.client.homeDir, "auth.json"), "utf8");
    const request = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: any): Promise<T> => {
      if (method === "account/login/start") {
        writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "fixture-uncommitted-token"}}));
        throw new Error("Invalid reply containing fixture-uncommitted-token");
      }
      return request<T>(method, params);
    };
    await assert.rejects(f.runtime.login({type: "codex", version: (await f.runtime.account()).version}), /Invalid reply containing \[redacted\]/);
    assert.equal(readFileSync(join(f.client.homeDir, "auth.json"), "utf8"), original);
    assert.equal((await f.runtime.account()).selected_auth_method, "apiKey");
    assert.equal((f.runtime as any).nativeLogin, undefined);
    assert.ok(f.client.closes >= 2);
  } finally { await f.close(); }
});

test("failed saved connection selection restores the previous working provider without falling back", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "fixture-cached-native-token"}}));
    f.authentication.token = "fixture-active-siwc-token";
    const account = await f.runtime.account();
    const request = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: unknown): Promise<T> => method === "account/read" ? {account: null, requiresOpenaiAuth: true} as T : request<T>(method, params);
    await assert.rejects(f.runtime.selectAuthMethod({method: "codex", version: account.version}), /no longer authenticated/);
    assert.equal((await f.runtime.account()).selected_auth_method, "siwc");
    assert.equal((await f.runtime.account()).authenticated, true);
    assert.equal(f.authentication.token, "fixture-active-siwc-token");
    assert.equal(f.client.accessToken, undefined);
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "SIWC still works");
    assert.equal((await f.runtime.run({id: "a"}, defaults, "Continue")).text, "SIWC still works");
    assert.equal(f.client.accessToken, "fixture-active-siwc-token");
  } finally { await f.close(); }
});

test("search authorization failures keep SIWC selected and never replay with cached native credentials", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "fixture-native-cache"}}));
    f.authentication.token = "fixture-active-siwc-token";
    f.client.onTurn = (params, id) => {
      f.client.notify("turn/completed", {threadId: params.threadId, turn: {id, status: "failed", items: [], error: {message: "Search 401: hardened_oauth_rule_missing"}}});
    };
    await assert.rejects(f.runtime.run({id: "a"}, defaults, "News"), /hardened_oauth_rule_missing/);
    assert.equal((await f.runtime.account()).selected_auth_method, "siwc");
    assert.equal((await f.runtime.account()).connections.codex.configured, true);
    assert.equal(f.client.turnCounter, 1);
    assert.equal(f.client.calls.some((call) => call.method === "account/login/start"), false);
  } finally { await f.close(); }
});

test("an explicit provider switch forks saved native history without replaying prior user messages", async () => {
  const f = fixture();
  try {
    f.authentication.token = "fixture-siwc-token";
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Reply");
    await f.runtime.run({id: "a"}, defaults, "First message");
    await f.runtime.login({type: "apiKey", apiKey: "fixture-native-key", version: (await f.runtime.account()).version});
    const request = f.client.request.bind(f.client);
    f.client.request = async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "thread/resume") throw Object.assign(new Error("Provider differs"), {reason: "modelProviderMismatch"});
      return request<T>(method, params);
    };
    await f.runtime.run({id: "a", instructions: "Apply after switching"}, defaults, "Second message");
    const fork = f.client.calls.find((call) => call.method === "thread/fork")!;
    assert.equal(fork.params.developerInstructions, undefined);
    const next = f.client.calls.findLast((call) => call.method === "turn/start")!;
    assert.match(next.params.additionalContext.family_agent_instructions.value, /Apply after switching/);
    assert.equal(fork.params.threadId, "thread-1"); assert.equal(fork.params.modelProvider, "openai");
    assert.equal(fork.params.excludeTurns, true);
    assert.equal(fork.params.cwd, join(f.dir, "codex", "agents", "a"));
    assert.deepEqual(fork.params.runtimeWorkspaceRoots, []);
    assert.equal(fork.params.permissions, "family_agent");
    assert.equal(fork.params.config.permissions, undefined);
    assert.equal(f.client.turnCounter, 2);
    assert.deepEqual(f.client.calls.filter((call) => call.method === "turn/start").map((call) => call.params.input[0].text), ["First message", "Second message"]);
    const mapping = f.store.codex.thread({ id: "a" })!;
    assert.equal(mapping.threadId, "thread-2"); assert.equal(mapping.submitted, true);
  } finally { await f.close(); }
});

test("native and API-key setup work when the selected SIWC credential cannot refresh", async () => {
  for (const type of ["codex", "apiKey"] as const) {
    const f = fixture();
    try {
      f.authentication.token = "fixture-expired-siwc-token";
      f.authentication.accessToken = async () => {throw new Error("SIWC reauthorization required");};
      let account = await f.runtime.account();
      await assert.rejects(f.runtime.models(), /reauthorization required/);
      await f.runtime.login({type, apiKey: "fixture-recovery-key", version: account.version});
      if (type === "codex") {
        assert.equal((await f.runtime.account()).selected_auth_method, "siwc");
        writeFileSync(join(f.client.homeDir, "auth.json"), JSON.stringify({auth_mode: "chatgpt", tokens: {access_token: "fixture-recovery-native-token"}}));
        f.client.notify("account/login/completed", {loginId: "login-1", success: true});
        await waitFor(() => (f.runtime as any).loginState?.status === "complete");
      }
      account = await f.runtime.account();
      assert.equal(account.selected_auth_method, type);
      assert.equal(account.authenticated, true);
      assert.equal(f.authentication.token, "fixture-expired-siwc-token");
    } finally {await f.close();}
  }
});

test("a rejected SIWC commit keeps the selected native credentials usable", async () => {
  const f = fixture();
  try {
    const original = readFileSync(join(f.client.homeDir, "auth.json"), "utf8");
    await f.runtime.login({type: "chatgpt", version: (await f.runtime.account()).version});
    f.authentication.submit = async () => {
      const release = await f.authentication.beforeCommit?.("login");
      try {throw new Error("SIWC credential commit rejected");} finally {release?.();}
    };
    await assert.rejects(f.authentication.submit("login-1", "http://127.0.0.1:1455/auth/callback?code=x"), /commit rejected/);
    assert.equal(readFileSync(join(f.client.homeDir, "auth.json"), "utf8"), original);
    assert.equal((await f.runtime.account()).selected_auth_method, "apiKey");
    assert.equal((await f.runtime.account()).authenticated, true);
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Native remains available");
    assert.equal((await f.runtime.run({id: "a"}, defaults, "Continue")).text, "Native remains available");
  } finally {await f.close();}
});

test("model discovery never takes a second admission lease while SIWC completion drains its first lease", async () => {
  const f = fixture();
  try {
    await f.runtime.login({type: "chatgpt", version: (await f.runtime.account()).version});
    const readAccount = (f.runtime as any).readAccount.bind(f.runtime);
    let completion: Promise<void> | undefined;
    (f.runtime as any).readAccount = async (leased: boolean) => {
      if (leased && !completion) {
        completion = f.authentication.submit("login-1", "http://127.0.0.1:1455/auth/callback?code=x");
        await delay(1);
        assert.equal((f.runtime as any).authChanging, true);
      }
      return readAccount(leased);
    };
    const models = await f.runtime.models();
    assert.equal(models[0].available, true);
    await completion;
    assert.equal((await f.runtime.account()).selected_auth_method, "siwc");
  } finally {await f.close();}
});

test("late completion and denied approval before the next turn acknowledgement belong to the retired turn", async () => {
  const f = fixture();
  try {
    f.client.onTurn = ({ threadId }, turnId) => f.client.complete(threadId, turnId, "First reply");
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "First")).text, "First reply");
    f.client.onTurn = ({ threadId }, turnId) => {
      f.client.emit("approval-denied", { threadId, turnId: "turn-1" });
      f.client.complete(threadId, "turn-1", "Obsolete reply");
      f.client.complete(threadId, turnId, "Current reply");
      f.client.complete(threadId, turnId, "Duplicate completion");
    };
    assert.equal((await f.runtime.run({ id: "a" }, defaults, "Second")).text, "Current reply");
    assert.equal(f.client.turnCounter, 2);
    assert.equal(f.client.threadCounter, 1);
  } finally { await f.close(); }
});

test("a late child start after its parent finishes is interrupted without touching a concurrent owner", async () => {
  const f = fixture();
  try {
    const other = f.runtime.run({ id: "b" }, defaults, "Keep going");
    await waitFor(() => f.client.turnCounter === 1);
    const result = f.runtime.run({ id: "a" }, defaults, "Delegate");
    await waitFor(() => f.client.turnCounter === 2);
    const threadId = "thread-2", turnId = "turn-2";
    for (const agentThreadId of ["child", "thread-1"]) {
      f.client.notify("item/completed", { threadId, turnId, item: { type: "subAgentActivity", kind: "started", agentThreadId } });
    }
    f.client.loadedThreads.add("child");
    f.client.complete(threadId, turnId, "Parent answer");
    await delay(1);
    f.client.notify("turn/started", { threadId: "child", turn: { id: "helper", rootTurnId: turnId } });
    assert.equal((await result).text, "Parent answer");
    assert.deepEqual(f.client.calls.filter(({ method }) => method === "turn/interrupt").map(({ params }) => params),
      [{ threadId: "child", turnId: "helper" }]);
    assert.deepEqual([...f.client.loadedThreads].sort(), ["thread-1", "thread-2"]);
    f.client.complete("thread-1", "turn-1", "Other owner");
    assert.equal((await other).text, "Other owner");
  } finally { await f.close(); }
});

test("unconfirmed child cancellation keeps the Agent slot until a late terminal event or an explicit stop", async () => {
  for (const late of [true, false]) {
    const f = fixture();
    try {
      const request = f.client.request.bind(f.client);
      let deny = true;
      f.client.request = async <T>(method: string, params: any) => {
        if (method === "turn/interrupt" && params.threadId === "child" && deny)
          throw new Error("Child has not stopped yet");
        return request<T>(method, params);
      };
      const reply = assert.rejects(f.runtime.run({ id: "a" }, defaults, "Delegate"), /could not confirm/);
      await waitFor(() => f.client.turnCounter === 1);
      f.client.loadedThreads.add("child");
      f.client.notify("turn/started", { threadId: "child", turn: { id: "sub", rootTurnId: "turn-1" } });
      f.client.complete("thread-1", "turn-1", "Premature");
      await reply;
      await assert.rejects(f.runtime.run({ id: "a" }, defaults, "Too soon"), /already has an active/);
      f.client.onTurn = ({ threadId }, id) => f.client.complete(threadId, id, "OK");
      assert.equal((await f.runtime.run({ id: "b" }, defaults, "Independent")).text, "OK");
      deny = false;
      if (late) f.client.complete("child", "sub", "", "interrupted");
      else await f.runtime.stopAgent("a");
      await waitFor(() => !f.client.loadedThreads.has("child"));
      assert.equal((await f.runtime.run({ id: "a" }, defaults, "Fresh")).text, "OK");
    } finally { await f.close(); }
  }
});

test("a failed thread submission commit stops the model call and allows a fresh request", async () => {
  const f = fixture();
  try {
    f.store.db.exec(`CREATE TRIGGER reject_submission BEFORE UPDATE OF submitted ON codex_threads
      WHEN new.submitted=1 BEGIN SELECT RAISE(ABORT, 'mapping write failed'); END`);
    await assert.rejects(f.runtime.run({ id: "a" }, defaults, "First"), /mapping write failed/);
    assert.equal(f.client.turnCounter, 0);
    assert.equal(f.store.codex.thread({ id: "a" })?.submitted, false);
    f.store.db.exec("DROP TRIGGER reject_submission");
    f.client.onTurn = (params, id) => f.client.complete(params.threadId, id, "Saved");
    await f.runtime.run({ id: "a" }, defaults, "Fresh");
    assert.deepEqual(f.client.calls.filter(({ method }) => method === "turn/start").map(({ params }) => params.input[0].text), ["Fresh"]);
    assert.equal(f.store.codex.thread({ id: "a" })?.submitted, true);
  } finally { await f.close(); }
});

test("inactive credential snapshots remain redacted and cannot be exchanged between methods", async () => {
  const f = fixture();
  try {
    f.authentication.token = "fixture-siwc-token";
    await f.runtime.account();
    assert.equal(existsSync(join(f.client.homeDir, "auth.json")), false);
    const cached = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "inactive-chatgpt-token" } });
    f.store.codex.saveCredential("codex", cached);
    assert.equal(f.runtime.sanitizeError("inactive-chatgpt-token fixture-original-key"), "[redacted] [redacted]");
    f.store.db.exec("UPDATE codex_connections SET secret=(SELECT secret FROM codex_connections WHERE method='apiKey') WHERE method='codex'");
    assert.throws(() => f.store.codex.credential("codex"), /Cannot decrypt/);
    assert.equal(f.runtime.sanitizeError("fixture-original-key"), "[redacted]");
  } finally { await f.close(); }
});

test("a Native Login call uses the main thread, accepts one matching SDP answer and releases the slot on close", async (t) => {
  const { client, runtime, store, a, b } = await nativeAgents(t);
  client.onTurn = (params, id) => client.complete(params.threadId, id, "ok");
  await runtime.run({ id: "a" }, defaults, "hello");
  const threadId = store.codex.thread({ id: "a" })!.threadId;
  const controller = new AbortController(), answers: string[] = [];
  const call = runtime.call({ id: "a", instructions: "Use short sentences." }, defaults, {
    id: "live-1", offer: "private-offer", name: "Test Assistant", signal: controller.signal,
    answer: async (sdp) => { answers.push(sdp); },
  });
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/start"));
  const request = client.calls.find((c) => c.method === "thread/realtime/start")!.params;
  assert.equal(request.threadId, threadId);
  assert.equal(request.outputModality, "audio");
  assert.equal(request.version, "v3");
  assert.equal(request.includeStartupContext, false);
  assert.deepEqual(request.transport, { type: "webrtc", sdp: "private-offer" });
  assert.equal(request.prompt, "Use short sentences.");
  assert.equal(request.realtimeStartInstructions, request.prompt);
  assert.equal(request.initialItems.length, 1);
  const facts = JSON.parse(request.initialItems[0].text);
  assert.deepEqual(Object.keys(facts).sort(), ["display_name", "local_time"]);
  assert.equal(facts.display_name, "Test Assistant");
  const resume = client.calls.findLast((c) => c.method === "thread/resume")!.params;
  assert.equal(resume.config.mcp_servers.family_app.enabled, false);
  assert.equal(resume.config.features.image_generation, false);
  assert.equal(resume.permissions, "family_agent");
  assert.deepEqual(resume.runtimeWorkspaceRoots, []);
  a.emit("notification", "thread/realtime/started", { threadId, version: "v3", realtimeSessionId: "live-1" });
  a.emit("notification", "thread/realtime/sdp", { threadId: "another", sdp: "unrelated" });
  b.emit("notification", "thread/realtime/sdp", { threadId, sdp: "wrong worker" });
  a.emit("notification", "thread/realtime/sdp", { threadId, sdp: "answer" });
  a.emit("notification", "thread/realtime/sdp", { threadId, sdp: "duplicate" });
  await waitFor(() => answers.length === 1);
  assert.deepEqual(answers, ["answer"]);
  const message = runtime.run({ id: "a" }, defaults, "afterwards");
  await delay(5);
  assert.equal(client.turnCounter, 1);
  controller.abort();
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/stop"));
  a.emit("notification", "thread/realtime/closed", { threadId, reason: null });
  await call;
  assert.equal((await message).text, "ok");
  assert.equal(client.turnCounter, 2);
  assert.equal(store.codex.thread({ id: "a" })?.threadId, threadId);
  assert.equal(a.closed, false);
  assert.equal(b.closed, false);
});

test("voice errors stay private and never retry, even when SDP events arrive late", async (t) => {
  const { client, runtime, a } = await nativeAgents(t);
  const controller = new AbortController();
  let answers = 0;
  const result = runtime.call({ id: "a" }, defaults, {
    id: "failing-call", offer: "secret-offer", name: "Assistant", signal: controller.signal,
    answer: async () => { answers++; },
  });
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/start"));
  const { threadId, prompt, realtimeStartInstructions } = client.calls.find((c) => c.method === "thread/realtime/start")!.params;
  assert.equal(prompt, undefined);
  assert.equal(realtimeStartInstructions, undefined);
  a.emit("notification", "thread/realtime/started", { threadId, realtimeSessionId: "failing-call", version: "v3" });
  a.emit("notification", "thread/realtime/error", { threadId, message: "secret-provider-body" });
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/stop"));
  a.emit("notification", "thread/realtime/sdp", { threadId, sdp: "stale answer" });
  a.emit("notification", "thread/realtime/closed", { threadId, reason: "secret" });
  await assert.rejects(result, (e: Error) => e.message.includes("Realtime") && !e.message.includes("secret"));
  assert.equal(answers, 0);
  assert.equal(client.calls.filter((c) => c.method === "thread/realtime/start").length, 1);
  assert.equal(client.turnCounter, 0);
});

test("voice refuses SIWC, API keys, tools and thread roots before negotiating", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const call = { id: "call", offer: "offer", name: "Test", signal: new AbortController().signal, answer: async () => {} };
  await assert.rejects(f.runtime.call({ id: "a" }, defaults, call), /Native Login/);
  await f.runtime.selectAuthMethod({ method: "apiKey", version: (await f.runtime.account()).version });
  await assert.rejects(f.runtime.call({ id: "a" }, defaults, call), /Native Login/);
  const { runtime, client } = await nativeAgents(t);
  await assert.rejects(runtime.call({ id: "a", conversationId: "x" }, defaults, call), /main conversation/);
  await assert.rejects(runtime.call({ id: "a", tools: { definitions: [], execute: async () => ({ text: "" }) } }, defaults, call), /main conversation/);
  assert.ok(![...f.client.calls, ...client.calls].some((c) => c.method === "thread/realtime/start"));
});

test("a disconnected voice worker receives no stop RPC and only its own call is retired", async (t) => {
  const { client, runtime, a, b } = await nativeAgents(t);
  const call = runtime.call({ id: "a" }, defaults, {
    id: "lost", name: "Test", signal: new AbortController().signal, offer: "offer",
    answer: async () => assert.fail("Unexpected answer"),
  });
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/start"));
  a.emit("disconnect");
  await assert.rejects(call, /Realtime/);
  assert.equal(client.calls.some((c) => c.method === "thread/realtime/stop"), false);
  assert.ok(a.closed);
  assert.ok(!b.closed);
});

test("hangup before SDP retires a worker that cannot confirm shutdown", async (t) => {
  const { client, runtime, a, b, store } = await nativeAgents(t, { interruptTimeoutMs: 10 });
  const controller = new AbortController();
  const call = runtime.call({ id: "a" }, defaults, {
    id: "early", name: "Test", signal: controller.signal, offer: "offer",
    answer: async () => assert.fail("Unexpected answer"),
  });
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/start"));
  controller.abort();
  await call;
  assert.equal(client.calls.filter((c) => c.method === "thread/realtime/stop").length, 1);
  assert.equal(store.codex.thread({ id: "a" })?.submitted, false);
  assert.ok(a.closed);
  assert.ok(!b.closed);
});

test("a first-call native handoff preserves its mapping and retires its helpers at hangup", async (t) => {
  const { client, runtime, a, b, store } = await nativeAgents(t);
  const controller = new AbortController();
  let connected = false;
  const call = runtime.call({ id: "a" }, defaults, {
    id: "first", name: "Test", signal: controller.signal, offer: "offer",
    answer: async () => { connected = true; },
  });
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/start"));
  const { threadId } = client.calls.find((c) => c.method === "thread/realtime/start")!.params;
  a.emit("notification", "thread/realtime/started", { threadId, realtimeSessionId: "first", version: "v3" });
  a.emit("notification", "thread/realtime/sdp", { threadId, sdp: "answer" });
  await waitFor(() => connected);
  a.emit("notification", "turn/started", { threadId, turn: { id: "delegation" } });
  assert.equal(store.codex.thread({ id: "a" })?.submitted, true);
  controller.abort();
  await waitFor(() => client.calls.some((c) => c.method === "thread/realtime/stop"));
  a.emit("notification", "thread/realtime/closed", { threadId, reason: null });
  await call;
  assert.ok(a.closed);
  assert.ok(!b.closed);
  assert.equal(store.codex.thread({ id: "a" })?.threadId, threadId);
  assert.equal(client.calls.some((c) => c.method === "turn/start"), false);
});

test("a voice deadline stops the native session and releases the Agent slot", async (t) => {
  const { runtime, client, a } = await nativeAgents(t, { turnTimeoutMs: 20, interruptTimeoutMs: 10 });
  const call = runtime.call({ id: "a" }, defaults, {
    id: "deadline", name: "Test", signal: new AbortController().signal, offer: "offer",
    answer: async () => assert.fail("Unexpected answer"),
  });
  await assert.rejects(call, /ten-minute limit/);
  assert.equal(client.calls.filter((c) => c.method === "thread/realtime/stop").length, 1);
  assert.ok(a.closed);
  client.onTurn = (params, id) => client.complete(params.threadId, id, "available");
  assert.equal((await runtime.run({ id: "a" }, defaults, "afterwards")).text, "available");
});
