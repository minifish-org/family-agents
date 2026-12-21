import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { effect, SerialMailbox, type Outcome } from "./actor-host.js";
import { applicationTools } from "./app-tools.js";
import type { MemoryWake } from "./codex-store.js";
import { cancelRequest, threadContext, threadReply, unsupportedFile, type Route, type ThreadReply } from "./conversation.js";
import type { FamilyAgents } from "./family.js";
import { RoutingDenied } from "./gateway.js";
import { gmailLookup } from "./gmail-messages.js";
import { notice, replyPayloads } from "./reply.js";
import type { RuntimeAgent, RuntimeCall, RuntimeReply } from "./runtime.js";
import type { AgentWake } from "./schedules.js";
import type { Agent, Incoming, Settings } from "./store.js";
import type { TaskRun } from "./task-actor.js";
import { readTaskResult, taskInput } from "./task-execution.js";
import { AppError, image, matrixId, password, required, type MessageMedia } from "./validation.js";

export type Lifecycle = "start" | "stop" | "restart";
type AgentCommand =
  | { type: "inbox"; fresh?: boolean }
  | { type: "call"; call: RuntimeCall; route: Route; event: string; controller: AbortController }
  | { type: "check"; wake: AgentWake }
  | { type: "memory"; wake: MemoryWake }
  | { type: "restore" | "refresh" }
  | { type: "lifecycle"; op: Lifecycle; version: unknown }
  | { type: "create" | "edit"; body: Record<string, unknown> }
  | { type: "delete"; version: unknown }
  | { type: "send"; body: Record<string, unknown> };

type QueuedCommand = AgentCommand & { through: number };
type Turn = {
  token: string;
  route: Route;
  event: string;
  thread?: ThreadReply;
  initialContext?: string;
  task?: TaskRun;
  call?: boolean;
  gmailBinding?: string;
  controller: AbortController;
  stopping?: Promise<void>;
};
type Cancel = { type: "cancel"; token?: string; item: Incoming };
type Rejected = { type: "rejected"; room: string; event: string; thread?: ThreadReply; reason: string };
export type AgentMessage = AgentCommand | Cancel | Rejected | { type: "fault"; message: string };
type Signal =
  | { type: "shutdown" }
  | { type: "settled"; token: string; outcome: Outcome<RuntimeReply> };

/** One active model slot across main, threads and checks. Dormant Agents only have SQLite rows. */
export class AgentActor {
  private readonly commands = new SerialMailbox<QueuedCommand>(
    (command) => this.handle(command),
    (last, next) => last.type === "inbox" && next.type === "inbox" && last.fresh === next.fresh ? next : undefined,
  );
  private turn?: Turn;
  private maintenance?: AbortController;
  constructor(readonly id: string, private family: FamilyAgents) {}

  get token() { return this.turn?.token; }
  private get store() { return this.family.store; }

  /** Cancellation and correlated results enter immediately. Configuration only changes between turns. */
  receive(message: Signal | AgentMessage): Promise<unknown> {
    switch (message.type) {
      case "shutdown":
        this.turn?.controller.abort();
        this.maintenance?.abort();
        return Promise.resolve();
      case "fault":
        this.store.runtimeStatus(this.id, "Error", message.message);
        return Promise.resolve();
      case "rejected":
        return Promise.resolve(this.reject(message));
      case "cancel":
        return this.cancel(message);
      case "settled":
        if (this.turn?.token !== message.token) return Promise.resolve();
        return this.finish(this.turn, message.outcome);
    }

    if (message.type === "memory") {
      if (this.commands.current) return Promise.resolve();
      this.maintenance = new AbortController();
    } else this.maintenance?.abort();

    // Never queue a phone call behind an existing operation. A valid stop or
    // identity change must be able to release the slot even while ringing.
    if (message.type === "call") {
      if (this.commands.current && (!this.maintenance || this.commands.waiting(() => true))) return Promise.resolve(false);
      // Reserve synchronously. A stop can arrive before the mailbox runs.
      this.turn = { token: message.call.id, event: message.event, controller: message.controller, route: message.route, call: true };
    }
    if (this.turn?.call && (message.type === "delete" || (message.type === "lifecycle" && message.op !== "start")
        || (message.type === "edit" && message.body.matrix_id !== this.turn.route.agent_matrix_id))) {
      this.store.checkVersion(this.id, "body" in message ? message.body.version : message.version);
      this.turn.controller.abort();
    }
    const command = "body" in message ? structuredClone(message) : message;
    return this.commands.send({ ...command, through: this.store.host.lastSequence("agent", this.id) });
  }

