import type { Store } from "./store.js";
import { effect, type Outcome } from "./actor-host.js";
import { readOnlyToolDefinitions } from "./app-tools.js";
import { familyTimeZone, scheduleLocalTime } from "./schedules.js";
import { taskResultSchema } from "./task-execution.js";
import { AppError } from "./validation.js";
import { codexFeatures, verifyAgentHome, type CodexConnection } from "./codex-client.js";
import { realtime } from "./codex-realtime.js";
import { verifyThread } from "./codex-history.js";
import type { CodexTokens } from "./codex-tokens.js";
import { memoryConversationId, memoryIdleHours, type CodexAuthMethod } from "./codex-store.js";
import { generatedImage, MAX_GENERATED_IMAGE_BYTES } from "./codex-image.js";
import type { RuntimeToolServer, RuntimeToolLease } from "./runtime-tool-server.js";
import type { MediaInput, RuntimeAgent, RuntimeAttachment, RuntimeCall, RuntimeDefaults, RuntimeMemory, RuntimeReply } from "./runtime.js";
import type { Model } from "./generated/codex/v2/Model.js";
import type { LoginAccountResponse } from "./generated/codex/v2/LoginAccountResponse.js";
import type { ThreadMemoryModeSetResponse } from "./generated/codex/v2/ThreadMemoryModeSetResponse.js";
import type { ThreadMemoryModeSetParams } from "./generated/codex/v2/ThreadMemoryModeSetParams.js";
import type { ThreadMemoryReadParams } from "./generated/codex/v2/ThreadMemoryReadParams.js";
import type { ThreadMemoryReadResponse } from "./generated/codex/v2/ThreadMemoryReadResponse.js";
import type { MemoryStatusParams } from "./generated/codex/v2/MemoryStatusParams.js";
import type { MemoryStatusResponse } from "./generated/codex/v2/MemoryStatusResponse.js";
import type { ThreadStartParams } from "./generated/codex/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./generated/codex/v2/ThreadStartResponse.js";
import type { ThreadResumeParams } from "./generated/codex/v2/ThreadResumeParams.js";
import type { ThreadResumeResponse } from "./generated/codex/v2/ThreadResumeResponse.js";
import type { ThreadForkParams } from "./generated/codex/v2/ThreadForkParams.js";
import type { ThreadForkResponse } from "./generated/codex/v2/ThreadForkResponse.js";
import type { ThreadUnsubscribeParams } from "./generated/codex/v2/ThreadUnsubscribeParams.js";
import type { ThreadUnsubscribeResponse } from "./generated/codex/v2/ThreadUnsubscribeResponse.js";
import type { ThreadLoadedListResponse } from "./generated/codex/v2/ThreadLoadedListResponse.js";
import type { ThreadReadParams } from "./generated/codex/v2/ThreadReadParams.js";
import type { ThreadReadResponse } from "./generated/codex/v2/ThreadReadResponse.js";
import type { TurnStartParams } from "./generated/codex/v2/TurnStartParams.js";
import type { TurnStartResponse } from "./generated/codex/v2/TurnStartResponse.js";
import type { ThreadItem } from "./generated/codex/v2/ThreadItem.js";
import type { Turn } from "./generated/codex/v2/Turn.js";

// Explicit roots keep the directory recorded for history out of the command's write policy.
const localEnvironment = (cwd: string) => [{ environmentId: "local", cwd, runtimeWorkspaceRoots: [] }];

type Session = { conversationId?: string; threadId: string; submitted: boolean; taskSource?: RuntimeAgent["taskSource"]; applicationTools: boolean };
type AssistantMessage = { text: string; phase?: string | null; completed: boolean };
type Notification = { type: "notification"; method: string; params: any }
  | { type: "denied"; params: { threadId?: string; turnId?: string } };
type CodexEvent = Notification
  | { type: "submitted"; state: Active; answer: Outcome<TurnStartResponse> }
  | { type: "timeout"; state: Active };
type Active = {
  threadId: string;
  ownerRequest: boolean;
  turnId?: string;
  children: Map<string, { turnId?: string | null }>;
  retiring?: "pending" | "unconfirmed";
  early: Notification[];
  messages: Map<string, AssistantMessage>;
  attachments: RuntimeAttachment[];
  toolController: AbortController;
  toolLease?: RuntimeToolLease;
  onRetrieval?: () => void;
  generatedItems: Set<string>;
  generatedBytes: number;
  imageDeliveryFailed: boolean;
  done: Promise<RuntimeReply>;
  resolve: (reply: RuntimeReply) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  cancelled: boolean;
  interruption?: Promise<void>;
  approvalDenied: boolean;
  acknowledged: Promise<void>;
  acknowledge: () => void;
  terminal: Promise<void>;
  terminate: () => void;
};

