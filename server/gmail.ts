import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Route } from "./conversation.js";
import type { Store } from "./store.js";
import type { ToolAccessChange } from "./task-actor.js";
import { AppError, required } from "./validation.js";

export const gmailCallback = "/api/gmail/oauth/callback";
const scope = "https://www.googleapis.com/auth/gmail.readonly";
const api = "https://gmail.googleapis.com/gmail/v1/users/me/";
const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const expired = () => new AppError(400, "This Gmail setup expired or changed. Start again from the Person’s Gmail settings.");
const unavailable = () => new AppError(403, "Gmail access is unavailable. Check this Person’s Gmail connection and confirm the Agent in this room.");
const revoked = () => new AppError(401, "Google revoked or declined Gmail access. Reconnect Gmail in this Person’s settings.");
const failed = () => new AppError(502, "Gmail could not complete the request. Check the Gmail API and try again.");

type Client = { client_id: string; client_secret: string };
type Credentials = Client & { refresh_token: string };
type Access = { token: string; until: number };
type Pending = {
  person: string; route: Route; client: Client; redirect: string; session: string; state: string;
  verifier: string; expires: number; controller: AbortController; previous?: string;
  ready?: { email: string; proof: string; credentials: Credentials; access: Access };
  error?: string;
};
type Connection = {
  agent: string; controller: AbortController; access?: Access; refreshing?: Promise<Access>;
};
export type GmailReader = (id: string | null, params: URLSearchParams) => Promise<Record<string, unknown>>;

// A private browser hands this single-use proof to the verified Matrix owner. Persist only its digest.
export function gmailProof(text: string) {
  const code = text.trim().toUpperCase();
  return /^GMAIL-[A-F0-9]{24}$/.test(code) ? hash(code) : undefined;
}