  private async handle(command: QueuedCommand) {
    const { family, id, store } = this;
    if (family.closing && command.type !== "call") return;
    switch (command.type) {
      case "call": {
        const { call, route } = command;
        try {
          if (family.paused || call.signal.aborted || !family.matrix.connected(id) || !store.current(route)) return;
          const agent = store.agent(id);
          await family.matrix.validate(route);
          if (family.paused || call.signal.aborted || !store.current(route)) return;
          store.checkVersion(id, agent.version);
          await family.codex.call({ id, instructions: agent.instructions }, store.settings(), call);
          return true;
        } finally { this.turn = undefined; }
      }
      case "inbox": {
        if (family.paused || !family.matrix.connected(id)) return;
        const agent = store.agent(id);
        if (!agent.desired) return;
        // A Gateway exit can interrupt first start. Recheck after earlier commands have settled.
        if (agent.status === "Stopped") await this.initializeRuntime(store.settings());
        if (await family.matrix.flush(id)) await this.inbox(store.host.ready("agent", id, -1, command.through), command.fresh);
        return;
      }
      case "check": return this.check(command.wake);
      case "memory": {
        const signal = this.maintenance!.signal;
        try {
          if (signal.aborted || family.paused || command.wake.target !== id || !family.matrix.connected(id) ||
              store.agent(id).status !== "Running" || store.host.lastSequence("agent", id) || store.host.ready("task", id, 1).length) return;
          const defaults = store.settings();
          const activity = defaults.model && store.codex.claimMemory(command.wake);
          if (!activity) return;
          await family.codex.triggerMemory(id, defaults, signal);
          if (!signal.aborted) store.codex.memoryTriggered(command.wake, activity);
        } catch {
          // A failed maintenance turn must never produce a Matrix reply or change Agent health.
          if (!signal.aborted) console.warn("Codex background memory trigger failed.");
        } finally { this.maintenance = undefined; }
        return;
      }
      case "restore": case "refresh":
        if (store.agent(id).desired) await this.start(command.type === "refresh");
        return;
      case "create": {
        const { body } = command;
        const owner = store.person(required(body.person_id, "Person"));
        const { mxid, name, avatar, instructions } = agentFields(body, owner.matrix_id);
        const secret = password(body.password);
        store.transaction(() => {
          store.db.prepare("INSERT INTO agents(id,person_id,matrix_id,display_name,avatar,instructions) VALUES(?,?,?,?,?,?)")
            .run(id, owner.id, mxid, name, avatar, instructions);
          store.setPassword(id, secret);
        });
        return this.start();
      }
      case "edit": return this.edit(command.body);
      case "lifecycle": {
        store.checkVersion(id, command.version);
        store.db.prepare("UPDATE agents SET desired=?,version=version+1 WHERE id=?")
          .run(command.op === "stop" ? 0 : 1, id);
        if (command.op !== "start") await family.disconnect(id);
        if (command.op !== "stop") await this.start();
        return family.public(store.agent(id));
      }
      case "delete":
        store.checkVersion(id, command.version);
        await family.disconnect(id);
        store.transaction(() => {
          family.isolate(id);
          store.db.prepare("DELETE FROM agents WHERE id=?").run(id);
        });
        family.gmail.retire(id);
        rmSync(join(store.dir, "matrix", id), { recursive: true, force: true });
        rmSync(join(store.dir, "codex", "agents", id), { recursive: true, force: true });
        return;
      case "send": return family.matrix.sendMessage(id, command.body);
    }
  }

  private async edit(body: Record<string, unknown>) {
    const { id, store, family } = this;
    const old = store.checkVersion(id, body.version);
    const fields = agentFields(body, store.person(old.person_id).matrix_id, old);
    const changed = old.matrix_id !== fields.mxid;
    if (changed && !body.password) throw new AppError(400, "Enter the password for the new Matrix account.");
    const secret = body.password ? password(body.password) : undefined;
    if (changed && store.db.prepare("SELECT 1 FROM agents WHERE matrix_id=?").get(fields.mxid))
      throw new AppError(409, "That Matrix account is already configured.");
    if (changed) await family.disconnect(id);
    try {
      store.transaction(() => {
        store.checkVersion(id, body.version);
        store.db.prepare("UPDATE agents SET matrix_id=?,display_name=?,avatar=?,instructions=?,version=version+1 WHERE id=?")
          .run(fields.mxid, fields.name, fields.avatar, fields.instructions, id);
        if (secret) store.setPassword(id, secret);
        if (changed) family.isolate(id);
      });
    } catch (error) {
      if (changed && old.desired && !family.paused) await this.start();
      throw error;
    }
    if (changed) {
      family.gmail.retire(id);
      family.matrix.archive(id);
    }
    else if (!secret && fields.name === old.display_name && fields.avatar === old.avatar && fields.instructions !== old.instructions) {
      // The next message or wake reads the saved instructions. Keep Matrix and native history live.
      return family.public(store.agent(id));
    }
    else if (old.desired) await family.disconnect(id);
    if (old.desired) await this.start();
    return family.public(store.agent(id));
  }

