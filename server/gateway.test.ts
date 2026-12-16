import { createServer } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { Gateway, RoutingDenied } from "./gateway.js";

test("Gateway IPC correlates requests and rejects work safely after child termination", async () => {
  const directory = mkdtempSync(join(tmpdir(), "family-ipc-"));
  const binary = join(directory, "gateway.mjs");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line);
  if(request.op==='crash'){process.stdin.destroy();process.exit(1);}
  if(request.op==='validate_room') {
    const error = {code:request.failure, message:'Room validation failed.'};
    process.stdout.write(JSON.stringify({v:1,id:request.id,ok:false,error})+'\\n');
    return;
  }
  process.stdout.write(JSON.stringify({v:1,id:request.id,ok:true,result:{ready:true,echo:request.op}})+'\\n');
  if(request.op==='shutdown')process.exit(0);
});
`,
    { mode: 0o700 },
  );
  const gateway = new Gateway(binary);
  try {
    await gateway.start();
    assert.equal(gateway.ready, true);
    const [a, b] = await Promise.all([
      gateway.request("one"),
      gateway.request("two"),
    ]);
    assert.equal(a.echo, "one");
    assert.equal(b.echo, "two");
    await assert.rejects(gateway.request("validate_room", { failure: "routing_denied" }), RoutingDenied);
    await assert.rejects(gateway.request("validate_room", { failure: "matrix_error" }),
      (error: unknown) => error instanceof Error && !(error instanceof RoutingDenied));
    const crash = once(gateway, "crash");
    await assert.rejects(gateway.request("crash", {}, 1000));
    await crash;
    assert.equal(gateway.ready, false);
    await assert.rejects(gateway.request("after-crash"), /unavailable/);
    await gateway.start();
    assert.equal((await gateway.request("restored")).echo, "restored");
  } finally {
    await gateway.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a late gateway event from a previous client cannot enter its replacement's mailbox", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "family-ipc-"));
  const binary = join(directory, "gateway.mjs");
  writeFileSync(binary, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const write = msg => process.stdout.write(JSON.stringify({v:1,...msg})+'\\n');
let old;
createInterface({input:process.stdin}).on('line', line => {
  const {agent_id, id, op, connection_id} = JSON.parse(line);
  if (op === 'stop') old = connection_id;
  if (op === 'start' && old) {
    for (const origin of [old, undefined, connection_id]) {
      write({agent_id, event:'message', connection_id:origin, body:origin === old ? 'retired' : origin ? 'current' : 'missing'});
    }
  }
  write({id, ok:true, result:{connection_id}});
  if (op === 'shutdown') process.exit(0);
});`, { mode: 0o700 });
  const gateway = new Gateway(binary);
  t.after(async () => { await gateway.close(); rmSync(directory, { recursive: true, force: true }); });
  const events: string[] = [];
  gateway.on("event", (event) => events.push(event.body));
  await gateway.start();
  const agent = { agent_id: "a" };
  const first = await gateway.request("start", agent);
  assert.equal((await gateway.request("ack_event", agent)).connection_id, first.connection_id);
  await gateway.request("stop", agent);
  const second = await gateway.request("start", agent);
  assert.notEqual(first.connection_id, second.connection_id);
  assert.deepEqual(events, ["current"]);
});

test("the release Gateway never logs or returns a credential echoed in a login rejection", {
  skip: !process.env.GATEWAY_BIN && "Set GATEWAY_BIN to test the built Matrix Gateway.", timeout: 15_000,
}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "family-login-rejection-"));
  const gateway = new Gateway();
  const password = "dummy-" + crypto.randomUUID();
  let received = false, diagnostics = "";
  const homeserver = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url?.endsWith("/versions")) return response.end(JSON.stringify({ versions: ["v1.8", "v1.12"] }));
    if (request.url?.endsWith("/login") && request.method === "POST") {
      let body = "";
      for await (const bytes of request) body += bytes;
      received = JSON.parse(body).password === password;
      response.writeHead(403).end(JSON.stringify({ errcode: "M_FORBIDDEN", error: "Login denied for " + password }));
      return;
    }
    response.writeHead(404).end("{}");
  });
  t.after(async () => {
    await gateway.close();
    homeserver.closeAllConnections();
    homeserver.close();
    rmSync(directory, { recursive: true, force: true });
  });
  homeserver.listen(0, "127.0.0.1");
  await once(homeserver, "listening");
  const address = homeserver.address();
  assert.ok(address && typeof address === "object");
  await gateway.start();
  gateway.child!.stderr.unpipe(process.stderr);
  gateway.child!.stderr.on("data", (chunk) => { diagnostics += chunk; });
  gateway.on("event", (event) => { diagnostics += JSON.stringify(event); });
  const login = gateway.request("start", {
    agent_id: "test", homeserver: "http://127.0.0.1:" + address.port,
    matrix_id: "@bot:example.org", owner_id: "@owner:example.org", store_path: directory, password,
  });
  const reason = await login.then(() => assert.fail("Login should have failed"), (error) => String(error.message));
  await gateway.close();
  assert.ok(received);
  assert.equal(diagnostics.includes(password), false);
  assert.equal(reason.includes(password), false);
  assert.match(reason, /Matrix login (rejected|failed)/);
});
