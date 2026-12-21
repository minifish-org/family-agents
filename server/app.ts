import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { gmailCallback, gmailRedirect } from "./gmail.js";
import { serveStatic } from "@hono/node-server/serve-static";
import { AppError, matrixId, required } from "./validation.js";
import type { Settings } from "./store.js";
import type { FamilyAgents } from "./family.js";

export function homeserver(value: unknown) {
  const raw = required(value, "Matrix Server", 2048);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AppError(400, "Enter an HTTP or HTTPS Matrix Server URL.");
  }
  if (
    !["https:", "http:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw new AppError(
      400,
      "Matrix Server must be an HTTP(S) URL without credentials, query, or fragment.",
    );
  return raw.replace(/\/+$/, "");
}
export async function probe(server: string) {
  try {
    const r = await fetch(server + "/_matrix/client/versions", {
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!r.ok) throw new Error();
    const data = (await r.json()) as any;
    if (!Array.isArray(data.versions)) throw new Error();
  } catch {
    throw new AppError(
      400,
      "Cannot connect to that Matrix Server. Check its URL and network connection.",
    );
  }
}

export function createApp(m: FamilyAgents) {
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    if (m.closing)
      return c.json({ error: "The service is shutting down." }, 503);
    await next();
  });
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const origin = c.req.header("Origin");
      if (
        c.req.header("Sec-Fetch-Site") === "cross-site" ||
        (origin &&
          new URL(origin).host !== c.req.header("Host") &&
          origin !== process.env.PUBLIC_ORIGIN)
      )
        throw new AppError(
          403,
          "Open the control panel directly to make changes.",
        );
    }
    await next();
  });
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: 13 * 1024 * 1024,
      onError: (c) => c.json({ error: "Request is too large." }, 413),
    }),
  );
  app.onError((e, c) => {
    let status =
      e instanceof AppError
        ? e.status
        : typeof (e as any).status === "number"
          ? (e as any).status
          : 500;
    let message = e.message;
    if (message.includes("UNIQUE constraint")) {
      status = 409;
      message = "That Matrix account is already configured.";
    }
    if (message.includes("FOREIGN KEY constraint")) {
      status = 409;
      message = "This record is still in use.";
    }
    if (e instanceof SyntaxError) {
      status = 400;
      message = "Invalid JSON request.";
    }
    if (status === 500)
      message =
        "The operation failed. Check the service configuration and try again.";
    return c.json({ error: message }, status as any);
  });
  app.get("/api/health", (c) =>
    c.json(
      {
        status: m.matrix.ready && !m.closing ? "ready" : "unavailable",
        gateway: m.matrix.ready,
        runtime: "codex",
        agents: m.store
          .agents()
          .map((a) => ({ id: a.id, status: a.status, error: a.error })),
      },
      m.matrix.ready && !m.closing ? 200 : 503,
    ),
  );
  app.get("/api/people", (c) => c.json(m.store.people()));
  app.post("/api/people", async (c) => {
    const b = await c.req.json();
    const id = matrixId(b.matrix_id),
      s = m.store.settings();
    if (!s.homeserver)
      throw new AppError(400, "Configure Matrix Server in Settings first.");
    let name = id;
    try {
      const r = await fetch(
        `${s.homeserver}/_matrix/client/v3/profile/${encodeURIComponent(id)}`,
        { signal: AbortSignal.timeout(8000), redirect: "error" },
      );
      if (r.ok) {
        const p = (await r.json()) as any;
        if (typeof p.displayname === "string" && p.displayname.trim())
          name = p.displayname;
      }
    } catch {}
    return c.json(m.store.addPerson(id, name), 201);
  });
  app.delete("/api/people/:id", (c) => {
    m.store.person(c.req.param("id"));
    m.store.db.prepare("DELETE FROM people WHERE id=?").run(c.req.param("id"));
    return c.json({ ok: true });
  });
  const gmailPath = "/api/people/:id/gmail";
  const cookie = "family_gmail_setup";
  app.get(gmailPath, (c) => c.json(m.gmail.status(c.req.param("id"), getCookie(c, cookie))));
  app.post(gmailPath, async (c) => {
    const body = await c.req.json();
    if (m.paused) throw new AppError(503, "Try Gmail setup again after the service is ready.");
    const redirect = gmailRedirect(c.req.url);
    if (c.req.header("Origin") !== new URL(redirect).origin || body.redirect_uri !== redirect)
      throw new AppError(400, "The Gmail redirect does not match this panel. Check PUBLIC_ORIGIN and the Google client.");
    const setup = m.gmail.begin(c.req.param("id"), body, redirect);
    setCookie(c, cookie, setup.session, { httpOnly: true, path: "/api", sameSite: "Lax", maxAge: 600, secure: redirect.startsWith("https:") });
    return c.json({ url: setup.url });
  });
  app.get(gmailCallback, async (c) => {
    if (c.req.method !== "GET" || m.paused) return c.redirect("/?gmail=expired", 303);
    try {
      const person = await m.store.host.track(m.gmail.callback(new URL(c.req.url), getCookie(c, cookie), gmailRedirect(c.req.url)));
      return c.redirect(`/?gmail=${encodeURIComponent(person)}`, 303);
    } catch { return c.redirect("/?gmail=expired", 303); }
  });
  app.delete(gmailPath, async (c) => {
    const person = c.req.param("id");
    const body = await c.req.json();
    if (m.paused) throw new AppError(503, "Try again after the service is ready.");
    if (body.cancel === true) {
      m.gmail.cancel(person, getCookie(c, cookie) ?? "");
      deleteCookie(c, cookie, { path: "/api" });
      return c.json({ ok: true });
    }
    return c.json(await m.store.host.track(m.gmail.disconnect(person, body.version)));
  });
  app.get("/api/agents", (c) =>
    c.json(m.store.agents(c.req.query("person_id")).map((a) => m.public(a))),
  );
  app.get("/api/agents/:id", (c) =>
    c.json(m.public(m.store.agent(c.req.param("id")))),
  );
  app.get("/api/agents/:id/memory", async (c) => {
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    if (c.req.header("Sec-Fetch-Site") === "cross-site")
      throw new AppError(403, "Open the control panel directly to view memory.");
    return c.json(await m.memory(c.req.param("id")));
  });
  app.post("/api/agents", async (c) =>
    c.json(await m.create(await c.req.json()), 201),
  );
  app.put("/api/agents/:id", async (c) =>
    c.json(await m.edit(c.req.param("id"), await c.req.json())),
  );
  for (const op of ["start", "stop", "restart"] as const)
    app.post(`/api/agents/:id/${op}`, async (c) =>
      c.json(
        await m.lifecycle(c.req.param("id"), op, (await c.req.json()).version),
      ),
    );
  app.delete("/api/agents/:id", async (c) => {
    await m.delete(c.req.param("id"), (await c.req.json()).version);
    return c.json({ ok: true });
  });
  app.post("/api/agents/:id/send", async (c) =>
    c.json(await m.proactive(c.req.param("id"), await c.req.json())),
  );
  app.get("/api/settings", (c) => c.json(m.store.settings()));
  app.put("/api/settings", async (c) => {
    const b = (await c.req.json()) as Settings;
    return m.writeSettings(async () => {
      const old = m.store.settings();
      if (old.version !== b.version)
        throw new AppError(
          409,
          "Settings changed in another browser. Reload before saving.",
        );
      if ("provider" in b || "runtime" in b)
        throw new AppError(400, "Runtime and provider selection have been removed. Reload Settings.");
      const server = homeserver(b.homeserver);
      if (server !== old.homeserver) await probe(server);
      return c.json(await m.configure({
        version: b.version, homeserver: server,
        model: required(b.model, "Default Model", 255),
        thinking_level: typeof b.thinking_level === "string" ? b.thinking_level : "",
      }));
    });
  });
  app.get("/api/models", async (c) => c.json(await m.codex.models()));
  app.post("/api/model-selection", async (c) => {
    const b = await c.req.json();
    return c.json(await m.codex.selection({
      model: required(b.model, "Model", 255),
      thinking_level: typeof b.thinking_level === "string" ? b.thinking_level : "",
    }));
  });
  app.get("/api/codex/account", async (c) => c.json(await m.codex.account()));
  app.post("/api/codex/auth-method", async (c) => {
    const body = await c.req.json();
    if (!["siwc", "codex", "apiKey"].includes(body.method))
      throw new AppError(400, "Choose a saved Codex connection.");
    return c.json(await m.codex.selectAuthMethod({ method: body.method, version: body.version }));
  });
  app.post("/api/codex/login", async (c) => {
    const body = await c.req.json();
    if (!["apiKey", "chatgpt", "codex", "codexDeviceCode"].includes(body.type))
      throw new AppError(400, "Choose Sign in with ChatGPT, Codex Native Login, or an API key.");
    return c.json(await m.codex.login({
      type: body.type, version: body.version,
      ...(body.type === "chatgpt" ? {
        newAccount: body.newAccount === true,
        ...(body.registrationId === undefined ? {} : { registrationId: required(body.registrationId, "ChatGPT account", 256) }),
      } : {}),
      ...(body.type === "apiKey" ? { apiKey: required(body.apiKey, "API key", 16384) } : {}),
    }));
  });
  app.post("/api/codex/login/callback", async (c) => {
    const body = await c.req.json();
    await m.codex.submitLogin({
      version: body.version,
      loginId: required(body.loginId, "Sign-in request", 256),
      callbackUrl: required(body.callbackUrl, "Full callback URL", 32768),
    });
    return c.json({ ok: true });
  });
  app.delete("/api/codex/account", async (c) => {
    return c.json(await m.codex.logout((await c.req.json()).version));
  });
  app.post("/api/codex/login/cancel", async (c) => {
    await m.codex.cancelLogin((await c.req.json()).version);
    return c.json({ ok: true });
  });
  app.all("/api/*", (c) => c.json({ error: "Unknown API route." }, 404));
  app.get("/source.tar.gz", serveStatic({ path: "./dist/source.tar.gz" }));
  app.use("/assets/*", serveStatic({ root: "./dist/web" }));
  app.get("*", serveStatic({ path: "./dist/web/index.html" }));
  return app;
}