  private async start(refresh = false) {
    const { id, store, family } = this;
    const agent = store.agent(id), settings = store.settings();
    try {
      if (!settings.homeserver) throw new Error("Configure Matrix Server in Settings first.");
      if ((!refresh || !family.matrix.connected(id)) && !await family.matrix.connect(agent)) return;
      const initialized = await this.initializeRuntime(settings);
      if (!family.paused && await family.matrix.flush(id) && initialized && store.host.ready("agent", id, 1).length)
        void family.send(id, { type: "inbox" }).catch((error) => store.runtimeStatus(id, "Error", family.error(error)));
    } catch (error) { store.runtimeStatus(id, "Error", family.error(error)); }
  }

  private async initializeRuntime(settings: Settings) {
    const { id, family, store } = this;
    try {
      if (!settings.model) throw new Error("Configure a default model in Settings first.");
      await family.codex.initializeAgent({ id }, settings);
    } catch (error) {
      store.runtimeStatus(id, "Error", family.error(error));
      return false;
    }
    const interrupted = store.db.prepare("SELECT 1 FROM inbox WHERE agent_id=? AND state='interrupted' LIMIT 1").get(id);
    store.runtimeStatus(id, "Running", interrupted ? "A previous reply was interrupted. Send a new message to continue." : null);
    return true;
  }

  private reject({ room, event, thread, reason }: Rejected, queued?: Incoming["mail"]) {
    const { id, store } = this;
    return store.transaction(() => {
      const accepted = queued ? store.claim(queued, "rejected")
        : store.enqueue(id, event, room, { body: "", rejected: reason }, "rejected");
      if (!accepted) return false;
      notice(store, id, room, event + ":rejected", `I couldn't process this attachment: ${reason}`, thread);
      store.db.prepare("UPDATE agents SET error=? WHERE id=? AND error IS NULL").run(reason, id);
      return true;
    });
  }

  private async cancel({ item, token }: Cancel) {
    const { id, store, family, turn } = this;
    const thread = threadReply(JSON.parse(item.payload).thread_root_id, item.event_id);
    const matching = turn && turn.token === token && turn.route.room_id === item.room_id &&
      turn.thread?.thread_root_id === thread?.thread_root_id && !turn.controller.signal.aborted;
    const accepted = store.transaction(() => {
      if (!store.claim(item.mail, "done")) return false;
      if (!matching) notice(store, id, item.room_id, `${item.event_id}:idle-cancel`,
        "There is no active reply in this conversation to cancel.", thread);
      return true;
    });
    if (!accepted) return;
    if (matching) {
      turn.controller.abort();
      turn.stopping = family.codex.stopAgent(id).catch(() => {});
      await this.commands.current;
    } else await family.matrix.flush(id);
  }

  private async inbox(snapshot: Incoming["mail"][], fresh = false) {
    const { family, id, store } = this;
    for (const mail of snapshot) {
      if (family.paused) return;
      const agent = store.agent(id);
      if (!agent.desired || (agent.status !== "Running" && !(fresh && agent.status === "Error"))) return;
      const item = store.incoming(mail);
      if (!item) continue;
      const route = mail.message;
      if (!store.current(route) || route.room_id !== item.room_id) {
        store.claim(mail, "obsolete");
        continue;
      }
      try { await family.matrix.validate(route); }
      catch (error) {
        if (family.matrix.connected(id)) store.runtimeStatus(id, "Error", family.error(error));
        return;
      }
      if (family.paused || !family.matrix.connected(id) || !store.current(route)) return;
      const e = JSON.parse(item.payload);
      const thread = threadReply(e.thread_root_id, item.event_id);
      // Never run the caption of a document queued by an older release.
      if (e.document !== undefined) {
        this.reject({ type: "rejected", room: item.room_id, event: item.event_id, thread, reason: unsupportedFile }, mail);
        await family.matrix.flush(id);
        continue;
      }
      if (!e.media && cancelRequest.test(e.body.trim())) {
        await this.cancel({ type: "cancel", item });
        continue;
      }
      if (e.gmail_proof) {
        const grant = store.transaction(() => {
          if (!store.claim(mail, "done")) return;
          const connected = family.gmail.confirm(route, e.gmail_proof);
          if (connected) store.addOutbox(id, route.room_id, { ...thread, gmail_binding: connected.binding, text: connected.reconnected
            ? "Gmail reconnected. Ask me to resume your paused mail checks."
            : "Gmail connected for this conversation with read-only access. Ask me to search your mail or set up a check." });
          else notice(store, id, route.room_id, item.event_id + ":gmail",
            "This Gmail confirmation is invalid or expired. Check the selected Agent and conversation.", thread);
          return connected;
        });
        grant?.committed();
        await family.matrix.flush(id);
        continue;
      }
      if (!store.claim(mail)) continue;
      await this.launch({
        token: randomUUID(), controller: new AbortController(), route, event: item.event_id, thread,
        initialContext: thread ? threadContext(e.thread_root_body) : undefined,
      }, e);
      fresh = false;
    }
  }

