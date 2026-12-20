import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import timers from "node:timers/promises";
import { cancelRequest, threadReply, unsupportedFile, type Route } from "./conversation.js";
import { gmailProof } from "./gmail.js";
import type { FamilyAgents } from "./family.js";
import { notice } from "./reply.js";
import { RoutingDenied, type Gateway } from "./gateway.js";
import type { Agent, Transport } from "./store.js";
import type { ScheduledDelivery } from "./task-actor.js";
import { AppError, image, required, unsupportedAudio, validateMessageMedia } from "./validation.js";

type Status = { event: "status"; agent_id: string; status: string; error?: string };
type Incoming = {
  agent_id: string; sender: string; room_id: string; event_id: string;
  is_direct: boolean; members: string[]; thread_root_id?: string;
};
type Ring = Incoming & { event: "call"; call_id: string; timestamp: number; offer: string };
type Hangup = { event: "call_ended"; agent_id: string; call_id: string; room_id: string; event_id: string; failed: boolean };
type Live = { id: string; room: string; event: string; controller: AbortController; failure?: boolean };
type Message = Incoming & {
  event?: "message"; body: string; thread_root_body?: string;
  rejected?: string; media?: unknown; document?: unknown;
};

/** One gateway, independent delivery and connection state for each Matrix account. */
export class MatrixActor {
  private readonly calls = new Map<string, Live>();
  private readonly transport = new Map<string, Transport>();
  private readonly deliveryErrors = new Map<string, string>();
  private readonly connecting = new Map<string, Promise<boolean>>();
  private readonly disconnecting = new Set<string>();
  private readonly sending = new Map<string, Promise<boolean>>();
  private readonly shutdown = new AbortController();
  private retry?: NodeJS.Timeout;
  private recovering?: Promise<void>;

  constructor(private gateway: Gateway, private family: FamilyAgents) {
    this.store.observeMatrix(this.transport, this.deliveryErrors);
    gateway.on("event", (event: Status | Message | Ring | Hangup) => {
      if (family.closing || !event.agent_id) return;
      if (event.event === "status") this.status(event);
      else if (event.event === "call_ended") {
        const live = this.calls.get(event.agent_id);
        if (live && live.id === event.call_id && live.room === event.room_id && live.event === event.event_id) {
          live.failure = event.failed;
          live.controller.abort();
        }
      }
      else if (event.event === "call") void this.store.host.track(this.ring(event)).catch(() => {
        this.reportFailure(event.agent_id, new Error("Could not handle the incoming voice call."));
      });
      else if (event.event === "message") void this.receive(event).catch((error) => {
        this.reportFailure(event.agent_id, error);
      });
    });
    gateway.on("crash", () => {
      this.endCalls();
      for (const [id, account] of this.transport) if (account.state === "running")
        this.transport.set(id, { state: "reconnecting", error: "Matrix Gateway disconnected. Reconnecting." });
      if (this.retry && !family.closing && !this.recovering)
        this.recovering = this.recover().finally(() => { this.recovering = undefined; });
    });
  }

  private get store() { return this.family.store; }
  get ready() { return this.gateway.ready; }
  connected(id: string) { return this.ready && this.transport.get(id)?.state === "running" && !this.disconnecting.has(id); }

  private reportFailure(id: string, error: unknown) {
    if (!this.family.closing && this.connected(id))
      void this.family.send(id, { type: "fault", message: this.family.error(error) }).catch(() => {});
  }

  async start() {
    await this.gateway.start();
    this.retry = setInterval(() => {
      if (this.family.paused || !this.ready) return;
      for (const id of this.transport.keys()) {
        if (!this.connected(id)) continue;
        void this.flush(id).then((sent) => {
          if (sent && !this.family.paused && this.store.host.ready("agent", id, 1).length)
            return this.family.send(id, { type: "inbox" });
        }).catch(() => {});
      }
    }, 15_000);
    this.retry.unref();
  }

  private async recover() {
    for (let ms = 1000; !this.family.closing; ms = Math.min(30_000, ms * 2)) {
      try {
        await timers.setTimeout(ms, undefined, { signal: this.shutdown.signal });
        if (this.family.paused) continue;
        await this.gateway.start();
        if (!this.family.paused) {
          // Transport recovery must neither wait for a model slot nor clear a runtime failure.
          await Promise.allSettled(this.store.agents()
            .filter((a) => a.desired && this.transport.get(a.id)?.state !== "error")
            .map((agent) => this.connect(agent)));
        }
        if (this.ready) return;
      } catch { /* An unavailable child must not abandon durable work. */ }
    }
  }

  endCalls() {
    for (const call of this.calls.values()) call.controller.abort();
  }