function turnContext(agent: RuntimeAgent, session: Session, now: number): TurnStartParams["additionalContext"] {
  const root = agent.conversationId && !session.submitted ? agent.initialContext : undefined;
  return {
    family_agent_instructions: { kind: "application", value: agent.instructions ?? "" },
    ...(!agent.taskSource && { family_agent_clock: {
      kind: "application" as const,
      value: `${scheduleLocalTime(now, familyTimeZone())} (${new Date(now).toISOString()})`,
    } }),
    ...(root && { matrix_thread_root: { kind: "untrusted" as const, name: "matrix_thread_root", value: root } }),
  };
}

type Environment = {
  applicationTools: RuntimeToolServer;
  turnTimeoutMs: number;
  interruptTimeoutMs: number;
  privatePaths: RegExp;
  sanitizeError(error: unknown): string;
};

// The native topic index contains private task descriptions, filenames and thread IDs.
// Only the human-readable profile sections belong on the shared panel.
function memorySections(summary: string): RuntimeMemory["summary"] {
  const sections: NonNullable<RuntimeMemory["summary"]> = [];
  let recognized = false;
  for (const part of summary.split(/^[ \t]*##[ \t]+/m).slice(1)) {
    const [title, ...lines] = part.split(/\r?\n/);
    if (!/^(User Profile|User preferences|General Tips)$/i.test(title.trim())) break;
    recognized = true;
    const text = lines
      .filter((line) => !/rollout_summaries\/|thread_id\s*=|\b(?:password|api[_ -]?key|client[_ -]?secret|(?:access|refresh)[_ -]?token)["']?\s*[:=]/i.test(line))
      .join("\n").trim();
    if (text) sections.push({ title: title.trim(), text });
  }
  return recognized ? sections : null;
}

/** One Agent process owns its main timeline, Matrix threads, helpers and memory. */
export class CodexAgent {
  private readonly sessions = new Map<string, Session>();
  private active?: Active;
  private voice?: AbortController;
  private stopping?: Promise<void>;
  private disconnected = false;

  constructor(private readonly store: Store, readonly client: CodexConnection,
    private readonly method: CodexAuthMethod, private readonly env: Environment) {
    client.on("notification", this.notification);
    client.on("approval-denied", this.denied);
    client.on("disconnect", this.lost);
    client.on("exit", this.lost);
  }

  get retired() { return this.disconnected || !!this.stopping; }
  get terminal() { return this.active?.terminal; }

  async start(tokens: CodexTokens, siwc?: string) {
    if (this.method === "siwc") await this.client.setAccessToken(siwc);
    this.checkConnection();
    await this.client.start();
    this.checkConnection();
    if (this.method === "codex") {
      await tokens.connect(this.client, () => {
        const state = this.active;
        if (!state) { void this.close().catch(() => {}); return; }
        state.reject(new AppError(503, "Codex Native Login could not be renewed. Check Settings and send a new message."));
        void this.interrupt(state).catch(() => {});
      });
    } else if (this.method === "apiKey") {
      const apiKey = await tokens.apiKey();
      const login = await this.request<LoginAccountResponse>("account/login/start", { type: "apiKey", apiKey });
      if (login.type !== "apiKey") throw new AppError(503, "The Agent could not use the selected API key.");
    }
    this.checkConnection();
  }

  private readonly notification = (method: string, params: any) => this.receive({ type: "notification", method, params });
  private readonly denied = (params: {threadId?: string; turnId?: string}) => this.receive({ type: "denied", params });
  private readonly lost = () => {
    this.disconnected = true;
    this.client.refreshTokens = undefined;
    if (this.active) this.finish(this.active, new AppError(503, "Codex App Server disconnected. The interrupted request was not replayed. Send a new message to continue."));
  };

  private checkConnection() {
    if (this.retired) throw new AppError(503, "Codex App Server disconnected. Send a fresh message to continue.");
  }

  private async request<T = unknown>(method: string, params: unknown) {
    this.checkConnection();
    const reply = await this.client.request<T>(method, params);
    this.checkConnection();
    return reply;
  }

  private receive(event: CodexEvent) {
    switch (event.type) {
      case "notification": case "denied": {
        const state = this.active;
        if (!state) return;
        if (event.params?.threadId !== state.threadId) {
          if (event.type === "notification" && event.params?.threadId)
            this.childNotification(state, event.method, event.params);
          return;
        }
        if (!state.turnId) {
          if (state.early.length < 10_000) state.early.push(event);
          else this.finish(state, new AppError(502, "Codex sent too many events before acknowledging the turn."));
          return;
        }
        return this.handleTurnNotification(state, event);
      }
      case "submitted": {
        const { state, answer } = event;
        if (this.active !== state) return;
        if (answer.type === "failed") return this.finish(state, this.failure(answer.error));
        const { turn } = answer.result;
        if (!turn?.id) return this.finish(state, new AppError(502, "Codex did not start a turn."));
        state.turnId = turn.id;
        state.acknowledge();
        for (const item of state.early.splice(0)) this.handleTurnNotification(state, item);
        if (this.active !== state || state.retiring) return;
        if (turn.status !== "inProgress") return this.completed(state, turn);
        if (state.cancelled) void this.interrupt(state).catch(() => {});
        else {
          state.timer = setTimeout(() => this.receive({ type: "timeout", state }), this.env.turnTimeoutMs);
          state.timer.unref();
        }
        return;
      }
      case "timeout":
        if (this.active === event.state && !event.state.cancelled)
          void this.interrupt(event.state, "Codex took too long to finish. The request was cancelled; send a new message to continue.").catch(() => {});
    }
  }

  private failure(error: unknown) {
    return new AppError(error instanceof AppError ? error.status : 400, this.env.sanitizeError(error));
  }

  private async loadSession(agent: RuntimeAgent, dir: string, defaults: RuntimeDefaults, toolConfig?: Record<string, any>, voice = false): Promise<Session> {
    const existing = this.sessions.get(dir);
    if (existing && !voice && !toolConfig && !agent.taskSource && !existing.taskSource) return existing;
    const saved = this.store.codex.thread(agent);
    const maintenance = agent.conversationId === memoryConversationId;
    if (agent.conversationId && !maintenance) {
      // Keep only the most recently used Matrix thread loaded for each Agent.
      // Its native history and mapping survive unsubscription.
      for (const [otherDir, session] of this.sessions)
        if (otherDir !== dir && session.conversationId && session.conversationId !== memoryConversationId)
          await this.unloadSession(otherDir);
    }
    let threadId = existing?.submitted ? existing.threadId : saved?.submitted ? saved.threadId : undefined;
    let importing = false;
    if (threadId && !existing?.submitted) {
      const params: ThreadReadParams = { threadId, includeTurns: false };
      const { thread } = await this.request<ThreadReadResponse>("thread/read", params);
      verifyThread(thread, threadId, dir);
      if (this.store.codex.sharedThread(agent) === threadId) {
        // Old shared threads were created with memory disabled. Enable once,
        // after both homes confirm ownership. Preserve subsequent native decisions.
        const memory: ThreadMemoryModeSetParams = { threadId, mode: "enabled" };
        await this.request<ThreadMemoryModeSetResponse>("thread/memoryMode/set", memory);
        importing = true;
      }
    }
    if (existing) await this.unloadSession(dir);
    else if ((voice || toolConfig || agent.taskSource) && threadId) {
      // Retire any loaded configuration before installing a fresh per-message capability.
      await this.unloadThread(threadId);
    }
    const common = {
      // The private directory identifies the conversation. Codex otherwise
      // defaults its runtime roots to cwd when the list is omitted.
      cwd: dir, runtimeWorkspaceRoots: [] as string[], model: defaults.model,
      modelProvider: this.method === "siwc" ? "openai_chatgpt_plan" : "openai", approvalPolicy: "on-request", permissions: "family_agent",
      config: {
        web_search: maintenance || (agent.taskSource && agent.taskSource !== "web") ? "disabled" : "live",
        ...((maintenance || voice || agent.taskSource) && {
          features: { ...codexFeatures, image_generation: false, ...(maintenance && { multi_agent_v2: false }) },
        }),
        // Keep the native pipeline enabled, but never extract the trigger's own history.
        ...(maintenance && {
          agents: { enabled: false },
          memories: { generate_memories: false, use_memories: false, dedicated_tools: false, min_rollout_idle_hours: memoryIdleHours },
        }),
        project_doc_max_bytes: 0, thread_unload_delay_secs: 0,
        // Disabled entries still require a valid native transport configuration.
        mcp_servers: { family_app: { enabled: false, url: "http://127.0.0.1:9/mcp" } }, ...toolConfig,
      },
    } as const;
    let response: ThreadStartResponse | ThreadResumeResponse | ThreadForkResponse;
    const checkSession = (opened: typeof response) => {
      if (opened.cwd !== dir || !Array.isArray(opened.runtimeWorkspaceRoots) || opened.runtimeWorkspaceRoots.length !== 0 ||
          opened.activePermissionProfile?.id !== common.permissions || opened.approvalPolicy !== common.approvalPolicy)
        throw new AppError(502, "Codex did not confirm the conversation permissions. No message was sent.");
    };
    if (threadId) {
      // Codex retains the media history. Only the latest turn ID and status are needed for recovery.
      const params: ThreadResumeParams = {
        ...common, threadId, excludeTurns: true,
        initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "notLoaded" },
      };
      try {
        response = await this.request<ThreadResumeResponse>("thread/resume", params);
        checkSession(response);
        if (response.thread.id !== threadId) throw new AppError(502, "Codex resumed a different conversation. No message was sent.");
      } catch (error) {
        if (!(error instanceof Error) || (error as Error & { reason?: string }).reason !== "modelProviderMismatch") throw error;
        // Native threads bind their provider. Fork the stored history after an explicit
        // connection switch; this neither resubmits a message nor discards the source.
        const fork: ThreadForkParams = { ...common, threadId, ephemeral: false, excludeTurns: true };
        response = await this.request<ThreadForkResponse>("thread/fork", fork);
        checkSession(response);
        if (!response.thread.id || response.thread.id === threadId || response.modelProvider !== common.modelProvider)
          throw new AppError(502, "Codex could not continue the saved history with this connection. No message was sent.");
      }
      // Metadata alone can be readable even when the fork's base is missing.
      // Only a confirmed resume or provider fork completes the transfer.
      if (importing) this.store.codex.finishThreadImport(agent, threadId, response.thread.id);
      else if (threadId !== response.thread.id) this.store.codex.saveThread(agent, response.thread.id, true);
      threadId = response.thread.id;
      if (response.thread.status?.type === "active") {
        const turns = "initialTurnsPage" in response ? response.initialTurnsPage?.data : response.thread.turns;
        const turn = turns?.findLast((turn) => turn.status === "inProgress");
        if (!turn) throw new AppError(409, "Codex reports an active conversation without its turn ID. Wait before retrying this Agent.");
        const state = this.createActive(agent, threadId);
        state.turnId = turn.id;
        state.acknowledge();
        await this.interrupt(state);
      }
    } else {
      const params: ThreadStartParams = {
        ...common, environments: localEnvironment(dir), ephemeral: false, allowProviderModelFallback: false,
      };
      response = await this.request<ThreadStartResponse>("thread/start", params);
      checkSession(response);
      threadId = response.thread.id;
      if (typeof threadId !== "string" || !threadId) throw new AppError(502, "Codex did not create a conversation.");
      this.store.codex.saveThread(agent, threadId, false);
    }
    const session = { conversationId: agent.conversationId, threadId,
      submitted: !!(existing?.submitted || saved?.submitted), taskSource: agent.taskSource, applicationTools: !!toolConfig };
    if ([...this.sessions.entries()].some(([otherDir, other]) => otherDir !== dir && other.threadId === threadId))
      throw new AppError(400, "Two conversations have the same saved Codex thread. Restore the correct mapping before continuing.");
    this.sessions.set(dir, session);
    return session;
  }

  async initialize(agent: RuntimeAgent, dir: string, defaults: RuntimeDefaults) {
    // Empty threads have no persistent rollout until their first turn.
    if (!this.store.codex.thread(agent)?.submitted) return false;
    const previous = this.sessions.get(dir);
    return await this.loadSession(agent, dir, defaults) !== previous;
  }

  async memory(id: string): Promise<RuntimeMemory> {
    verifyAgentHome(this.client.homeDir);
    // Memory is shared across this Agent's conversations. Prefer the main one,
    // but a Matrix thread may be the only loaded session. Never resume one here.
    const loaded = [...this.sessions.entries()].filter(([, s]) => s.submitted && s.conversationId !== memoryConversationId);
    const [dir, session] = loaded.find(([, s]) => !s.conversationId) ?? loaded[0] ?? [];
    const checkSession = () => {
      if (!session) return;
      const saved = this.store.codex.thread({ id, conversationId: session.conversationId });
      if (this.sessions.get(dir) !== session || !saved?.submitted || saved.threadId !== session.threadId)
        throw new Error("The memory session changed.");
    };
    checkSession();
    const [status, read] = await Promise.all([
      this.request<MemoryStatusResponse>("memory/status", {} satisfies MemoryStatusParams).catch(() => null),
      session ? this.request<ThreadMemoryReadResponse>("thread/memory/read",
        { threadId: session.threadId } satisfies ThreadMemoryReadParams).catch(() => null) : null,
    ]);
    this.checkConnection();
    verifyAgentHome(this.client.homeDir);
    checkSession();
    const count = status?.v2ConsolidatedThreads;
    const summary = read?.summary;
    return {
      consolidated_sessions: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null,
      summary: typeof summary === "string" && Buffer.byteLength(summary) <= 65536
        ? memorySections(this.env.sanitizeError(summary)) : null,
    };
  }

  private async unloadSession(dir: string) {
    const session = this.sessions.get(dir);
    if (!session) return;
    if (this.active?.threadId === session.threadId) throw new AppError(409, "This Agent already has an active Codex turn.");
    await this.unloadThread(session.threadId);
    if (this.sessions.get(dir) === session) this.sessions.delete(dir);
  }

  private async unloadThread(threadId: string) {
    const params: ThreadUnsubscribeParams = { threadId };
    const response = await this.request<ThreadUnsubscribeResponse>("thread/unsubscribe", params);
    if (response.status === "notLoaded") return;
    // A loaded thread ignores resume configuration. Wait for its zero-delay unload
    // before installing a fresh per-run MCP capability; other Agents stay loaded.
    const deadline = Date.now() + 2000;
    for (;;) {
      const loaded = await this.request<ThreadLoadedListResponse>("thread/loaded/list", {});
      if (!Array.isArray(loaded.data)) throw new AppError(502, "Codex could not refresh its application tools.");
      if (!loaded.data.includes(threadId)) break;
      if (Date.now() >= deadline) throw new AppError(409, "Codex is still closing the previous tool session. Try again shortly.");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }

  async call(agent: RuntimeAgent, dir: string, defaults: RuntimeDefaults, call: RuntimeCall, checkCurrent: () => void) {
    if (this.method !== "codex" || this.active || this.voice) throw new AppError(409, "Voice calling is unavailable.");
    const controller = this.voice = new AbortController();
    const signal = AbortSignal.any([call.signal, controller.signal]);
    try {
      const session = await this.loadSession(agent, dir, defaults, undefined, true);
      const submitted = () => {
        if (session.submitted) return;
        this.store.codex.saveThread(agent, session.threadId, true);
        session.submitted = true;
      };
      try {
        checkCurrent();
        await realtime(this.client, session.threadId, agent, { ...call, signal }, this.store.now(), {
          limit: this.env.turnTimeoutMs, stopLimit: this.env.interruptTimeoutMs,
          submitted, retired: () => this.retired, retire: () => this.close(),
        });
      } finally {
        if (!this.retired) {
          try { await this.unloadSession(dir); }
          catch { await this.close(); }
        }
        if (!session.submitted && !this.retired) {
          // Silence can leave a new thread without a rollout. Only bind the
          // first call permanently if native history exists after unload.
          const params: ThreadReadParams = { threadId: session.threadId, includeTurns: false };
          const saved = await this.request<ThreadReadResponse>("thread/read", params).catch(() => undefined);
          if (saved?.thread.path) {
            verifyThread(saved.thread, session.threadId, dir);
            submitted();
          }
        }
      }
    } finally { this.voice = undefined; }
  }

  async run(agent: RuntimeAgent, dir: string, defaults: RuntimeDefaults, model: Model,
    text: string, media: MediaInput[], checkCurrent: () => void): Promise<RuntimeReply> {
    let state: Active | undefined;
    let toolLease: RuntimeToolLease | undefined;
    const toolController = new AbortController();
    try {
      if (agent.taskSource && agent.tools && (agent.taskSource !== "owner" || !agent.tools.definitions.length ||
          agent.tools.definitions.some((tool) => !readOnlyToolDefinitions.some((read) => read.name === tool.name))))
        throw new AppError(400, "Scheduled turns cannot register tools outside the read-only set.");
      const attachments = media.map(({ mimeType, data }) => {
        const url = `data:${mimeType};base64,${data}`;
        const item = mimeType.startsWith("audio/") ? { type: "audio" as const, url } : { type: "image" as const, url };
        if (!model.inputModalities.includes(item.type))
          throw new AppError(415, `The selected Codex model does not support ${item.type} input. Please send your message as text.`);
        return item;
      });
      if (!agent.tools?.definitions.length && this.sessions.get(dir)?.applicationTools)
        await this.unloadSession(dir);
      if (agent.tools?.definitions.length) toolLease = await this.env.applicationTools.register({
        tools: agent.tools, signal: toolController.signal,
        ready: async (threadId, turnId) => !!state && this.activeToolAllowed(state, threadId, turnId),
        sanitize: (error) => this.env.sanitizeError(error),
      });
      this.checkConnection();
      const session = await this.loadSession(agent, dir, defaults, toolLease?.config);
      this.checkConnection();
      checkCurrent();
      if (this.active) throw new AppError(409, "This Agent already has an active Codex turn.");
      // A turn can finish before turn/start's response is read. Register before sending it.
      state = this.createActive(agent, session.threadId);
      state.toolController = toolController;
      state.toolLease = toolLease;
      const levels = model.supportedReasoningEfforts.map((option) => option.reasoningEffort);
      const input: TurnStartParams["input"] = [];
      const maintenance = agent.conversationId === memoryConversationId;
      // Codex 0.177.3 requires a nonempty input array to start its native
      // memory pipeline. The trigger carries one empty text item and no context.
      if (maintenance || text) input.push({ type: "text", text, text_elements: [] });
      input.push(...attachments);
      const params: TurnStartParams = {
        threadId: session.threadId, model: defaults.model, environments: localEnvironment(dir), runtimeWorkspaceRoots: [],
        approvalPolicy: "on-request", permissions: "family_agent",
        effort: levels.includes(defaults.thinking_level) ? defaults.thinking_level : levels.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : levels[0] ?? null,
        ...(agent.taskSource ? { outputSchema: taskResultSchema } : {}),
        ...(!maintenance && { additionalContext: turnContext(agent, session, this.store.now()) }),
        input,
      };
      if (!session.submitted) {
        // Persist before submitting: a process failure must not forget an uncertain execution.
        this.store.codex.saveThread(agent, session.threadId, true);
        session.submitted = true;
      }
      const active = state;
      await effect(() => this.request<TurnStartResponse>("turn/start", params),
        (answer) => this.receive({ type: "submitted", state: active, answer }));
    } catch (error) {
      if (state) this.finish(state, this.failure(error));
      else { toolController.abort(); toolLease?.revoke(); throw error; }
    }
    return state!.done;
  }

  private childNotification(parent: Active, method: string, params: any) {
    const { threadId, turn } = params;
    if (method === "turn/started" && parent.turnId && turn?.rootTurnId === parent.turnId && turn.id &&
        !this.store.codex.isConversation(threadId)) {
      // Follow-ups can wake an earlier helper without a new spawn event.
      const child = parent.children.get(threadId) ?? {};
      child.turnId = turn.id;
      parent.children.set(threadId, child);
      return;
    }
    const child = parent.children.get(threadId);
    if (!child) return;
    if (method === "thread/closed") parent.children.delete(threadId);
    if (method === "turn/completed" && turn?.id && turn.id === child.turnId) child.turnId = null;
    if (parent.retiring === "unconfirmed" && (method === "thread/closed" || method === "turn/completed"))
      this.finish(parent);
    if (params.turnId && params.turnId === child.turnId) {
      if (params.item?.type === "webSearch") parent.onRetrieval?.();
      if (params.item?.type === "subAgentActivity") this.trackChild(parent, params.item);
    }
  }

  private trackChild(state: Active, item: Extract<ThreadItem, { type: "subAgentActivity" }>) {
    const id = item.agentThreadId;
    if (!id || state.children.has(id) || state.threadId === id || this.store.codex.isConversation(id)) return;
    if (item.kind === "started" || item.kind === "interacted") state.children.set(id, {});
  }

  private handleTurnNotification(state: Active, event: Notification) {
    if (this.active !== state || state.retiring) return;
    if (event.type === "denied") {
      if (!event.params.turnId || event.params.turnId === state.turnId) state.approvalDenied = true;
      return;
    }
    const { method, params } = event;
    if ((params?.turnId ?? params?.turn?.id) !== state.turnId) return;
    if (method === "item/agentMessage/delta" && typeof params.itemId === "string" && typeof params.delta === "string") {
      const message = state.messages.get(params.itemId) ?? { text: "", completed: false };
      if (!message.completed) message.text += params.delta;
      state.messages.set(params.itemId, message);
    }
    if (method === "item/started" || method === "item/completed") this.item(state, params.item, method === "item/completed");
    if (method === "error" && !params.willRetry)
      // Keep the active slot until turn/completed so a new request cannot steer failed work.
      state.reject(new AppError(400, this.env.sanitizeError(params.error?.message ?? "The Codex request failed.")));
    if (method === "turn/completed") this.completed(state, params.turn);
  }

  private item(state: Active, item: ThreadItem, completed: boolean) {
    if (item?.type === "subAgentActivity") return this.trackChild(state, item);
    if (item?.type === "webSearch") return state.onRetrieval?.();
    if (state.ownerRequest && item?.type === "imageGeneration" && completed && item.status === "completed" && !state.cancelled
      && this.method !== "siwc" && !state.generatedItems.has(item.id)) {
      state.generatedItems.add(item.id);
      try {
        const image = generatedImage(this.client.homeDir, state.threadId, item);
        const length = Buffer.byteLength(image.data, "base64");
        if (state.generatedItems.size > 4 || state.generatedBytes + length > MAX_GENERATED_IMAGE_BYTES)
          throw new AppError(400, "Generated images exceed the delivery limit.");
        state.generatedBytes += length;
        state.attachments.push(image);
      } catch { state.imageDeliveryFailed = true; }
      return;
    }
    if (item?.type !== "agentMessage") return;
    const prior = state.messages.get(item.id);
    state.messages.set(item.id, {
      text: completed ? item.text : prior?.text || item.text,
      phase: item.phase, completed,
    });
  }

  private completed(state: Active, turn: Turn) {
    if (turn.status !== "completed" || state.cancelled) {
      this.finish(state, new AppError(400, state.cancelled || turn.status === "interrupted"
        ? "The Agent request was cancelled. Send a new message to continue."
        : this.env.sanitizeError(turn.error?.message ?? "The Codex request failed.")));
      return;
    }
    for (const item of turn.items ?? []) this.item(state, item, true);
    const final = [...state.messages.values()].filter((message) => message.phase !== "commentary");
    const text = final.map((message) => message.text).filter(Boolean).join("\n\n");
    const limitation = state.ownerRequest && state.approvalDenied ? "The service cannot approve elevated commands or additional file access." : "";
    const imageLimitation = state.imageDeliveryFailed ? "A generated image could not be delivered. Each reply supports up to four PNG, JPEG, WebP, or GIF images totaling at most 8 MiB." : "";
    this.finish(state, undefined, {
      text: [text.replace(this.env.privatePaths, "[private path]"), limitation, imageLimitation].filter(Boolean).join("\n\n"),
      ...(state.attachments.length && { attachments: state.attachments }),
    });
  }

  private finish(state: Active, error?: Error, reply?: RuntimeReply) {
    if (this.active !== state) return;
    clearTimeout(state.timer);
    state.toolController.abort();
    state.toolLease?.revoke();
    state.acknowledge();
    if (state.children.size && !this.retired) {
      if (state.retiring === "pending") return;
      state.retiring = "pending";
      void effect(() => this.retireChildren(state), (outcome) => {
        if (this.active !== state) return;
        if (outcome.type === "failed" && state.children.size) {
          // Keep the Agent slot occupied until every child has stopped.
          state.retiring = "unconfirmed";
          state.reject(new AppError(503, "Codex could not confirm that the previous work stopped. Stop this Agent again before retrying."));
          return;
        }
        this.settle(state, error, reply);
      });
      return;
    }
    this.settle(state, error, reply);
  }

  private async retireChildren(state: Active) {
    // App Server does not cascade a parent interrupt or unsubscribe to its
    // children. A spawn notification can precede the child's turn/started.
    const deadline = Date.now() + this.env.interruptTimeoutMs;
    // Descendants can still start while their parent is retiring.
    while (state.children.size) {
      const pending = Array.from(state.children, async ([threadId, child]) => {
        while (child.turnId === undefined && state.children.has(threadId) && Date.now() < deadline) {
          if (this.retired) return;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
        if (!state.children.has(threadId)) return;
        const turnId = child.turnId;
        if (turnId) {
          try { await this.request("turn/interrupt", { threadId, turnId }); }
          catch (error) { if (turnId === child.turnId) throw error; }
        }
        await this.unloadThread(threadId);
        state.children.delete(threadId);
      });
      const outcomes = await Promise.allSettled(pending);
      if (this.retired) return;
      const failed = outcomes.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  }

  private settle(state: Active, error?: Error, reply?: RuntimeReply) {
    this.active = undefined;
    state.terminate();
    if (error) state.reject(error);
    else if (state.cancelled) state.reject(new AppError(400, "The Agent request was cancelled."));
    else state.resolve(reply ?? { text: "" });
  }

  private async activeToolAllowed(state: Active, threadId: string, turnId: string) {
    if (state.threadId !== threadId || state.cancelled) return false;
    // Tool requests may race the turn/start response. Correlate before attaching side effects.
    if (!state.turnId) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([state.acknowledged, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.env.interruptTimeoutMs); timer.unref(); })]);
      } finally { clearTimeout(timer); }
    }
    return !!turnId && state.turnId === turnId && this.active === state && !state.cancelled && !state.toolController.signal.aborted;
  }

  private async interrupt(state: Active, message = "The Agent request was cancelled.") {
    // A renewal failure and Stop can both cancel the same still-running turn.
    if (state.interruption) return state.interruption;
    state.cancelled = true;
    state.toolController.abort();
    state.toolLease?.revoke();
    if (!state.turnId || state.retiring === "pending") return;
    state.interruption = this.interruptAndWait(state, message);
    try { await state.interruption; }
    finally { state.interruption = undefined; }
  }

  private async interruptAndWait(state: Active, message: string) {
    let timer: NodeJS.Timeout | undefined;
    try {
      if (state.retiring === "unconfirmed") this.finish(state, new AppError(400, message));
      else await this.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId });
      await Promise.race([
        state.terminal,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AppError(503, "Codex has not confirmed cancellation. Wait before retrying this Agent.")), this.env.interruptTimeoutMs); timer.unref(); }),
      ]);
    } catch (error) {
      // Retain the active slot until the terminal event arrives; turn/start would otherwise steer it.
      state.reject(new AppError(503, message + " Codex has not confirmed cancellation."));
      throw error;
    } finally { clearTimeout(timer); }
  }

  private createActive(agent: RuntimeAgent, threadId: string): Active {
    const done = Promise.withResolvers<RuntimeReply>();
    const acknowledged = Promise.withResolvers<void>();
    const terminal = Promise.withResolvers<void>();
    void done.promise.catch(() => {});
    const state: Active = {
      ownerRequest: !agent.taskSource && agent.conversationId !== memoryConversationId, threadId, children: new Map(),
      early: [], messages: new Map(), attachments: [],
      toolController: new AbortController(), generatedItems: new Set(), generatedBytes: 0, imageDeliveryFailed: false,
      cancelled: false, approvalDenied: false,
      onRetrieval: agent.taskSource === "owner" ? () => {
        // Private wakes disable web tools. Reject any unexpected search before publishing a reply.
        state.toolController.abort();
        state.reject(new AppError(403, "Web search is unavailable for private tasks."));
      } : agent.tools?.onRetrieval,
      done: done.promise, resolve: done.resolve, reject: done.reject,
      acknowledged: acknowledged.promise, acknowledge: acknowledged.resolve,
      terminal: terminal.promise, terminate: terminal.resolve,
    };
    this.active = state;
    return state;
  }

  async interruptCurrent() {
    this.voice?.abort();
    if (this.active) await this.interrupt(this.active);
  }

  close() {
    if (this.stopping) return this.stopping;
    this.voice?.abort();
    this.client.refreshTokens = undefined;
    this.client.off("notification", this.notification);
    this.client.off("approval-denied", this.denied);
    this.client.off("disconnect", this.lost);
    this.client.off("exit", this.lost);
    this.stopping = this.client.close();
    if (this.active) this.finish(this.active, new AppError(409, "The Agent runtime was deactivated."));
    this.sessions.clear();
    return this.stopping;
  }
}