  private async check(wake: AgentWake) {
    const { family, id, store } = this;
    const available = () => !family.paused && family.matrix.connected(id) && store.agent(id).desired;
    if (wake.target !== id || !available() || !store.settings().model) return;
    const groups = family.tasks.receive({ type: "pending", wake });
    try {
      for (const group of groups) {
        if (!available()) break;
        const route = group.tasks[0];
        if (!store.current(route)) continue;
        try { await family.matrix.validate(route); }
        catch (error) {
          if (error instanceof RoutingDenied && available()) family.tasks.receive({ type: "ineligible", wake, group });
          continue;
        }
        if (!available()) break;
        const task = family.tasks.receive({ type: "claim", wake, group });
        if (!task) continue;
        const first = task.claims[0];
        await this.launch({
          token: first.run_id, controller: new AbortController(), route: first.schedule, event: first.source_event_id,
          thread: threadReply(task.root, first.source_event_id), initialContext: task.initialContext, task,
        });
      }
    } finally { family.tasks.receive({ type: "release", wake }); }
  }

  private launch(turn: Turn, input?: { body: string; media?: MessageMedia }) {
    const { id, family, store } = this;
    const signal = turn.controller.signal;
    this.turn = turn;
    return effect(async () => {
      if (!store.settings().model) throw new AppError(400, "Configure a default model in Settings first.");
      const claims = turn.task?.claims;
      if (claims?.[0].schedule.source === "web") family.requireWebSearch();
      signal.throwIfAborted();
      if (family.paused || !family.matrix.connected(id) || !store.current(turn.route))
        throw new Error("The conversation changed before execution.");
      const clear = family.matrix.typing(turn.route, signal);
      try {
        const text = claims ? taskInput(claims, store.now()) : input!.body;
        const media = input?.media ? [{ data: input.media.data, mimeType: input.media.mime_type }] : [];
        return await family.codex.run(this.runtimeAgent(store.agent(id), turn, input?.media), store.settings(), text, media);
      } finally { await clear(); }
    }, (outcome) => this.receive({ type: "settled", token: turn.token, outcome }));
  }

  private async finish(turn: Turn, outcome: Outcome<RuntimeReply>) {
    const { id, store, family } = this;
    this.turn = undefined;
    await turn.stopping;
    const aborted = turn.controller.signal.aborted;
    const { event, thread, route, task } = turn;
    if (task) {
      // Owner instructions admitted during a check can revoke its lease before publication.
      try {
        if (aborted || family.paused) throw new Error("The check was interrupted. Ask to resume the task.");
        await family.matrix.validate(route);
        // Early owner review must respect an already queued lifecycle or configuration change.
        const barrier = this.commands.waiting((command) => command.type !== "inbox" && command.type !== "check");
        const snapshot = store.host.ready("agent", id, -1, barrier?.through);
        if (snapshot.some(({ message }) => message.room_id === route.room_id)) {
          await this.inbox(snapshot, true);
          await family.matrix.validate(route);
        }
        if (outcome.type === "failed") throw outcome.error;
        if (family.paused || !store.current(route)) throw new Error("The task's routing changed.");
        const result = readTaskResult(outcome.result, task.claims);
        family.tasks.receive({ type: "completed", task, result, mailBinding: turn.gmailBinding });
      } catch (error) {
        family.tasks.receive({ type: "failed", task, message: family.error(error).slice(0, 800), notify: !family.paused && store.current(route) });
      }
    } else {
      if (!store.current(route)) return;
      try {
        if (aborted) throw new Error("Reply cancelled. Previously saved tasks are unchanged.");
        if (outcome.type === "failed") throw outcome.error;
        if (turn.gmailBinding && store.gmailBinding(route) !== turn.gmailBinding)
          throw new Error("Gmail access changed before the reply was ready.");
        const payloads = replyPayloads(outcome.result);
        store.transaction(() => {
          for (const payload of payloads) store.addOutbox(id, route.room_id,
            { ...payload, ...thread, ...(turn.gmailBinding && { gmail_binding: turn.gmailBinding }) });
          store.finish(id, event, "done");
          store.runtimeStatus(id, "Running");
        });
      } catch (error) {
        const message = family.error(error);
        store.transaction(() => {
          store.finish(id, event, family.closing && !turn.stopping ? "interrupted" : "failed");
          if (!family.closing) notice(store, id, route.room_id, `${event}:failed`, message, thread);
          if (!aborted && !(error instanceof AppError && error.status === 415)) store.runtimeStatus(id, "Error", message);
        });
      }
    }
    if (!family.paused) await family.matrix.flush(id);
  }

