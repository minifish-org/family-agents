import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { effect, type Outcome } from "./actor-host.js";
import { applicationTools, familyToolInstructions } from "./app-tools.js";
import { cancelRequest, threadContext, threadReply, type Route, type ThreadReply } from "./conversation.js";
import { documentPrompt } from "./documents.js";
import type { FamilyAgents } from "./family.js";
import { RoutingDenied } from "./gateway.js";
import { checkGmail, gmailLookup } from "./gmail-messages.js";
import { notice, replyPayloads } from "./reply.js";
import type { RuntimeAgent, RuntimeReply } from "./runtime.js";
import type { DueTask } from "./schedules.js";
import type { Agent, Incoming } from "./store.js";
import type { TaskRun } from "./task-actor.js";
import { taskPrompt } from "./task-execution.js";
import { AppError, image, matrixId, password, required } from "./validation.js";

export type Lifecycle = "start" | "stop" | "restart";
type AgentCommand =
  | { type: "inbox"; fresh?: boolean }
  | { type: "check"; job: DueTask }
  | { type: "restore" | "refresh" }
  | { type: "lifecycle"; op: Lifecycle; version: unknown }
  | { type: "edit"; body: Record<string, unknown> }
  | { type: "delete"; version: unknown }
  | { type: "send"; body: Record<string, unknown> };

type Request = { command: AgentCommand; done: PromiseWithResolvers<unknown> };
type Turn = {
  token: string;
  route: Route;
  event: string;
  thread?: ThreadReply;
  initialContext?: string;
  task?: TaskRun;
  pending?: Incoming["mail"];
  attachment?: boolean;
  gmailBinding?: string;
  controller: AbortController;
  stopping?: Promise<void>;
};
type Cancel = { type: "cancel"; token?: string; item: Incoming };
export type AgentMessage = AgentCommand | Cancel;
type Signal =
  | { type: "shutdown" }
  | { type: "settled"; token: string; outcome: Outcome<RuntimeReply> };

/** One active model slot across main, threads and checks. Dormant Agents only have SQLite rows. */
export class AgentActor {
  private readonly requests: Request[] = [];
  private turn?: Turn;
  constructor(readonly id: string, private family: FamilyAgents) {}

  get token() { return this.turn?.token; }
  get idle() { return !this.requests.length; }
  private get store() { return this.family.store; }

  /** Cancellation and correlated results enter immediately. Configuration only changes between turns. */
  receive(message: Signal | AgentMessage): Promise<unknown> {
    switch (message.type) {
      case "shutdown":
        this.turn?.controller.abort();
        return Promise.resolve();
      case "cancel":
        return this.cancel(message);
      case "settled":
        if (this.turn?.token !== message.token) return Promise.resolve();
        return this.finish(this.turn, message.outcome);
    }

    // Coalesce wakeups. The authoritative requests and their order are already durable.
    if (message.type === "inbox") {
      const last = this.requests.at(-1);
      if (this.requests.length > 1 && last?.command.type === "inbox" && last.command.fresh === message.fresh)
        return last.done.promise;
    }
    const done = Promise.withResolvers<unknown>();
    this.requests.push({ command: message, done });
    if (this.requests.length === 1) this.advance();
    return done.promise;
  }

  private advance() {
    const request = this.requests[0];
    if (!request) return;
    void effect(() => this.handle(request.command), (answer) => {
      this.requests.shift();
      if (answer.type === "completed") request.done.resolve(answer.result);
      else request.done.reject(answer.error);
      this.advance();
    });
  }