export function gmailRedirect(requestUrl: string, origin = process.env.PUBLIC_ORIGIN) {
  const url = new URL(origin || requestUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((origin && url.origin !== origin) || url.username || url.password ||
      (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      (!loopback && (!url.hostname.includes(".") || isIP(url.hostname))))
    throw new AppError(400, "Use an HTTPS domain name or localhost. Set PUBLIC_ORIGIN when using a reverse proxy.");
  return url.origin + gmailCallback;
}

async function json(response: Response, limit: number): Promise<Record<string, unknown>> {
  if (!response.body) throw failed();
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel();
    throw new AppError(413, "The Google response exceeds the size limit.");
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) {
    limit -= chunk.byteLength;
    if (limit < 0) throw new AppError(413, "The Gmail response is too large to read safely. Narrow the search.");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failed();
  return value;
}

/** One read-only grant per Person. Only a verified Matrix message can activate a pending grant. */
export class Gmail {
  private readonly pending = new Map<string, Pending>();
  private readonly connections = new Map<string, Connection>();

  constructor(private store: Store, private tasks: { receive(message: ToolAccessChange): void }, private http: typeof fetch = fetch) {}

  private existing(person: string) {
    return this.store.db.prepare("SELECT agent_id,binding AS version,secret IS NULL AS revoked FROM gmail_connections WHERE person_id=?")
      .get(person) as { agent_id: string; version: string; revoked: number } | undefined;
  }

  status(person: string, session?: string) {
    this.store.person(person);
    const connected = this.existing(person);
    const status = connected ? { connection: { ...connected, revoked: !!connected.revoked } } : {};
    const p = this.pending.get(person);
    if (!p || session !== p.session || !this.valid(p)) return status;
    if (p.error) return { ...status, error: p.error };
    if (p.ready) return { confirmation: { agent_id: p.route.agent_id, email: p.ready.email, code: p.ready.proof, expires: p.expires } };
    return status;
  }

  begin(person: string, body: Record<string, unknown>, redirect: string) {
    this.store.person(person);
    const old = this.existing(person);
    if (old?.version !== body.version || (old && (!old.revoked || old.agent_id !== body.agent_id)))
      throw new AppError(409, "This Gmail connection changed. Check the selected Agent and reload Gmail settings.");
    const agent = this.store.agent(required(body.agent_id, "Agent", 128));
    if (agent.person_id !== person || !agent.desired || !this.store.settings().homeserver)
      throw new AppError(400, "Choose a started Agent belonging to this Person.");
    if (body.consent !== true) throw new AppError(400, "Confirm how email will be processed before connecting.");
    const client = { client_id: required(body.client_id, "Google Client ID", 512),
      client_secret: required(body.client_secret, "Google Client Secret", 512) };
    if (!/^[a-zA-Z0-9-]+\.apps\.googleusercontent\.com$/.test(client.client_id) || /\s/.test(client.client_secret))
      throw new AppError(400, "Enter credentials for a Google Web application.");
    this.cancel(person);
    const p: Pending = {
      person, client, redirect, previous: old?.version, route: this.store.scope(agent.id, ""), session: random(), state: random(),
      verifier: random(), expires: this.store.now() + 600_000, controller: new AbortController(),
    };
    this.pending.set(person, p);
    const params = new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirect, response_type: "code", scope, access_type: "offline",
      prompt: "consent", state: p.state, code_challenge: hash(p.verifier), code_challenge_method: "S256",
    });
    return { session: p.session, url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` };
  }

  private valid(p: Pending) {
    return this.pending.get(p.person) === p && p.expires > this.store.now() && this.store.current(p.route)
      && this.store.agent(p.route.agent_id).person_id === p.person && this.existing(p.person)?.version === p.previous;
  }

  async callback(url: URL, session: string | undefined, redirect: string) {
    const q = url.searchParams;
    const p = [...this.pending.values()].find((p) => p.session === session);
    if (!p || !this.valid(p) || !p.state || q.getAll("state").length !== 1 || q.get("state") !== p.state ||
        p.redirect !== redirect || url.pathname !== gmailCallback) throw expired();
    p.state = ""; // Consume before any external effect.
    const signal = p.controller.signal;
    try {
      if (q.has("error") || q.getAll("code").length !== 1)
        throw new AppError(400, "Google did not approve Gmail access. Start again to grant read-only access.");
      const initial = await this.tokens({ ...p.client, grant_type: "authorization_code",
        code: required(q.get("code"), "Google authorization", 8192), redirect_uri: p.redirect, code_verifier: p.verifier }, signal);
      if (!initial.refresh) throw new AppError(400, "Google did not provide offline access. Reconnect and approve read-only access.");
      if (!this.valid(p)) throw expired();
      // An interactive access token alone does not establish that unattended checks will work.
      const renewed = await this.tokens({ ...p.client, grant_type: "refresh_token", refresh_token: initial.refresh }, signal);
      if (!this.valid(p)) throw expired();
      const profile = await this.get("profile?fields=emailAddress", renewed.access.token, signal);
      if (!this.valid(p)) throw expired();
      if (typeof profile.emailAddress !== "string" || profile.emailAddress.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(profile.emailAddress)) throw failed();
      if (p.previous) {
        const old = this.store.db.prepare("SELECT mailbox FROM gmail_connections WHERE binding=? AND secret IS NULL").get(p.previous);
        if (!old || this.store.decrypt("mailbox:" + p.person, old.mailbox as Uint8Array) !== profile.emailAddress.toLowerCase())
          throw new AppError(400, "Reconnect the original Gmail account to keep your tasks. Disconnect first to switch mailboxes.");
      }
      p.ready = {
        email: profile.emailAddress, proof: "GMAIL-" + randomBytes(12).toString("hex").toUpperCase(),
        credentials: { ...p.client, refresh_token: renewed.refresh ?? initial.refresh }, access: renewed.access,
      };
    } catch (error) {
      if (!this.valid(p)) throw expired();
      p.error = error instanceof AppError ? error.message : failed().message;
    }
    return p.person;
  }

  /** Called inside the owner inbox transaction after authoritative room validation. */
  confirm(route: Route, proof: string) {
    const person = this.store.agent(route.agent_id).person_id;
    const p = this.pending.get(person);
    if (!p?.ready || !this.valid(p) || !this.store.current(route) || p.route.agent_id !== route.agent_id ||
        !route.room_id || gmailProof(p.ready.proof) !== proof) return;
    const binding = randomUUID();
    const secret = this.store.encrypt(`gmail:${person}:${binding}`, JSON.stringify(p.ready.credentials));
    const identity = [person, route.agent_id, route.homeserver, route.agent_matrix_id, route.owner_matrix_id, route.room_id];
    if (p.previous) {
      const replacement = this.store.db.prepare(`UPDATE gmail_connections SET binding=?,secret=? WHERE person_id=? AND agent_id=?
        AND homeserver=? AND agent_matrix_id=? AND owner_matrix_id=? AND room_id=? AND binding=? AND secret IS NULL`)
        .run(binding, secret, ...identity, p.previous);
      if (!replacement.changes) return;
      this.tasks.receive({ type: "grantReconnected", agentId: route.agent_id, previous: p.previous, binding });
    } else {
      const mailbox = this.store.encrypt("mailbox:" + person, p.ready.email.toLowerCase());
      this.store.db.prepare(`INSERT INTO gmail_connections(person_id,agent_id,homeserver,agent_matrix_id,owner_matrix_id,
        room_id,binding,mailbox,secret) VALUES(?,?,?,?,?,?,?,?,?)`).run(...identity, binding, mailbox, secret);
    }
    // Retire the proof only once the receipt, grant and confirmation have committed.
    return { binding, reconnected: !!p.previous, committed: () => {
      this.connections.set(binding, { agent: route.agent_id, controller: new AbortController(), access: p.ready!.access });
      this.pending.delete(person);
    } };
  }

  expire() {
    for (const p of this.pending.values()) if (p.expires <= this.store.now()) this.cancel(p.person);
  }

  cancel(person: string, session?: string) {
    const p = this.pending.get(person);
    if (!p || (session !== undefined && p.session !== session)) return;
    p.controller.abort();
    this.pending.delete(person);
  }

  retire(agent: string) {
    for (const p of this.pending.values()) if (p.route.agent_id === agent) this.cancel(p.person);
    for (const [binding, value] of this.connections) if (value.agent === agent) {
      value.controller.abort();
      this.connections.delete(binding);
    }
  }

  /** Remove the grant in the identity change transaction. Abort live readers only after commit. */
  forget(agent: string) {
    this.store.db.prepare("DELETE FROM gmail_connections WHERE agent_id=?").run(agent);
  }

  close() {
    for (const p of this.pending.values()) this.cancel(p.person);
    for (const value of this.connections.values()) value.controller.abort();
    this.connections.clear();
  }

  private credentials(binding: string): Credentials {
    const row = this.store.db.prepare("SELECT person_id,secret FROM gmail_connections WHERE binding=?").get(binding);
    if (!row?.secret) throw unavailable();
    try { return JSON.parse(this.store.decrypt(`gmail:${row.person_id}:${binding}`, row.secret as Uint8Array)); }
    catch { throw new AppError(500, "Gmail credentials could not be opened."); }
  }

  async disconnect(person: string, version: unknown) {
    const row = this.existing(person);
    if (!row || row.version !== version) throw new AppError(409, "This Gmail connection has changed. Reload Gmail settings.");
    let token: string | undefined;
    try { token = this.credentials(row.version).refresh_token; } catch { /* Local disconnect must always work. */ }
    this.store.transaction(() => {
      this.store.db.prepare("DELETE FROM gmail_connections WHERE binding=?").run(row.version);
      this.tasks.receive({ type: "grantDisconnected", agentId: row.agent_id, binding: row.version });
    });
    this.retire(row.agent_id);
    if (!token) return { revoked: !!row.revoked };
    try {
      const response = await this.http("https://oauth2.googleapis.com/revoke", {
        method: "POST", body: new URLSearchParams({ token }), redirect: "error", signal: AbortSignal.timeout(8000),
      });
      await response.body?.cancel();
      return { revoked: response.ok };
    } catch { return { revoked: false }; }
  }

  private async tokens(form: Record<string, string>, signal: AbortSignal) {
    try {
      const response = await this.http("https://oauth2.googleapis.com/token", {
        method: "POST", body: new URLSearchParams(form), redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      });
      const data = await json(response, 64 * 1024);
      if (!response.ok) {
        if (data.error === "invalid_grant" || data.error === "invalid_client") throw revoked();
        throw failed();
      }
      if ((data.scope !== undefined || form.grant_type === "authorization_code") && data.scope !== scope)
        throw new AppError(401, "Grant only Gmail read-only access with a dedicated Google client.");
      if (data.token_type !== "Bearer" || typeof data.access_token !== "string" || !data.access_token ||
          typeof data.expires_in !== "number" || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 ||
          (data.refresh_token !== undefined && (typeof data.refresh_token !== "string" || !data.refresh_token))) throw failed();
      return { access: { token: data.access_token, until: this.store.now() + data.expires_in * 1000 },
        refresh: data.refresh_token as string | undefined };
    } catch (error) {
      signal.throwIfAborted();
      throw error instanceof AppError ? error : failed();
    }
  }

  private async get(path: string, token: string, signal: AbortSignal) {
    try {
      const response = await this.http(api + path, {
        headers: { Authorization: `Bearer ${token}` }, redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      });
      if (!response.ok) await response.body?.cancel();
      if (response.status === 401) throw revoked();
      if (response.status === 403) throw new AppError(403, "Google denied this Gmail request. Check the Gmail API, permissions and quota.");
      if (!response.ok) throw failed();
      return await json(response, 4 * 1024 * 1024);
    } catch (error) {
      signal.throwIfAborted();
      throw error instanceof AppError ? error : failed();
    }
  }

  private async refresh(route: Route, binding: string, session: Connection) {
    const credentials = this.credentials(binding);
    const result = await this.tokens({ ...credentials, grant_type: "refresh_token" }, session.controller.signal);
    if (this.store.gmailBinding(route) !== binding) throw unavailable();
    if (result.refresh) {
      const person = this.store.agent(route.agent_id).person_id;
      const secret = this.store.encrypt(`gmail:${person}:${binding}`, JSON.stringify({ ...credentials, refresh_token: result.refresh }));
      this.store.db.prepare("UPDATE gmail_connections SET secret=? WHERE binding=?").run(secret, binding);
    }
    return session.access = result.access;
  }

  reader(route: Route, binding: string, signal: AbortSignal): GmailReader {
    const deadline = AbortSignal.timeout(60_000);
    const check = () => {
      signal.throwIfAborted();
      if (deadline.aborted) throw new AppError(504, "The Gmail lookup timed out. Try again or narrow the query.");
      if (this.store.gmailBinding(route) !== binding) throw unavailable();
    };
    check();
    const session: Connection = this.connections.get(binding) ?? { agent: route.agent_id, controller: new AbortController() };
    this.connections.set(binding, session);
    const combined = AbortSignal.any([signal, session.controller.signal, deadline]);
    return async (id, params) => {
      if (id !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new AppError(400, "Use a message ID from Gmail search.");
      const path = `messages${id === null ? "" : "/" + id}?${params}`;
      for (let attempt = 0; ; attempt++) {
        check();
        let access = session.access;
        try {
          if (!access || access.until < this.store.now() + 60_000) {
            session.refreshing ??= this.refresh(route, binding, session).finally(() => { session.refreshing = undefined; });
            access = await session.refreshing;
          }
          check();
          const result = await this.get(path, access.token, combined);
          check();
          return result;
        } catch (error) {
          check();
          if (!(error instanceof AppError && error.status === 401)) throw error;
          if (access && attempt === 0 && access.until >= this.store.now() + 60_000) {
            if (access === session.access) session.access = undefined;
            continue;
          }
          this.store.db.prepare("UPDATE gmail_connections SET secret=NULL WHERE binding=?").run(binding);
          this.retire(route.agent_id);
          throw error;
        }
      }
    };
  }
}
