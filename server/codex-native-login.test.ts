import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CodexActor } from "./codex-actor.js";
import { CodexClient } from "./codex-client.js";
import { Store } from "./store.js";

const binary = process.env.CODEX_BIN;
const defaults = { model: "gpt-6.1-terra", thinking_level: "low" };
const workspace = "fixture-workspace";

test("one native login serves two isolated App Servers and renews only once for concurrent 401s", {
  skip: !binary && "Set CODEX_BIN to run the native login regression.", timeout: 35_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-native-auth-"));
  const store = new Store(dir);
  const owner = store.addPerson("@owner:test", "Owner");
  for (const id of ["a", "b"])
    store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name) VALUES(?,?,?,?)").run(id, owner.id, `@${id}:test`, id);
  let logins = 0, revoked = false, expired = 0, unavailable = false, refreshDelay = 150, fixtureError: unknown;
  const grants: { access_token: string; refresh_token: string; id_token: string }[] = [];
  const refreshes: number[] = [];
  const attempts: { message: string; token: number; turn: string; status: number }[] = [];
  const verifier = randomUUID() + randomUUID();
  const apiKey = "sk-fixture-" + randomUUID();
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = () => [
    encode({ alg: "none", typ: "JWT" }),
    encode({ iss: origin, sub: "fixture-user", exp: Math.floor(Date.now() / 1000) + 3600,
      email: "fixture@example.test", jti: randomUUID(),
      "https://api.openai.com/auth": { chatgpt_account_id: workspace, chatgpt_user_id: "fixture-user", chatgpt_plan_type: "plus" } }),
    "fixture",
  ].join(".");
  const server = createServer((req, res) => {
    const json = (status: number, data: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    void (async () => {
      const path = new URL(req.url!, origin).pathname;
      let raw = "";
      for await (const part of req) raw += part;
      const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      if (path.endsWith("/deviceauth/usercode"))
        return json(200, { device_auth_id: "fixture", user_code: "TEST-ONLY", interval: "1" });
      if (path.endsWith("/deviceauth/token")) return json(200, {
        authorization_code: "fixture", code_verifier: verifier,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      });
      if (path === "/oauth/token") {
        if (body.grant_type === "authorization_code") {
          assert.ok(body.code === "fixture" && body.code_verifier === verifier);
          logins++;
        } else if (body.grant_type === "refresh_token") {
          const generation = grants.findIndex((g) => g.refresh_token === body.refresh_token) + 1;
          assert.equal(generation, grants.length, "a previous refresh token was reused");
          refreshes.push(generation);
          await delay(refreshDelay);
          if (unavailable) return json(500, { error: { code: "temporarily_unavailable" } });
        } else return json(400, { error: "unsupported_grant_type" });
        const grant = { access_token: token(), id_token: token(), refresh_token: randomUUID() };
        grants.push(grant);
        return json(200, { ...grant, expires_in: 3600, token_type: "Bearer" });
      }
      if (path === "/oauth/revoke") {
        revoked = body.token === grants.at(-1)?.refresh_token;
        return json(200, {});
      }
      if (path.endsWith("/accounts/check")) return json(200, { accounts: [
        { id: workspace, workspace_backend_origin: "https://chatgpt.com", account_routing_override: "NO_CONSTRAINT" },
      ] });
      if (path.endsWith("/config/bundle")) return json(200, {});
      if (path !== "/v1/responses") return json(404, {});
      const id = randomUUID();
      if (body.client_metadata["x-openai-subagent"] !== "memory_consolidation") {
        const meta = JSON.parse(body.client_metadata["x-codex-turn-metadata"]);
        const message = body.input.findLast((i: any) => i.role === "user").content[0].text;
        const generation = grants.findIndex((g) => req.headers.authorization === "Bearer " + g.access_token) + 1;
        if (message.endsWith("-key")) assert.ok(req.headers.authorization === "Bearer " + apiKey);
        else assert.ok(generation > 0 && req.headers["chatgpt-account-id"] === workspace);
        const status = generation > 0 && generation <= expired ? 401 : 200;
        attempts.push({ message, token: generation, turn: meta.turn_id, status });
        if (status === 401) return json(status, { error: { type: "invalid_request_error", code: "invalid_api_key", message: "Expired fixture token" } });
      }
      const item = { type: "message", id: "answer-" + id, role: "assistant", content: [{ type: "output_text", text: "OK" }] };
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end([
        { type: "response.created", response: { id } }, { type: "response.output_item.done", item },
        { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    })().catch((error) => { fixtureError = error; res.writeHead(500).end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const executable = join(dir, "fixture-cli");
  writeFileSync(executable, `#!/bin/sh
export CODEX_APP_SERVER_LOGIN_ISSUER=${origin}
export CODEX_REFRESH_TOKEN_URL_OVERRIDE=${origin}/oauth/token
export CODEX_REVOKE_TOKEN_URL_OVERRIDE=${origin}/oauth/revoke
exec '${binary!.replaceAll("'", "'\\''")}' "$@"
`, { mode: 0o700 });
  const workers = new Map<string, CodexClient>();
  const connection = (agentId?: string) => {
    const client = new CodexClient(dir, { binary: agentId ? binary : executable, agentId });
    if (agentId) workers.set(agentId, client);
    const args = (client as any).arguments.bind(client);
    (client as any).arguments = () => [
      ...args(), "-c", 'model_provider="local_fixture"', "-c", 'model_providers.local_fixture.name="Local fixture"',
      "-c", `model_providers.local_fixture.base_url="${origin}/v1"`, "-c", 'model_providers.local_fixture.wire_api="responses"',
      "-c", "model_providers.local_fixture.requires_openai_auth=true", "-c", "model_providers.local_fixture.supports_websockets=false",
      "-c", "features.enable_request_compression=false", "-c", `chatgpt_base_url="${origin}/backend-api"`,
      "-c", `openai_base_url="${origin}/v1"`, "-c", "analytics.enabled=false",
    ];
    const request = client.request.bind(client);
    client.request = (method, params: any) => request(method, params?.modelProvider === "openai"
      ? { ...params, modelProvider: "local_fixture" } : params);
    return client;
  };
  const client = connection();
  const runtime = new CodexActor(store, { client, agentClient: connection, turnTimeoutMs: 10_000 });
  t.after(async () => {
    await runtime.close();
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const signedIn = Promise.withResolvers<void>();
  runtime.onAuthenticationChanged = () => signedIn.resolve();
  await runtime.login({ type: "codexDeviceCode", version: (await runtime.account()).version });
  await signedIn.promise;
  assert.equal((await runtime.account()).authenticated, true);
  const send = (id: string, topic: string) => runtime.run({ id }, defaults, id + "-" + topic);
  const both = (topic: string) => Promise.all(["a", "b"].map((id) => send(id, topic)));
  assert.deepEqual(await both("first"), [{ text: "OK" }, { text: "OK" }]);
  assert.equal(logins, 1);
  assert.equal(new Set([client, ...workers.values()].map((c) => (c as any).child.pid)).size, 3);
  assert.equal(new Set([client, ...workers.values()].map((c) => c.homeDir)).size, 3);
  for (const peer of [client, ...workers.values()]) {
    const { config } = await peer.request<{ config: { features: Record<string, boolean> } }>("config/read", {});
    assert.equal(config.features.shell_tool, peer !== client);
    assert.equal(config.features.memories, peer !== client);
    assert.equal(config.features.shell_snapshot, false);
  }
  const threads = () => ["a", "b"].map((id) => store.codex.thread({ id })!.threadId);
  const initial = threads();
  assert.notEqual(initial[0], initial[1]);
  expired = 1;
  await both("concurrent");
  assert.deepEqual(refreshes, [1]);
  for (const id of ["a", "b"]) {
    const turns = attempts.filter((a) => a.message === id + "-concurrent");
    assert.deepEqual(turns.map((t) => [t.token, t.status]), [[1, 401], [2, 200]]);
    assert.equal(turns[0].turn, turns[1].turn);
  }
  await runtime.deactivate();
  await both("restart");
  assert.deepEqual(threads(), initial);
  assert.equal(logins, 1);
  expired = 2;
  await send("a", "renew");
  await send("b", "late");
  assert.deepEqual(refreshes, [1, 2]);
  expired = 3;
  unavailable = true;
  await Promise.all(["a", "b"].map((id) => assert.rejects(send(id, "unavailable"), /could not be renewed/)));
  assert.deepEqual(refreshes, [1, 2, 3]);
  await Promise.all(["a", "b"].map((id) => runtime.stopAgent(id)));
  assert.equal(attempts.filter((r) => r.message.endsWith("-unavailable")).length, 2);
  unavailable = false;
  await both("fresh");
  assert.deepEqual(refreshes, [1, 2, 3, 3]);
  assert.deepEqual(threads(), initial);
  const beforeSwitch = [...workers.values()];
  await runtime.login({ type: "apiKey", apiKey, version: (await runtime.account()).version });
  assert.ok(beforeSwitch.every((worker) => !worker.refreshTokens && !(worker as any).child));
  await both("key");
  assert.deepEqual(threads(), initial);
  for (const worker of workers.values()) {
    assert.equal(worker.refreshTokens, undefined);
    assert.equal(existsSync(join(worker.homeDir, "auth.json")), false);
  }
  await runtime.selectAuthMethod({ method: "codex", version: (await runtime.account()).version });
  await both("restored");
  assert.deepEqual(threads(), initial);
  assert.deepEqual(refreshes, [1, 2, 3, 3]);
  // Both callers have an eight-second callback budget. The login owner keeps
  // the slow rotation and can supply it to fresh work after those turns stop.
  expired = grants.length;
  refreshDelay = 9000;
  await Promise.all(["a", "b"].map((id) => assert.rejects(send(id, "slow"), /could not be renewed/)));
  await Promise.all(["a", "b"].map((id) => runtime.stopAgent(id)));
  assert.equal(attempts.filter((r) => r.message.endsWith("-slow")).length, 2);
  await both("after-delay");
  assert.deepEqual(refreshes, [1, 2, 3, 3, 4]);
  assert.ok(attempts.filter((r) => r.message.endsWith("-after-delay")).every((r) => r.status === 200 && r.token === 5));
  assert.deepEqual(threads(), initial);
  const account = await runtime.account();
  assert.ok(!JSON.stringify(account).includes(apiKey));
  assert.ok(!grants.some((g) => Object.values(g).some((secret) => JSON.stringify(account).includes(secret))));
  await runtime.logout(account.version);
  assert.ok(revoked);
  assert.equal(logins, 1);
  assert.equal(existsSync(join(client.homeDir, "auth.json")), false);
  for (const agent of workers.values()) {
    assert.equal(agent.refreshTokens, undefined);
    assert.equal(existsSync(join(agent.homeDir, "auth.json")), false);
    for (const file of readdirSync(agent.homeDir, { withFileTypes: true, recursive: true })) {
      if (!file.isFile()) continue;
      const data = readFileSync(join(file.parentPath, file.name));
      assert.ok(!data.includes(apiKey));
      assert.ok(!grants.some((g) => Object.values(g).some((secret) => data.includes(secret))));
    }
  }
  assert.ifError(fixtureError);
});