  private async handle(command: AgentCommand) {
    const { family, id, store } = this;
    if (family.closing) return;
    switch (command.type) {
      case "inbox":
        if (family.paused || !store.agent(id).desired) return;
        if (await family.matrix.flush(id)) await this.inbox(command.fresh);
        return;
      case "check": return this.check(command.job);
      case "restore": case "refresh":
        if (store.agent(id).desired) await this.start(command.type === "refresh");
        return;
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
          store.isolate(id);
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
        if (changed) store.isolate(id);
      });
    } catch (error) {
      if (changed && old.desired && !family.paused) await this.start();
      throw error;
    }
    if (changed) {
      family.gmail.retire(id);
      family.matrix.archive(id);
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
      if (!refresh || !family.matrix.connected(id)) await family.matrix.connect(agent);
      let runtimeError: string | undefined;
      try {
        if (!settings.model) throw new Error("Configure a default model in Settings first.");
        await family.codex.initializeAgent({ id, instructions: agent.instructions }, settings);
      } catch (error) { runtimeError = family.error(error); }
      const interrupted = store.db.prepare("SELECT 1 FROM inbox WHERE agent_id=? AND state='interrupted' LIMIT 1").get(id);
      store.status(id, runtimeError ? "Error" : "Running", runtimeError ??
        (interrupted ? "A previous reply was interrupted. Send a new message to continue." : null));
      if (!family.paused && await family.matrix.flush(id) && !runtimeError && store.host.ready("agent", id, 1).length)
        void family.send(id, { type: "inbox" }).catch((error) => store.status(id, "Error", family.error(error)));
    } catch (error) { store.status(id, "Error", family.error(error)); }
  }

  private async cancel({ item, token }: Cancel) {
    const { id, store, family, turn } = this;
    const thread = threadReply(JSON.parse(item.payload).thread_root_id, item.event_id);
    const matching = turn && turn.token === token && turn.route.room_id === item.room_id &&
      turn.thread?.thread_root_id === thread?.thread_root_id && !turn.controller.signal.aborted;
    const accepted = store.transaction(() => {
      if (!store.claim(item.mail, "done")) return false;
      // Retire an input still being prepared in the same commit as its cancellation.
      if (matching && turn.pending && !store.claim(turn.pending)) throw new Error("The owner request has expired.");
      if (!matching) notice(store, id, item.room_id, `${item.event_id}:idle-cancel`,
        "There is no active reply in this conversation to cancel.", thread);
      return true;
    });
    if (!accepted) return;
    if (matching) {
      turn.pending = undefined;
      turn.controller.abort();
      turn.stopping = family.codex.stopAgent(id).catch(() => {});
      await this.requests[0]?.done.promise;
    } else await family.matrix.flush(id);
  }

  private async inbox(fresh = false) {
    const { family, id, store } = this;
    // A finite snapshot lets queued lifecycle commands take their turn under sustained input.
    for (const mail of store.host.ready("agent", id)) {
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
        if (family.matrix.connected(id)) store.status(id, "Error", family.error(error));
        return;
      }
      if (family.paused || !family.matrix.connected(id) || !store.current(route)) return;
      const e = JSON.parse(item.payload);
      if (!e.media && !e.document && cancelRequest.test(e.body.trim())) {
        await this.cancel({ type: "cancel", item });
        continue;
      }
      const thread = threadReply(e.thread_root_id, item.event_id);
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
      const turn: Turn = {
        token: randomUUID(), controller: new AbortController(), route, event: item.event_id, thread, pending: mail,
        initialContext: thread ? threadContext(e.thread_root_body) : undefined, attachment: !!(e.media || e.document),
      };
      await this.launch(turn, e);
      fresh = false;
    }
  }

  private async check(job: DueTask) {
    const { family, id, store } = this;
    const available = () => !family.paused && family.matrix.connected(id) && store.current(job);
    if (!available() || !store.settings().model) return;
    try { await family.matrix.validate(job); }
    catch (error) {
      // Transport failures leave an unclaimed wake intact. Only a policy denial pauses it.
      if (error instanceof RoutingDenied && available()) family.tasks.receive({ type: "ineligible", job });
      return;
    }
    if (!available()) return;
    const task = family.tasks.receive({ type: "wake", job });
    if (!task) return;
    await this.launch({
      token: task.claim.run_id, controller: new AbortController(), route: job, event: task.claim.source_event_id,
      thread: task.thread, initialContext: task.initialContext, task,
    });
  }

  private launch(turn: Turn, input?: { body: string; media?: { data: string; mime_type: string }; document?: unknown }) {
    const { id, family, store } = this;
    const signal = turn.controller.signal;
    this.turn = turn;
    return effect(async () => {
      if (!store.settings().model) throw new AppError(400, "Configure a default model in Settings first.");
      const job = turn.task?.claim.schedule;
      if (job?.source === "web") family.requireWebSearch();
      let mail;
      if (job?.gmail) {
        const read = family.gmail.reader(turn.route, job.gmail.binding, signal);
        const batch = await checkGmail(read, job, store.now());
        signal.throwIfAborted();
        await family.matrix.validate(turn.route);
        signal.throwIfAborted();
        if (family.paused || store.gmailBinding(turn.route) !== job.gmail.binding ||
            store.schedules.get(job, job.id)?.active_run !== turn.token)
          throw new Error("The Gmail check is no longer active.");
        mail = batch.mail;
        turn.task!.gmail = { checkpoint: batch.checkpoint, empty: !mail.length };
        if (!mail.length) return { text: "", images: [] };
      }
      const clear = family.matrix.typing(turn.route, signal);
      try {
        const text = job ? taskPrompt(job, store.now(), mail) : input?.document
          ? await documentPrompt(input.document, input.body, turn.initialContext) : input!.body;
        signal.throwIfAborted();
        if (input?.document) await family.matrix.validate(turn.route);
        signal.throwIfAborted();
        if (family.paused || !family.matrix.connected(id) || !store.current(turn.route))
          throw new Error("The conversation changed before execution.");
        // Parsing can be safely repeated. Once claimed, an uncertain model call must never be replayed.
        if (turn.pending && !store.claim(turn.pending)) throw new Error("The owner request has expired.");
        turn.pending = undefined;
        const images = input?.media ? [{ type: "image" as const, data: input.media.data, mimeType: input.media.mime_type }] : [];
        return await family.codex.run(this.runtimeAgent(store.agent(id), turn), store.settings(), text, images);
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
        if (aborted || family.paused) throw new Error("The check was interrupted. Ask to reschedule the task.");
        await family.matrix.validate(route);
        if (store.host.ready("agent", id).some(({ message }) => message.room_id === route.room_id)) {
          await this.inbox(true);
          await family.matrix.validate(route);
        }
        if (outcome.type === "failed") throw outcome.error;
        if (family.paused || !store.current(route)) throw new Error("The task's routing changed.");
        family.tasks.receive({ type: "completed", task, reply: outcome.result });
      } catch (error) {
        family.tasks.receive({ type: "failed", task, message: family.error(error).slice(0, 800), notify: !family.paused && store.current(route) });
      }
    } else {
      if (turn.pending && (family.paused || !family.matrix.connected(id)) && !turn.stopping) return;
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
          store.status(id, "Running");
        });
      } catch (error) {
        const message = family.error(error);
        store.transaction(() => {
          if (turn.pending && !store.claim(turn.pending)) return;
          store.finish(id, event, family.closing && !turn.stopping ? "interrupted" : "failed");
          if (!family.closing) notice(store, id, route.room_id, `${event}:failed`, message, thread);
          if (!aborted) store.status(id, "Error", message);
        });
      }
    }
    if (!family.paused) await family.matrix.flush(id);
  }

  private runtimeAgent(agent: Agent, turn: Turn): RuntimeAgent {
    const scope = turn.route;
    const conversationId = turn.thread ? createHash("sha256").update(JSON.stringify([
      scope.agent_id, scope.homeserver, scope.agent_matrix_id, scope.owner_matrix_id, scope.room_id, turn.thread.thread_root_id,
    ])).digest("hex") : undefined;
    const base = { id: agent.id, conversationId, initialContext: turn.initialContext, instructions: agent.instructions };
    if (turn.task) return { ...base, taskSource: turn.task.claim.schedule.source! };
    const binding = !turn.attachment && this.store.gmailBinding(scope);
    const tools = applicationTools(this.family.tasks, {
      scope, source_event_id: turn.event, allowScheduling: !turn.attachment,
      gmail: binding ? async (name, args, signal) => {
        const result = await gmailLookup(this.family.gmail.reader(scope, binding, signal), name, args);
        if (this.store.gmailBinding(scope) !== binding) throw new AppError(403, "Gmail access changed during this request.");
        turn.gmailBinding = binding;
        return result;
      } : undefined,
      check: async () => {
        const checkTurn = () => {
          turn.controller.signal.throwIfAborted();
          if (this.family.paused || this.turn !== turn || !this.store.current(scope) ||
              (turn.gmailBinding && this.store.gmailBinding(scope) !== turn.gmailBinding))
            throw new AppError(409, "This owner turn is no longer active.");
        };
        checkTurn();
        await this.family.matrix.validate(scope);
        checkTurn();
      },
      requireWeb: () => this.family.requireWebSearch(),
    });
    return {
      ...base,
      tools: { ...tools, instructions: familyToolInstructions(this.store.now(), !!binding), execute: (name, args, context) => tools.execute(name, args, {
        ...context, signal: AbortSignal.any([context.signal, turn.controller.signal]),
      }) },
    };
  }
}

export function agentFields(body: Record<string, unknown>, owner: string, old?: Agent) {
  const mxid = matrixId(body.matrix_id), name = required(body.display_name, "Display Name", 255);
  if (mxid === owner) throw new AppError(400, "Agent and owner must have different Matrix accounts.");
  const avatar = body.avatar === undefined ? old?.avatar ?? null : JSON.stringify(image(body.avatar));
  const instructions = typeof body.instructions === "string" ? body.instructions : "";
  if (instructions.length > 65536) throw new AppError(400, "Instructions are too long.");
  return { mxid, name, avatar: avatar === "null" ? null : avatar, instructions };
}