  private runtimeAgent(agent: Agent, turn: Turn, media?: MessageMedia): RuntimeAgent {
    const scope = turn.route;
    const conversationId = turn.thread ? createHash("sha256").update(JSON.stringify([
      scope.agent_id, scope.homeserver, scope.agent_matrix_id, scope.owner_matrix_id, scope.room_id, turn.thread.thread_root_id,
    ])).digest("hex") : undefined;
    const claims = turn.task?.claims, claim = claims?.[0];
    const voice = media?.voice === true && media.mime_type.startsWith("audio/");
    const origin = claim ? "wake" : media && !voice ? "attachment" : "owner";
    const base: RuntimeAgent = {
      id: agent.id, conversationId, initialContext: turn.initialContext, instructions: agent.instructions,
      taskSource: claim?.schedule.source ?? undefined,
    };
    const binding = origin !== "attachment" && this.store.gmailBinding(scope);
    if (claim && (!binding || claim.schedule.tool_binding !== binding || base.taskSource !== "owner")) {
      if (claims?.some((item) => item.schedule.tool_used || item.schedule.progress_private)) throw new AppError(403, "Access changed. Reconnect the original account before resuming.");
      return base;
    }
    if (binding && claims?.some(({ schedule }) => schedule.tool_used || schedule.progress_private))
      turn.gmailBinding = binding;
    const tools = applicationTools(this.family.tasks, {
      scope, source_event_id: turn.event, origin,
      taskIds: claims?.map((item) => item.schedule.id),
      gmail: binding ? async (operation, args, signal, taskIds) => {
        if (claims) {
          const selected = taskIds ? claims.filter((item) => taskIds.includes(item.schedule.id)) : claims;
          if (!this.family.tasks.receive({ type: "useTool", claims: selected, binding }))
            throw new AppError(409, "This task or its access grant is no longer active.");
        }
        const result = await gmailLookup(this.family.gmail.reader(scope, binding, signal), operation, args);
        if (this.store.gmailBinding(scope) !== binding) throw new AppError(403, "Gmail access changed during this request.");
        turn.gmailBinding = binding;
        return result;
      } : undefined,
      check: async () => {
        const checkTurn = () => {
          turn.controller.signal.throwIfAborted();
          if (this.family.paused || this.turn !== turn || !this.store.current(scope) ||
              claims?.some((claim) => !this.family.tasks.receive({ type: "active", claim })) ||
              (turn.gmailBinding && this.store.gmailBinding(scope) !== turn.gmailBinding))
            throw new AppError(409, "This Agent turn is no longer active.");
        };
        checkTurn();
        await this.family.matrix.validate(scope);
        checkTurn();
      },
      requireWeb: () => this.family.requireWebSearch(),
    });
    return {
      ...base,
      tools: { ...tools, execute: (name, args, context) => tools.execute(name, args, {
        ...context, signal: AbortSignal.any([context.signal, turn.controller.signal]),
      }) },
    };
  }
}

function agentFields(body: Record<string, unknown>, owner: string, old?: Agent) {
  const mxid = matrixId(body.matrix_id), name = required(body.display_name, "Display Name", 255);
  if (mxid === owner) throw new AppError(400, "Agent and owner must have different Matrix accounts.");
  const avatar = body.avatar === undefined ? old?.avatar ?? null : JSON.stringify(image(body.avatar));
  const instructions = body.instructions === undefined ? old?.instructions ?? "" : body.instructions;
  if (typeof instructions !== "string") throw new AppError(400, "Instructions must be text.");
  if (instructions.length > 65536) throw new AppError(400, "Instructions are too long.");
  return { mxid, name, avatar: avatar === "null" ? null : avatar, instructions };
}
