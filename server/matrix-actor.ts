import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import timers from "node:timers/promises";
import { cancelRequest, threadReply, type Route } from "./conversation.js";
import { validateDocument } from "./documents.js";
import { gmailProof } from "./gmail.js";
import type { FamilyAgents } from "./family.js";
import { RoutingDenied, type Gateway } from "./gateway.js";
import { notice } from "./reply.js";
import type { Agent } from "./store.js";
import type { ScheduledDelivery } from "./task-actor.js";
import { AppError, image, required } from "./validation.js";

type Status = { event: "status"; agent_id: string; status: string; error?: string };
type Message = {
  event?: "message"; agent_id: string; sender: string; room_id: string; event_id: string;
  body: string; is_direct: boolean; members: string[]; thread_root_id?: string; thread_root_body?: string;
  rejected?: string; media?: unknown; document?: unknown;
};

const pendingDelivery = "Reply delivery pending:";

/** One gateway, independent delivery and connection state for each Matrix account. */
export class MatrixActor {
  private readonly online = new Set<string>();
  private readonly connecting = new Map<string, Promise<void>>();
  private readonly disconnecting = new Set<string>();
  private readonly reconnecting = new Map<string, string | null>();
  private readonly sending = new Map<string, Promise<boolean>>();
  private readonly shutdown = new AbortController();
  private retry?: NodeJS.Timeout;
  private recovering?: Promise<void>;

  constructor(private gateway: Gateway, private family: FamilyAgents) {
    for (const a of this.store.agents()) if (a.status === "Running") this.online.add(a.id);
    gateway.on("event", (event: Status | Message) => {
      if (family.closing || !event.agent_id) return;
      if (event.event === "status") this.status(event);
      else if (event.event === "message") void this.receive(event).catch((error) => {
        this.store.status(event.agent_id, "Error", family.error(error));
      });
    });
    gateway.on("crash", () => {
      this.online.clear();
      if (this.retry && !family.closing && !this.recovering)
        this.recovering = this.recover().finally(() => { this.recovering = undefined; });
    });
  }

  private get store() { return this.family.store; }
  get ready() { return this.gateway.ready; }
  connected(id: string) { return this.ready && this.online.has(id) && !this.disconnecting.has(id); }

  async start() {
    await this.gateway.start();
    this.retry = setInterval(() => {
      if (this.family.paused || !this.ready) return;
      for (const id of this.online) {
        void this.flush(id).then((sent) => {
          if (sent && !this.family.paused && this.store.host.ready("agent", id, 1).length)
            return this.family.send(id, { type: "inbox" });
        }).catch(() => {});
      }
    }, 15_000);
    this.retry.unref();
  }

  private async recover() {
    for (const a of this.store.agents()) if (a.desired && !a.error) {
      const error = "Matrix Gateway disconnected. Reconnecting.";
      this.reconnecting.set(a.id, error);
      this.store.status(a.id, "Stopped", error);
    }
    for (let ms = 1000; !this.family.closing; ms = Math.min(30_000, ms * 2)) {
      try {
        await timers.setTimeout(ms, undefined, { signal: this.shutdown.signal });
        if (this.family.paused) continue;
        await this.gateway.start();
        if (!this.family.paused) {
          // Transport recovery must neither wait for a model slot nor clear a runtime failure.
          await Promise.allSettled(this.store.agents().filter((a) => a.desired).map(async (agent) => {
            try {
              await this.connect(agent);
              this.status({ event: "status", agent_id: agent.id, status: "running" });
            } catch (error) {
              this.status({ event: "status", agent_id: agent.id, status: "error", error: this.family.error(error) });
            }
          }));
        }
        if (this.ready) return;
      } catch { /* An unavailable child must not abandon durable work. */ }
    }
  }

  async close() {
    this.shutdown.abort();
    clearInterval(this.retry);
    await this.recovering;
    await this.gateway.close();
  }

  connect(a: Agent) {
    const active = this.connecting.get(a.id);
    if (active) return active;
    const starting = this.startClient(a).finally(() => { this.connecting.delete(a.id); });
    this.connecting.set(a.id, starting);
    return this.store.host.track(starting);
  }

