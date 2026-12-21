import { randomUUID } from "node:crypto";
import { AgentActor, type AgentMessage, type Lifecycle } from "./agent-actor.js";
import { CodexActor } from "./codex-actor.js";
import type { Gateway } from "./gateway.js";
import { Gmail } from "./gmail.js";
import { MatrixActor } from "./matrix-actor.js";
import { TaskActor } from "./task-actor.js";
import type { Agent, Settings, Store } from "./store.js";
import { AppError, type MessageMedia } from "./validation.js";

/** Composition root and the private panel's application interface. */
export class FamilyAgents {
  readonly tasks: TaskActor;
  readonly gmail: Gmail;
  readonly matrix: MatrixActor;
  private readonly live;
  private settingsWrite: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private shutdown?: Promise<void>;
  closing = false;
  transitioning = false;

  constructor(readonly store: Store, gateway: Gateway, readonly codex = new CodexActor(store), gmailHttp?: typeof fetch) {
    this.live = store.host.activations<AgentMessage, AgentActor>((id) => new AgentActor(id, this));
    this.tasks = new TaskActor(store);
    this.gmail = new Gmail(store, this.tasks, gmailHttp);
    this.matrix = new MatrixActor(gateway, this);
    this.codex.onAuthenticationChanged = () => { void this.refreshRuntimeAgents(); };
  }

  get paused() { return this.closing || this.transitioning; }

  async init() {
    await this.matrix.start();
    // The panel can start before Codex is available.
    void this.store.host.track(this.codex.initialize()).catch(() => {});
    this.timer = setInterval(() => { void this.pollScheduled().catch(() => {}); }, 1000);
    this.timer.unref();
    void this.restore().then(() => this.pollScheduled()).catch(() => {});
  }

  error(error: unknown) {
    return this.codex.sanitizeError(error instanceof Error ? error.message :
      typeof error === "string" ? error : "Operation failed.");
  }

  requireWebSearch() {
    if (!this.codex.nativeWebSearchAvailable())
      throw new AppError(400, "Web tasks require Codex Native Login with working live search.");
  }

  activeTurn(id: string) { return this.live.get(id)?.token; }

  send(id: string, message: AgentMessage) {
    return this.live.send(id, message);
  }

  private async activate(type: "restore" | "refresh") {
    if (this.paused) return;
    await Promise.allSettled(this.store.agents().filter((a) => a.desired).map((a) => this.send(a.id, { type })));
  }

  restore() { return this.activate("restore"); }
  refreshRuntimeAgents() { return this.activate("refresh"); }

  async disconnect(id: string) {
    await this.codex.stopAgent(id);
    await this.matrix.disconnect(id);
  }

  /** Retire the old identity's tasks and mail in the identity change transaction. */
  isolate(id: string) {
    this.store.transaction(() => {
      this.tasks.receive({ type: "retireAgent", agentId: id });
      this.gmail.forget(id);
      this.store.retireMail(id);
    });
  }

  public(a: Agent) {
    const avatar: MessageMedia | null = a.avatar ? JSON.parse(a.avatar) : null;
    return { ...a, avatar: avatar ? `data:${avatar.mime_type};base64,${avatar.data}` : null };
  }

  private checkTransition() {
    if (this.closing) throw new AppError(503, "The service is shutting down.");
    if (this.transitioning) throw new AppError(409, "The Matrix server is changing. Try again shortly.");
  }

  async create(body: Record<string, unknown>) {
    this.checkTransition();
    const id = randomUUID();
    await this.send(id, { type: "create", body });
    return this.public(this.store.agent(id));
  }

  async edit(id: string, body: Record<string, unknown>) {
    this.checkTransition();
    return this.send(id, { type: "edit", body }) as Promise<Agent>;
  }

  async memory(id: string) {
    this.checkTransition();
    const agent = this.store.agent(id);
    if (!agent.desired) throw new AppError(503, "Start this Agent to view its memory.");
    const memory = await this.store.host.track(this.codex.memory(id));
    this.checkTransition();
    this.store.checkVersion(id, agent.version);
    return memory;
  }

  async lifecycle(id: string, op: Lifecycle, version: unknown) {
    this.checkTransition();
    return this.send(id, { type: "lifecycle", op, version });
  }

  async delete(id: string, version: unknown) {
    this.checkTransition();
    await this.send(id, { type: "delete", version });
  }

  async proactive(id: string, body: Record<string, unknown>) {
    this.checkTransition();
    return this.send(id, { type: "send", body });
  }

  async pollScheduled() {
    this.gmail.expire();
    // Reserve due Task slots first. Maintenance never queues behind foreground work.
    const tasks = this.tasks.poll(this);
    if (this.paused || !this.matrix.ready || !this.store.settings().model) return tasks;
    const work = this.store.host.ready("codex")
      .filter(({ target }) => !this.live.get(target) && this.matrix.connected(target))
      .map((wake) => this.send(wake.target, { type: "memory", wake }));
    await Promise.all([tasks, Promise.allSettled(work)]);
  }

  close() { return this.shutdown ??= this.stop(); }

  private async stop() {
    this.closing = true;
    this.matrix.endCalls();
    clearInterval(this.timer);
    this.gmail.close();
    this.live.forEach((actor) => { void actor.receive({ type: "shutdown" }); });
    await this.codex.close();
    await this.settingsWrite.catch(() => {});
    await this.store.host.drain();
    await this.matrix.close();
    this.store.close();
  }

  writeSettings<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.settingsWrite.catch(() => {}).then(operation);
    this.settingsWrite = result;
    return result;
  }

  /** Keep admitting events while existing turns drain. Only change identity after the old clients stop. */
  async configure(next: Settings, drainTimeoutMs = 30_000) {
    this.checkTransition();
    const old = this.store.settings();
    if (old.version !== next.version)
      throw new AppError(409, "Settings changed in another browser. Reload before saving.");
    try {
      const selection = await this.codex.selection(next);
      next = { ...next, thinking_level: selection.thinking_level };
      await this.codex.validate(next);
    } catch (error) {
      throw new AppError(error instanceof AppError ? error.status : 400, this.error(error));
    }
    this.checkTransition();
    if (next.homeserver === old.homeserver) {
      const saved = this.store.saveSettings(next);
      if (!old.model) await this.refreshRuntimeAgents();
      return saved;
    }
    this.transitioning = true;
    this.matrix.endCalls();
    let settled = false;
    try {
      const drained = this.store.host.drain();
      if (!await within(drained, drainTimeoutMs)) {
        const stopping = this.store.host.track(this.codex.deactivate());
        if (!await within(Promise.all([stopping, drained]), drainTimeoutMs))
          throw new AppError(503, "Active work did not stop in time. The Matrix server is unchanged.");
      }
      settled = true;
      if (this.closing) throw new AppError(503, "The service is shutting down.");
      return await this.reconnectAll(next);
    } catch (error) {
      throw new AppError(error instanceof AppError ? error.status : 400, this.error(error));
    } finally {
      this.transitioning = false;
      if (!this.closing) {
        const restored = this.restore();
        if (settled) await restored;
        else void restored.catch(() => {});
      }
    }
  }

  private async reconnectAll(next: Settings) {
    const agents = this.store.agents();
    const results = await Promise.allSettled(agents.map((a) => this.disconnect(a.id)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    const saved = this.store.transaction(() => {
      for (const a of agents) this.isolate(a.id);
      return this.store.saveSettings(next);
    });
    for (const a of agents) {
      this.gmail.retire(a.id);
      this.matrix.archive(a.id);
    }
    return saved;
  }
}

async function within(work: Promise<unknown>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}