  async close() {
    this.endCalls();
    this.shutdown.abort();
    clearInterval(this.retry);
    await this.recovering;
    await this.gateway.close();
  }

  connect(a: Agent) {
    const active = this.connecting.get(a.id);
    if (active) return active;
    if (this.disconnecting.has(a.id)) return Promise.resolve(false);
    // Only an explicit start may replace a terminal sync failure.
    if (this.transport.get(a.id)?.state === "error") this.transport.delete(a.id);
    const before = this.transport.get(a.id);
    const starting = this.startClient(a).then(() => {
      // A sync event may have arrived before the start acknowledgement.
      if (this.transport.get(a.id) === before) this.status({ event: "status", agent_id: a.id, status: "running" });
      return true;
    }, (error) => {
      if (this.transport.get(a.id) === before)
        this.status({ event: "status", agent_id: a.id, status: this.ready ? "error" : "reconnecting", error: this.family.error(error) });
      return false;
    }).finally(() => { this.connecting.delete(a.id); });
    this.connecting.set(a.id, starting);
    return this.store.host.track(starting);
  }

  private async startClient(a: Agent) {
    const id = a.id;
    this.archive(id);
    const dir = join(this.store.dir, "matrix", id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await this.gateway.request("start", {
      agent_id: id, homeserver: this.store.settings().homeserver, matrix_id: a.matrix_id,
      password: this.store.password(id), owner_id: this.store.person(a.person_id).matrix_id,
      store_path: dir, display_name: a.display_name, avatar: a.avatar ? JSON.parse(a.avatar) : null,
    });
  }

  async disconnect(id: string) {
    this.calls.get(id)?.controller.abort();
    this.disconnecting.add(id);
    try {
      await Promise.allSettled([this.connecting.get(id), this.sending.get(id)]);
      await this.gateway.request("stop", { agent_id: id });
      this.transport.delete(id);
      this.deliveryErrors.delete(id);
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
    if (!this.store.db.prepare("SELECT 1 FROM agents WHERE id=? AND desired=1").get(id)) return;
    const state = event.status.toLowerCase();
    if (state !== "running") this.calls.get(id)?.controller.abort();
    const previous = this.transport.get(id);
    if (previous?.state === "error") return;
    const error = event.error ? this.family.error(event.error) : null;
    this.transport.set(id, { state: state === "running" || state === "error" || state === "reconnecting" ? state : "stopped", error });
    if (state === "running" && previous?.state === "reconnecting" && !this.family.paused)
      void this.family.send(id, { type: "inbox" }).catch((error) => this.reportFailure(id, error));
  }

  receive(event: Message) {
    return this.store.host.track(this.admit(event));
  }

  private owner(e: Incoming) {
    const { store } = this;
    const a = store.agent(e.agent_id), route = store.scope(a.id, e.room_id);
    if (!a.desired || e.sender !== route.owner_matrix_id || e.sender === a.matrix_id || e.is_direct !== true ||
        !Array.isArray(e.members) || e.members.length !== 2 || !e.members.includes(e.sender) || !e.members.includes(a.matrix_id) ||
        typeof e.event_id !== "string" || typeof e.room_id !== "string" ||
        (e.thread_root_id !== undefined && (typeof e.thread_root_id !== "string" ||
          !e.thread_root_id.startsWith("$") || e.thread_root_id === e.event_id))) return;

    return { a, route };
  }

  private async ring(e: Ring) {
    const { store, family } = this;
    const id = e.agent_id;
    if (typeof e.call_id !== "string" || !e.call_id || typeof e.room_id !== "string") return;
    const active = this.calls.get(id);
    if (active?.id === e.call_id) return;
    const args = { agent_id: id, room_id: e.room_id, call_id: e.call_id };
    const end = (decline = false) => this.gateway.request("call_end", { ...args, decline }, 5000).catch(() => {});
    const owner = this.owner(e);
    const age = store.now() - e.timestamp;
    if (!owner || family.paused || !this.connected(id) || active || e.thread_root_id !== undefined ||
        !Number.isSafeInteger(e.timestamp) || age < -30_000 || age >= 90_000 ||
        !e.event_id.startsWith("$") || typeof e.offer !== "string" || !e.offer || Buffer.byteLength(e.offer) > 65536 ||
        !store.enqueue(id, e.event_id, e.room_id, { call: true }, "done")) {
      await end();
      return;
    }
    const { a, route } = owner;
    const controller = new AbortController();
    const live: Live = { id: e.call_id, room: e.room_id, event: e.event_id, controller };
    this.calls.set(id, live);
    let ending: Promise<unknown> | undefined;
    const hangup = () => { if (live.failure === undefined) ending ??= end(); };
    controller.signal.addEventListener("abort", hangup, { once: true });
    const check = () => {
      controller.signal.throwIfAborted();
      if (family.paused || this.calls.get(id) !== live || !this.connected(id) || !store.current(route))
        throw new Error("The voice call has ended.");
      store.checkVersion(id, a.version);
    };
    let error: string | undefined;
    try {
      const accepted = await family.send(id, {
        type: "call", route, event: e.event_id, controller,
        call: {
          id: e.call_id, name: a.display_name, offer: e.offer, signal: controller.signal,
          answer: async (sdp) => {
            check();
            await this.validate(route);
            check();
            await this.gateway.request("call_answer", { ...args, sdp }, 5000);
            check();
          },
        },
      });
      if (accepted === false) error = "I'm busy with another request. Please call again in a moment.";
    } catch (cause) {
      if (cause instanceof AppError && cause.status === 408) error = "The voice call reached its ten-minute limit.";
      else error = family.codex.nativeLoginAvailable()
        ? "I couldn't connect to Codex Realtime voice. Please check Native Login and try a new call."
        : "Voice calls require Codex Native Login. Select it and sign in under Settings.";
    } finally {
      this.calls.delete(id);
      controller.signal.removeEventListener("abort", hangup);
      if (live.failure === undefined) ending ??= end(!!error && !controller.signal.aborted);
      await ending;
    }
    if (live.failure) error = "The voice connection failed. Check MatrixRTC and LiveKit, then call again.";
    else if (controller.signal.aborted) return;
    if (error && !family.paused && store.current(route) && this.connected(id)) {
      notice(store, id, e.room_id, e.event_id + ":voice", error);
      await this.flush(id);
    }
  }

  private async admit(e: Message) {
    const { family, store } = this;
    if (family.closing) return;
    const owner = this.owner(e);
    if (!owner) return;
    const { a, route } = owner;
    let rejection: string | undefined;
    try {
      if (e.rejected === "m.audio") throw new AppError(400, unsupportedAudio);
      // A pre-upgrade Gateway spool can still contain a document or obsolete format advice.
      if (e.rejected !== undefined || e.document !== undefined) throw new AppError(400, unsupportedFile);
      if (e.media != null) validateMessageMedia(e.media);
      if (typeof e.body !== "string" || e.body.length > 65536)
        throw new AppError(400, "The incoming message exceeds the text limit.");
      if (e.media && gmailProof(e.body))
        throw new AppError(400, "Send the Gmail confirmation code as a separate text message.");
    } catch (error) { rejection = family.error(error); }

    let fresh: boolean;
    if (rejection) {
      fresh = await family.send(a.id, { type: "rejected", room: e.room_id, event: e.event_id,
        thread: threadReply(e.thread_root_id, e.event_id), reason: rejection }) === true;
    } else {
      const proof = !e.media && gmailProof(e.body);
      const root = typeof e.thread_root_body === "string" && !gmailProof(e.thread_root_body) ? e.thread_root_body : undefined;
      const payload = proof ? { body: "", gmail_proof: proof, thread_root_id: e.thread_root_id }
        : { ...e, gmail_proof: undefined, thread_root_body: root };
      fresh = store.enqueue(a.id, e.event_id, e.room_id, payload);
    }
    const cancel = fresh && !rejection && !e.media && cancelRequest.test(e.body.trim());
    const token = cancel ? family.activeTurn(a.id) : undefined;
    // A lost acknowledgement can cause a spool replay. The inbox receipt already owns this event.
    const ack = this.gateway.request("ack_event", { agent_id: a.id, event_id: e.event_id }).catch(() => {});
    // Order ordinary input at admission. A slow spool acknowledgement must not move it past a panel command.
    if (fresh && !cancel && !rejection && !family.paused && this.connected(a.id) && store.current(route)) {
      await Promise.all([ack, family.send(a.id, { type: "inbox", fresh: true })]);
      return;
    }
    await ack;
    if (!fresh || family.paused || !this.connected(a.id) || !store.current(route)) return;
    if (rejection) { await this.flush(a.id); return; }
    if (cancel) {
      const mail = store.host.ready("agent", a.id).find((mail) => mail.key === e.event_id);
      const item = mail && store.incoming(mail);
      if (!item) return;
      await this.validate(route);
      if (!family.paused) await family.send(a.id, { type: "cancel", item, token });
    }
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
    return !task || this.family.tasks.receive({ type: "deliverable", task, route });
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
    while (!this.family.paused && this.connected(id)) {
      const [out] = this.store.outbox(id, 1);
      if (!out) {
        this.deliveryErrors.delete(id);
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
        this.store.sent(out.mail, !!p.instruction_proposal);
      } catch (error) {
        if (!this.store.current(route) || this.disconnecting.has(id)) return false;
        this.deliveryErrors.set(id, this.family.error(error));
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