  private async startClient(a: Agent) {
    const id = a.id;
    if (this.disconnecting.has(id)) return;
    this.archive(id);
    const dir = join(this.store.dir, "matrix", id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await this.gateway.request("start", {
      agent_id: id, homeserver: this.store.settings().homeserver, matrix_id: a.matrix_id,
      password: this.store.password(id), owner_id: this.store.person(a.person_id).matrix_id,
      store_path: dir, display_name: a.display_name, avatar: a.avatar ? JSON.parse(a.avatar) : null,
    });
    this.online.add(id);
  }

  async disconnect(id: string) {
    this.disconnecting.add(id);
    try {
      await Promise.allSettled([this.connecting.get(id), this.sending.get(id)]);
      await this.gateway.request("stop", { agent_id: id });
      this.online.delete(id);
      this.reconnecting.delete(id);
      this.store.status(id, "Stopped");
    } finally { this.disconnecting.delete(id); }
  }

  /** A reset committed just before a crash must be finished before starting a replacement client. */
  archive(id: string) {
    if (!this.store.db.prepare("SELECT 1 FROM matrix_resets WHERE agent_id=?").get(id)) return;
    const current = join(this.store.dir, "matrix", id);
    if (existsSync(current)) {
      const archive = join(this.store.dir, "matrix-archives");
      mkdirSync(archive, { recursive: true, mode: 0o700 });
      renameSync(current, join(archive, `${id}-${randomUUID()}`));
    }
    this.store.db.prepare("DELETE FROM matrix_resets WHERE agent_id=?").run(id);
  }

  private status(event: Status) {
    const id = event.agent_id;
    if (this.disconnecting.has(id) || event.status === "starting") return;
    const a = this.store.db.prepare("SELECT status,error FROM agents WHERE id=? AND desired=1").get(id);
    if (!a) return;
    const state = event.status.toLowerCase(), running = state === "running";
    if (running) this.online.add(id);
    else this.online.delete(id);
    const recovered = a.status === "Stopped" && this.reconnecting.get(id) === a.error;
    this.reconnecting.delete(id);
    if (!recovered && (a.status === "Error" || a.error)) return;
    const error = event.error ? this.family.error(event.error) : null;
    this.store.status(id, running ? "Running" : state === "error" ? "Error" : "Stopped", error);
    if (state === "reconnecting") this.reconnecting.set(id, error);
    if (running && recovered && !this.family.paused)
      void this.family.send(id, { type: "inbox" }).catch((error) => this.store.status(id, "Error", this.family.error(error)));
  }

  receive(event: Message) {
    return this.store.host.track(this.admit(event));
  }

  private async admit(e: Message) {
    const { family, store } = this;
    if (family.closing) return;
    const a = store.agent(e.agent_id), route = store.scope(a.id, e.room_id);
    if (!a.desired || e.sender !== route.owner_matrix_id || e.sender === a.matrix_id || e.is_direct !== true ||
        !Array.isArray(e.members) || e.members.length !== 2 || !e.members.includes(e.sender) || !e.members.includes(a.matrix_id) ||
        typeof e.event_id !== "string" || typeof e.room_id !== "string" ||
        (e.thread_root_id !== undefined && (typeof e.thread_root_id !== "string" ||
          !e.thread_root_id.startsWith("$") || e.thread_root_id === e.event_id))) return;

    let rejection: string | undefined;
    try {
      if (e.rejected !== undefined) throw new AppError(400, required(e.rejected, "Incoming attachment error", 1024));
      if (e.document != null && e.media) throw new AppError(400, "Send one document or one image in a message.");
      if (e.media) image(e.media);
      if (e.document != null) e = { ...e, document: validateDocument(e.document) };
      if (typeof e.body !== "string" || e.body.length > 65536)
        throw new AppError(400, "The incoming message exceeds the text limit.");
    } catch (error) { rejection = family.error(error); }

    const fresh = store.transaction(() => {
      if (!rejection) {
        const proof = !e.document && !e.media && gmailProof(e.body);
        const root = typeof e.thread_root_body === "string" && !gmailProof(e.thread_root_body) ? e.thread_root_body : undefined;
        const payload = proof ? { body: "", gmail_proof: proof, thread_root_id: e.thread_root_id }
          : { ...e, gmail_proof: undefined, thread_root_body: root };
        return store.enqueue(a.id, e.event_id, e.room_id, payload);
      }
      if (!store.enqueue(a.id, e.event_id, e.room_id, { body: "", rejected: rejection }, "rejected")) return false;
      notice(store, a.id, e.room_id, `${e.event_id}:rejected`, `I couldn't process this attachment: ${rejection}`,
        threadReply(e.thread_root_id, e.event_id));
      if (!a.error) store.status(a.id, a.status, rejection);
      return true;
    });
    const cancel = fresh && !rejection && !e.media && !e.document && cancelRequest.test(e.body.trim());
    const token = cancel ? family.activeTurn(a.id) : undefined;
    // A lost acknowledgement can cause a spool replay. The inbox receipt already owns this event.
    await this.gateway.request("ack_event", { agent_id: a.id, event_id: e.event_id }).catch(() => {});
    if (!fresh || family.paused || !this.connected(a.id) || !store.current(route)) return;
    if (rejection) { await this.flush(a.id); return; }
    if (cancel) {
      const mail = store.host.ready("agent", a.id).find((mail) => mail.key === e.event_id);
      const item = mail && store.incoming(mail);
      if (!item) return;
      await this.validate(route);
      if (!family.paused) await family.send(a.id, { type: "cancel", item, token });
    } else await family.send(a.id, { type: "inbox", fresh: true });
  }

  async validate(route: Route) {
    const check = () => {
      if (!this.connected(route.agent_id)) throw new Error("The Matrix Gateway is unavailable.");
      if (!this.store.current(route)) throw new Error("The Matrix account changed.");
    };
    check();
    const room = await this.gateway.request("validate_room", { agent_id: route.agent_id, room_id: route.room_id });
    check();
    if (room?.is_direct !== true || room.encrypted !== true ||
        !Array.isArray(room.members) || room.members.length !== 2 ||
        !room.members.includes(route.agent_matrix_id) || !room.members.includes(route.owner_matrix_id))
      throw new RoutingDenied(502, "This room is no longer an encrypted owner-only direct message.");
  }

  typing(route: Route, signal: AbortSignal) {
    let pending: Promise<unknown> | undefined, stopping: Promise<void> | undefined;
    const send = (typing: boolean) => this.gateway.request("set_typing",
      { agent_id: route.agent_id, room_id: route.room_id, typing }, 3000).catch(() => {});
    const refresh = () => {
      if (stopping || pending || this.family.closing || signal.aborted) return;
      pending = send(true).finally(() => { pending = undefined; });
    };
    const timer = setInterval(refresh, 8000);
    timer.unref();
    const stop = () => {
      if (stopping) return stopping;
      clearInterval(timer);
      signal.removeEventListener("abort", abort);
      stopping = (async () => { await pending; await send(false); })();
      return stopping;
    };
    const abort = () => { void stop(); };
    signal.addEventListener("abort", abort, { once: true });
    refresh();
    return stop;
  }

  private valid(route: Route, task?: ScheduledDelivery, binding?: string) {
    if (!this.store.current(route)) return false;
    if (binding && this.store.gmailBinding(route) !== binding) return false;
    if (!task) return true;
    if (task.agent_id !== route.agent_id || task.room_id !== route.room_id || !this.store.current(task)) return false;
    const current = this.store.schedules.get(task, task.id);
    return !!current && current.state !== "cancelled" && current.version === (task.version ?? 1);
  }

  flush(id: string): Promise<boolean> {
    if (this.family.paused || !this.connected(id)) return Promise.resolve(false);
    const active = this.sending.get(id);
    // A producer may append just after the previous drain observed an empty mailbox.
    if (active) return active.then((ok) => ok && this.store.host.ready("matrix", id, 1).length ? this.flush(id) : ok);
    const delivery = this.deliver(id).finally(() => { this.sending.delete(id); });
    this.sending.set(id, delivery);
    return this.store.host.track(delivery);
  }

  private async deliver(id: string): Promise<boolean> {
    let delivered = false;
    while (!this.family.paused && this.connected(id)) {
      const [out] = this.store.outbox(id, 1);
      if (!out) {
        if (delivered && this.store.agent(id).error?.startsWith(pendingDelivery)) this.store.status(id, "Running");
        return true;
      }
      const route = out.mail.message;
      try {
        const p = JSON.parse(out.payload);
        if (!this.store.agent(id).desired) return false;
        if (route.room_id !== out.room_id || !this.valid(route, p.schedule_scope, p.gmail_binding)) { this.store.sent(out.mail); continue; }
        await this.validate(route);
        if (this.family.paused || !this.connected(id) || !this.store.agent(id).desired) return false;
        if (!this.valid(route, p.schedule_scope, p.gmail_binding)) { this.store.sent(out.mail); continue; }
        await this.gateway.request(p.media ? "send_media" : p.file ? "send_file" : "send_message", {
          agent_id: id, room_id: out.room_id, txn_id: out.id,
          thread_root_id: p.thread_root_id, reply_to_event_id: p.reply_to_event_id,
          ...(p.media ?? p.file ?? { text: p.text, markdown: p.markdown }),
        });
        this.store.sent(out.mail);
        delivered = true;
      } catch (error) {
        if (!this.store.current(route) || this.disconnecting.has(id)) return false;
        const prior = this.store.agent(id).error;
        if (!prior || prior.startsWith(pendingDelivery))
          this.store.status(id, "Error", `${pendingDelivery} ${this.family.error(error)}`);
        return false;
      }
    }
    return false;
  }

  async sendMessage(id: string, body: Record<string, unknown>) {
    if (this.store.agent(id).status !== "Running") throw new AppError(409, "Start the Agent first.");
    const room = required(body.room_id, "Room ID", 255);
    await this.validate(this.store.scope(id, room));
    const txn = required(body.txn_id, "Transaction ID", 255);
    const media = body.media ? image(body.media) : null;
    if (!media && !body.text) throw new AppError(400, "Text or an image is required.");
    const payload = media ? { media: { ...media, filename: "image.png" } } : { text: required(body.text, "Text") };
    const old = this.store.db.prepare("SELECT * FROM outbox WHERE id=?").get(txn);
    if (old && (old.agent_id !== id || old.room_id !== room || old.payload !== JSON.stringify(payload)))
      throw new AppError(409, "That transaction ID was already used for a different message.");
    if (!old) this.store.addOutbox(id, room, payload, txn);
    return { txn_id: txn, sent: await this.flush(id) };
  }
}
