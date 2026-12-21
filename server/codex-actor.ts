import { createHmac, randomBytes } from "node:crypto";
import type { Store } from "./store.js";
import { resolve } from "node:path";
import type { EventEmitter } from "node:events";
import { AppError } from "./validation.js";
import { agentHome, CodexClient, type CodexConnection } from "./codex-client.js";
import { CodexAgent } from "./codex-agent.js";
import { CodexTokens } from "./codex-tokens.js";
import { conversationDirectory, copySharedThread, verifyThread } from "./codex-history.js";
import { ChatGptAuth } from "./chatgpt-auth.js";
import { RuntimeToolServer } from "./runtime-tool-server.js";
import { CodexAuthState, type NativeAuthCheckpoint } from "./codex-auth-state.js";
import { memoryConversationId, type CodexAuthMethod, type CodexAccount } from "./codex-store.js";
import type { AgentRuntime, MediaInput, RuntimeAgent, RuntimeCall, RuntimeDefaults, RuntimeModel, RuntimeReply } from "./runtime.js";
import type { ThreadReadResponse } from "./generated/codex/v2/ThreadReadResponse.js";
import type { Model } from "./generated/codex/v2/Model.js";
import type { ModelListResponse } from "./generated/codex/v2/ModelListResponse.js";
import type { GetAccountResponse } from "./generated/codex/v2/GetAccountResponse.js";
import type { LoginAccountResponse } from "./generated/codex/v2/LoginAccountResponse.js";
export type { CodexConnection } from "./codex-client.js";

type LoginState = { status: "pending" | "complete" | "error" | "cancelled"; method?: CodexAuthMethod; loginId?: string; error?: string; authUrl?: string; verificationUrl?: string; userCode?: string };
type AccountStatus = {
  version: string; authenticated: boolean; account: CodexAccount | null;
  auth_method: CodexAuthMethod; selected_auth_method: CodexAuthMethod;
  connections: Record<CodexAuthMethod, { configured: boolean; account?: CodexAccount }>;
  registrations: ReturnType<ChatGptAuthentication["registrations"]>;
  message?: string;
  login?: Omit<LoginState, "status"> & {status: string; prompt?: string; redirectUri?: string};
};
export interface ChatGptAuthentication extends EventEmitter {
  status(): { type: "chatgpt"; email?: string; subject: string; clientId: string; auth_method: "siwc"; reauthorizationRequired?: boolean } | null;
  registrations(): Array<{ id: string; email?: string; active?: boolean }>;
  version(): string;
  begin(options?: { newAccount?: boolean; registrationId?: string }): Promise<{ type: "chatgpt"; loginId: string; authUrl: string; redirectUri: string }>;
  submit(loginId: string, callbackUrl: string): Promise<void>;
  loginStatus(): { status: string; loginId?: string; error?: string; prompt?: string; redirectUri?: string; authUrl?: string } | undefined;
  accessToken(): Promise<string | undefined>;
  sanitizeError(error: unknown): string;
  logout(): Promise<{ revocationConfirmed: boolean }>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}
type Options = {
  client?: CodexConnection;
  agentClient?: (id: string) => CodexConnection;
  turnTimeoutMs?: number;
  interruptTimeoutMs?: number;
  loginTimeoutMs?: number;
  authentication?: ChatGptAuthentication;
};

/** One global connection selection and native login owner. Each Agent has a separate execution process. */
export class CodexActor implements AgentRuntime {
  readonly client: CodexConnection;
  readonly authentication: ChatGptAuthentication;
  onAuthenticationChanged?: () => void;
  private readonly agentClient: (id: string) => CodexConnection;
  private readonly agents = new Map<string, CodexAgent>();
  private tokens = new CodexTokens(this.request.bind(this));
  private readonly privatePaths: RegExp;
  private readonly authState: CodexAuthState;
  private authStateReady = false;
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly stoppingAgents = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly catalog = new Map<string, Model>();
  private readonly applicationTools = new RuntimeToolServer();
  private readonly versionKey = randomBytes(32);
  private readonly submittedSecrets = new Set<string>();
  private readonly turnTimeoutMs: number;
  private readonly interruptTimeoutMs: number;
  private authQueue: Promise<unknown> = Promise.resolve();
  private authChanging = false;
  private preparing = 0;
  private connection = 0;
  private revision = 0;
  private loginState?: LoginState;
  private nativeLogin?: { id?: string; early: any[]; checkpoint: NativeAuthCheckpoint; timer?: NodeJS.Timeout };
  private readonly loginTimeoutMs: number;
  private admission: Promise<void> = Promise.resolve();
  private leases = 0;
  private idle: Promise<void> = Promise.resolve();
  private idleResolve?: () => void;
  private processToken?: string;
  private notificationPending = false;
  private closed = false;
  private deactivating = false;
  private deactivation?: Promise<void>;

  constructor(private readonly store: Store, options: Options = {}) {
    this.agentClient = options.agentClient ?? ((agentId) => new CodexClient(store.dir, { agentId }));
    this.client = options.client ?? new CodexClient(store.dir);
    this.authentication = options.authentication ?? new ChatGptAuth(store, {
      beforeCommit: (reason) => this.beforeCredentialCommit(reason),
    });
    this.authState = new CodexAuthState(store, this.client.homeDir);
    this.authentication.on("changed", (reason: string) => this.credentialsChanged(reason));
    const root = resolve(store.dir, "codex").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.privatePaths = new RegExp(String.raw`(?:file://|sandbox:)?${root}(?:/[^\s\x60"'<>\)\]]*)?`, "g");
    this.turnTimeoutMs = options.turnTimeoutMs ?? 10 * 60_000;
    this.interruptTimeoutMs = options.interruptTimeoutMs ?? 5000;
    this.loginTimeoutMs = options.loginTimeoutMs ?? 15 * 60_000;
    this.client.on("notification", (method, params) => this.notification(method, params));
    const disconnect = () => {
      this.connection++;
      if (this.nativeLogin?.id && !this.closed && !this.deactivating)
        void this.completeNativeLogin(this.nativeLogin.id, false, "Codex disconnected during sign in. Start again.");
    };
    this.client.on("disconnect", disconnect);
    this.client.on("exit", disconnect);
  }

  private credentialsChanged(reason: string) {
    this.ensureAuthState();
    if (reason === "login") {
      if (this.store.codex.selected !== "siwc") this.store.codex.select("siwc");
      this.authState.clearNativeFile();
    }
    this.revision++;
    this.catalog.clear();
    if (reason === "login" || reason === "logout") this.notifyAuthenticationChanged();
  }

  private notification(method: string, params: any) {
    if (method === "account/login/completed" && this.nativeLogin && typeof params?.loginId === "string") {
      if (!this.nativeLogin.id) {
        if (this.nativeLogin.early.length < 16) this.nativeLogin.early.push(params);
      } else if (params.loginId === this.nativeLogin.id) void this.completeNativeLogin(params.loginId, params.success === true, params.error);
      return;
    }
    if (method === "account/updated") this.revision++;
  }

  private failure(error: unknown) {
    return new AppError(error instanceof AppError ? error.status : 400, this.sanitizeError(error));
  }

  async initialize() {
    if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
    this.ensureAuthState();
    try { await this.client.start(); }
    catch (error) { throw new AppError(503, this.sanitizeError(error)); }
    if (this.closed || this.deactivating) {
      await this.client.close();
      throw new AppError(503, "The Codex runtime is stopping.");
    }
  }

  /** Admission is deliberately not acquired: tools call this inside an existing turn. */
  nativeWebSearchAvailable() { return this.nativeLoginAvailable(); }

  nativeLoginAvailable() {
    this.ensureAuthState();
    return this.authState.selected === "codex" && this.store.codex.configured("codex");
  }

  private checkConnection(connection: number) {
    if (connection !== this.connection)
      throw new AppError(503, "Codex App Server disconnected. Send a fresh message to continue.");
  }

  private async request<T = unknown>(method: string, params?: unknown, connection = this.connection): Promise<T> {
    this.checkConnection(connection);
    await this.initialize();
    this.checkConnection(connection);
    if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
    try {
      const result = await this.client.request<T>(method, params);
      this.checkConnection(connection);
      return result;
    }
    catch (error) {
      throw new AppError(error instanceof AppError ? error.status : 502, this.sanitizeError(error));
    }
  }

  private authVersion() {
    this.ensureAuthState();
    return createHmac("sha256", this.versionKey)
      .update(String(this.revision)).update("\0").update(this.authentication.version())
      .update("\0").update(this.authState.selected)
      .update(this.authState.native() ?? "")
      .digest("hex");
  }

  private ensureAuthState() {
    if (this.authStateReady) return;
    this.authState.initialize(!!this.authentication.status());
    this.authStateReady = true;
  }

  private async lockAdmission() {
    const previous = this.admission.catch(() => {});
    const held = Promise.withResolvers<void>();
    this.admission = previous.then(() => held.promise);
    await previous;
    return held.resolve;
  }

  private notifyAuthenticationChanged() {
    if (this.notificationPending) return;
    this.notificationPending = true;
    // Interactive API mutations still own authChanging when the credential event fires.
    // Recover desired Agents only after that mutation has released its guard.
    void this.authQueue.catch(() => {}).then(() => {
      this.notificationPending = false;
      if (!this.closed && !this.deactivating) this.onAuthenticationChanged?.();
    }).catch(() => { this.notificationPending = false; });
  }

  private async stopForAuthChange() {
    await this.closeAgents();
    await this.client.close();
    return this.authState.snapshot();
  }

  private async beforeCredentialCommit(reason: "login" | "refresh" | "logout") {
    // Saving a refreshed token is safe while old turns use their pinned process token.
    // Admission below drains those turns before installing the replacement in a process.
    if (reason === "refresh") return;
    const release = await this.lockAdmission();
    const changing = this.authChanging;
    this.authChanging = true;
    try {
      await this.idle;
      if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
      await this.stopForAuthChange();
      await this.client.setAccessToken(undefined);
      this.processToken = undefined;
      return () => { this.authChanging = changing; release(); };
    } catch (error) {
      this.authChanging = changing;
      release();
      throw error;
    }
  }

  private async acquireLease(): Promise<() => void> {
    for (;;) {
      if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
      // Never hold admission while waiting for the credential store: login commits take
      // that store first, then admission, and must be able to drain an older turn.
      this.ensureAuthState();
      const method = this.authState.selected;
      const token = method === "siwc" ? await this.authentication.accessToken() : undefined;
      const version = this.authentication.version();
      const unlock = await this.lockAdmission();
      try {
        if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
        if (version !== this.authentication.version()) continue;
        if (method !== this.authState.selected) continue;
        if (this.authChanging) throw new AppError(409, "Codex authentication is changing. Try again shortly.");
        if (this.nativeLogin) throw new AppError(409, "Complete or cancel native Codex sign in before starting an Agent turn.");
        if (token !== this.processToken) {
          if (this.nativeLogin) throw new AppError(409, "Complete or cancel native Codex sign in before refreshing this connection.");
          await this.idle;
          if (version !== this.authentication.version()) continue;
          if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
          await this.closeAgents();
          await this.client.setAccessToken(token);
          this.authState.snapshot();
          this.processToken = token;
        }
        await this.initialize();
        return this.retainProcess();
      } finally { unlock(); }
    }
  }

  private retainProcess() {
    if (!this.leases) this.idle = new Promise<void>((resolve) => { this.idleResolve = resolve; });
    this.leases++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!--this.leases) { this.idleResolve?.(); this.idleResolve = undefined; }
    };
  }

  account(): Promise<AccountStatus> { return this.readAccount(); }

  private async readAccount(leased = false): Promise<AccountStatus> {
    this.ensureAuthState();
    const method = this.authState.selected;
    const direct = this.authentication.status();
    let account: CodexAccount | null = method === "siwc" && direct
      ? { type: "chatgpt", ...(direct.email ? { email: direct.email } : {}) } : null;
    let authenticated = method === "siwc" && !!direct && !direct.reauthorizationRequired;
    if (method !== "siwc" && this.store.codex.configured(method) && !this.nativeLogin && !this.authChanging) {
      let release: (() => void) | undefined;
      try {
        if (!leased) release = await this.acquireLease();
        if (this.authState.selected !== method) { release?.(); return this.readAccount(leased); }
        const result = await this.request<GetAccountResponse>("account/read", { refreshToken: false });
        const value = result.account;
        if ((method === "apiKey" && value?.type === "apiKey") || (method === "codex" && value?.type === "chatgpt")) {
          account = value.type === "chatgpt" ? { type: value.type, email: value.email, planType: value.planType } : { type: value.type };
          authenticated = true;
          this.store.codex.setAccount(method, account);
        }
      } catch (error) { if (!(error instanceof AppError && error.status === 409)) throw error; }
      finally { release?.(); }
    }
    if (method !== "siwc" && (this.nativeLogin || this.authChanging) && this.store.codex.configured(method)) {
      account = this.store.codex.connection(method).account ?? {type: method === "codex" ? "chatgpt" : "apiKey"};
      authenticated = true;
    }
    const siwcLogin = this.authentication.loginStatus();
    const login = this.loginState ?? (siwcLogin ? { ...siwcLogin, method: "siwc" as const } : undefined);
    const siwcAccount = direct ? { type: "chatgpt", ...(direct.email ? {email: direct.email} : {}) } : undefined;
    return {
      version: this.authVersion(), authenticated, account, auth_method: method, selected_auth_method: method,
      connections: {
        siwc: { configured: !!direct, ...(siwcAccount ? { account: siwcAccount } : {}) },
        codex: this.store.codex.connection("codex"),
        apiKey: this.store.codex.connection("apiKey"),
      },
      registrations: this.authentication.registrations(),
      ...(method === "siwc" && direct?.reauthorizationRequired ? { message: "ChatGPT authorization must be renewed. Continue with ChatGPT to reconnect." } : {}),
      ...(login ? { login: { ...login } } : {}),
    };
  }

  private mutateAuth<T>(version: string, operation: () => Promise<T>): Promise<T> {
    const next = this.authQueue.catch(() => {}).then(async () => {
      if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
      if (version !== this.authVersion()) throw new AppError(409, "Codex authentication changed. Reload before saving.");
      if (this.preparing || this.leases) throw new AppError(409, "Wait for active Agent turns before changing Codex authentication.");
      this.authChanging = true;
      try {
        const result = await operation();
        this.revision++;
        this.catalog.clear();
        return result;
      } catch (error) {
        throw this.failure(error);
      } finally { this.authChanging = false; }
    });
    this.authQueue = next;
    return next;
  }

  private async switchAuthMethod(method: CodexAuthMethod, captureNative = false) {
    this.ensureAuthState();
    const previous = this.authState.selected;
    const previousToken = this.processToken;
    const token = method === "siwc" ? await this.authentication.accessToken() : undefined;
    if (method === "siwc" ? !token : !captureNative && !this.store.codex.configured(method)) throw new AppError(400, "Sign in to this connection before using it.");
    const unlock = await this.lockAdmission();
    const changing = this.authChanging;
    this.authChanging = true;
    try {
      await this.idle;
      if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
      const saved = await this.stopForAuthChange();
      if (captureNative && method !== saved)
        throw new AppError(502, "Codex did not save the new login. Sign in again.");
      if (method !== "siwc") this.authState.restore(method);
      else this.authState.clearNativeFile();
      await this.client.setAccessToken(token);
      this.processToken = token;
      await this.initialize();
      if (method !== "siwc") {
        const result = await this.client.request<GetAccountResponse>("account/read", { refreshToken: false });
        if (result.account?.type !== (method === "codex" ? "chatgpt" : "apiKey")) throw new AppError(400, "The saved Codex connection is no longer authenticated. Sign in again.");
        this.store.codex.select(method, result.account);
      } else this.store.codex.select(method);
      this.revision++;
      this.catalog.clear();
      this.notifyAuthenticationChanged();
    } catch (error) {
      await this.stopForAuthChange();
      if (previous !== "siwc" && this.store.codex.configured(previous)) this.authState.restore(previous);
      else if (previous === "siwc") this.authState.clearNativeFile();
      await this.client.setAccessToken(previousToken);
      this.processToken = previousToken;
      throw error;
    } finally { this.authChanging = changing; unlock(); }
  }

  selectAuthMethod(body: { method: CodexAuthMethod; version: string }) {
    return this.mutateAuth(body.version, async () => {
      if (!["siwc", "codex", "apiKey"].includes(body.method)) throw new AppError(400, "Choose a Codex connection.");
      if (this.pendingLogin()) throw new AppError(409, "Complete or cancel the current sign in first.");
      await this.switchAuthMethod(body.method);
      this.loginState = { status: "complete", method: body.method };
      return { ok: true };
    });
  }

  private pendingLogin() { return !!this.nativeLogin || this.authentication.loginStatus()?.status === "pending"; }

  private async prepareLoginProcess() {
    // Credential setup must also work when the selected SIWC grant cannot refresh.
    // Keep any already pinned provider token; no inference is admitted during setup.
    await this.client.setAccessToken(this.processToken);
    await this.initialize();
  }

  login(body: { type: "apiKey" | "chatgpt" | "codex" | "codexDeviceCode"; apiKey?: string; version: string; newAccount?: boolean; registrationId?: string }) {
    return this.mutateAuth(body.version, async () => {
      if (this.pendingLogin()) throw new AppError(409, "Complete or cancel the current sign in first.");
      if (body.type === "chatgpt") {
        this.loginState = undefined;
        return { ...await this.authentication.begin({ newAccount: body.newAccount, registrationId: body.registrationId }), method: "siwc" as const };
      }
      if (body.type === "codex" || body.type === "codexDeviceCode") {
        // Save the previous native connection before the native SDK writes a new grant.
        await this.stopForAuthChange();
        const login: NonNullable<CodexActor["nativeLogin"]> = { early: [], checkpoint: this.authState.checkpoint() };
        this.nativeLogin = login;
        this.loginState = { status: "pending", method: "codex" };
        try {
          // The login process must not rotate the previous native grant behind its checkpoint.
          this.authState.clearNativeFile();
          await this.prepareLoginProcess();
          const result = await this.request<LoginAccountResponse>("account/login/start", { type: body.type === "codex" ? "chatgpt" : "chatgptDeviceCode" });
          if (result.type !== "chatgpt" && result.type !== "chatgptDeviceCode") throw new AppError(502, "Codex returned an unexpected sign in response.");
          login.id = result.loginId;
          this.loginState = { status: "pending", method: "codex", loginId: result.loginId,
            ...(result.type === "chatgpt" ? {authUrl: result.authUrl} : {verificationUrl: result.verificationUrl, userCode: result.userCode}) };
          login.timer = setTimeout(() => { void this.completeNativeLogin(login.id!, false, "Native Codex sign in expired. Start again.", true); }, this.loginTimeoutMs);
          login.timer.unref();
          for (const event of login.early) if (event.loginId === login.id) void this.completeNativeLogin(event.loginId, event.success, event.error);
          login.early = [];
          return { ...result, method: "codex" as const };
        } catch (error) {
          const message = this.sanitizeError(error);
          this.nativeLogin = undefined;
          await this.client.close();
          this.authState.restoreCheckpoint(login.checkpoint);
          this.loginState = { status: "error", method: "codex", error: message };
          throw new AppError(error instanceof AppError ? error.status : 400, message);
        }
      }
      if (body.type !== "apiKey") throw new AppError(400, "Choose a Codex sign in method.");
      if (typeof body.apiKey !== "string" || !body.apiKey.trim() || body.apiKey.length > 16384) throw new AppError(400, "Enter a valid API key.");
      this.submittedSecrets.add(body.apiKey);
      await this.stopForAuthChange();
      const checkpoint = this.authState.checkpoint();
      try {
        this.authState.clearNativeFile();
        await this.prepareLoginProcess();
        const result = await this.request<LoginAccountResponse>("account/login/start", { type: "apiKey", apiKey: body.apiKey });
        if (result.type !== "apiKey") throw new AppError(502, "Codex returned an unexpected API key login response.");
        await this.switchAuthMethod("apiKey", true);
        this.loginState = { status: "complete", method: "apiKey" };
        return { ...result, method: "apiKey" as const };
      } catch (error) {
        const message = this.sanitizeError(error);
        await this.client.close();
        this.authState.restoreCheckpoint(checkpoint);
        throw new AppError(error instanceof AppError ? error.status : 400, message);
      }
    });
  }

  submitLogin(body: { loginId: string; callbackUrl: string; version: string }) {
    return this.mutateAuth(body.version, async () => {
      if (this.nativeLogin) throw new AppError(400, "Native Codex sign in completes in the browser or device sign in page.");
      await this.authentication.submit(body.loginId, body.callbackUrl);
      return { ok: true };
    });
  }

  logout(version: string) {
    return this.mutateAuth(version, async () => {
      if (this.pendingLogin()) throw new AppError(409, "Complete or cancel the current sign in first.");
      const method = this.authState.selected;
      let result = { revocationConfirmed: true };
      if (method === "siwc") { await this.authentication.cancel(); result = await this.authentication.logout(); }
      else {
        await this.closeAgents();
        await this.request("account/logout");
        await this.client.close();
        this.authState.clearNativeFile();
        this.store.codex.saveCredential(method, undefined);
        this.notifyAuthenticationChanged();
      }
      this.loginState = { status: "cancelled", method };
      return { ok: true, ...result,
        ...(!result.revocationConfirmed ? { warning: "Local sign out completed. Remote revocation could not be confirmed; manage access in ChatGPT settings." } : {}) };
    });
  }

  cancelLogin(version: string) {
    return this.mutateAuth(version, async () => {
      if (this.nativeLogin) {
        const login = this.nativeLogin;
        if (login.id) await this.request("account/login/cancel", {loginId: login.id});
        if (login.timer) clearTimeout(login.timer);
        this.nativeLogin = undefined;
        await this.client.close();
        this.authState.restoreCheckpoint(login.checkpoint);
        this.loginState = {status: "cancelled", method: "codex", loginId: login.id};
      } else { await this.authentication.cancel(); this.loginState = undefined; }
      return { ok: true };
    });
  }

  private completeNativeLogin(loginId: string, success: boolean, error?: string | null, cancel = false) {
    const next = this.authQueue.catch(() => {}).then(async () => {
      const login = this.nativeLogin;
      if (!login || login.id !== loginId) return;
      if (login.timer) clearTimeout(login.timer);
      if (cancel) await this.request("account/login/cancel", {loginId}).catch(() => {});
      try {
        if (!success) throw new AppError(400, error || "Native Codex sign in was unsuccessful. Try again.");
        await this.switchAuthMethod("codex", true);
        this.loginState = {status: "complete", method: "codex", loginId};
      } catch (cause) {
        const message = this.sanitizeError(cause);
        await this.client.close();
        this.authState.restoreCheckpoint(login.checkpoint);
        this.loginState = {status: "error", method: "codex", loginId, error: message};
      } finally { this.nativeLogin = undefined; }
      this.revision++;
    });
    this.authQueue = next;
    return next;
  }

  async models(): Promise<RuntimeModel[]> {
    const release = await this.acquireLease();
    try { return await this.readModels(); } finally { release(); }
  }

  private async readModels(): Promise<RuntimeModel[]> {
    // The caller already pins the process. Taking admission again can deadlock
    // with a credential commit that is draining this very lease.
    const account = await this.readAccount(true);
    const found = new Map<string, Model>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: ModelListResponse = await this.request<ModelListResponse>("model/list", { cursor, limit: 100, includeHidden: false });
      for (const model of page.data) if (!model.hidden) found.set(model.model, model);
      cursor = page.nextCursor;
      if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new AppError(502, "Codex returned an invalid model catalog cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    this.catalog.clear();
    for (const [id, model] of found) this.catalog.set(id, model);
    return [...found.values()].map((model) => ({
      id: model.model, name: model.displayName, input_modalities: model.inputModalities,
      thinking_levels: model.supportedReasoningEfforts.map((option) => option.reasoningEffort),
      available: account.authenticated,
    }));
  }

  async selection(defaults: RuntimeDefaults) {
    await this.models();
    const model = this.selectedModel(defaults);
    const levels = model.supportedReasoningEfforts.map((option) => option.reasoningEffort);
    return {
      thinking_level: levels.includes(defaults.thinking_level) ? defaults.thinking_level : levels.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : levels[0] ?? "",
      thinking_levels: levels,
    };
  }

  private selectedModel(defaults: RuntimeDefaults) {
    const model = this.catalog.get(defaults.model);
    if (!model) throw new AppError(400, "Choose an available Codex model in Settings.");
    return model;
  }

  async validate(defaults: RuntimeDefaults) {
    const release = await this.acquireLease();
    try { await this.validateCurrent(defaults); } finally { release(); }
  }

  private async validateCurrent(defaults: RuntimeDefaults) {
    const models = await this.readModels();
    if (!models.some((model) => model.available)) throw new AppError(400, "Configure Codex authentication in Settings first.");
    this.selectedModel(defaults);
  }

  private async closeAgents() {
    const agents = [...this.agents.values()];
    this.agents.clear();
    const tokens = this.tokens;
    this.tokens = new CodexTokens(this.request.bind(this));
    await Promise.all([tokens.retire(), ...agents.map((agent) => agent.close())]);
  }

  private async importHistory(agent: RuntimeAgent, dir: string, home: string) {
    const threadId = this.store.codex.sharedThread(agent);
    if (!threadId) return;
    // Paginated forks refer to earlier rollouts. Verify the whole conversation
    // through the login owner's index before copying its history, oldest first.
    const history = new Map<string, ThreadReadResponse["thread"]>();
    let id: string | null = threadId;
    while (id) {
      if (history.has(id) || (id !== threadId && this.store.codex.isConversation(id)))
        throw new AppError(409, "The saved Codex fork history conflicts with a conversation mapping.");
      const { thread }: ThreadReadResponse = await this.request("thread/read", { threadId: id, includeTurns: false });
      verifyThread(thread, id, dir);
      history.set(id, thread);
      id = thread.historyMode === "paginated" ? thread.forkedFromId : null;
    }
    for (const thread of [...history.values()].reverse())
      await copySharedThread(this.client.homeDir, home, thread);
  }

  private async worker(agent: RuntimeAgent, dir: string, check: () => void) {
    const { id } = agent;
    const home = agentHome(this.store.dir, id);
    const existing = this.agents.get(id);
    if (existing && !existing.retired) {
      await this.importHistory(agent, dir, existing.client.homeDir);
      check();
      return existing;
    }
    if (existing) await existing.close();
    check();
    const client = this.agentClient(id);
    if (client === this.client || client.homeDir !== home)
      throw new AppError(503, "The Agent requires its own private Codex home.");
    const worker = new CodexAgent(this.store, client, this.authState.selected, {
      privatePaths: this.privatePaths, applicationTools: this.applicationTools,
      turnTimeoutMs: this.turnTimeoutMs, interruptTimeoutMs: this.interruptTimeoutMs,
      sanitizeError: (error) => this.sanitizeError(error),
    });
    this.agents.set(id, worker);
    try {
      await this.importHistory(agent, dir, client.homeDir);
      check();
      await worker.start(this.tokens, this.processToken);
      check();
      return worker;
    } catch (error) {
      await worker.close();
      if (this.agents.get(id) === worker) this.agents.delete(id);
      throw error;
    }
  }

  /** Keep one execution slot across conversations, task wakes and memory maintenance. */
  private withAgent<T>(agent: RuntimeAgent, defaults: RuntimeDefaults,
    run: (worker: CodexAgent, dir: string, model: Model, check: () => void) => Promise<T>,
    maintenance?: AbortSignal): Promise<T> {
    const { id } = agent;
    const generation = this.generations.get(id) ?? 0;
    const stopping = this.stoppingAgents.get(id);
    const check = () => {
      maintenance?.throwIfAborted();
      if (!maintenance && agent.conversationId === memoryConversationId) throw new AppError(400, "Invalid conversation ID.");
      if (this.closed || this.deactivating) throw new AppError(503, "The Codex runtime is stopping.");
      if (generation !== (this.generations.get(id) ?? 0)) throw new AppError(409, "The Agent request was cancelled.");
    };
    const operation = (this.pending.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      this.preparing++;
      let release: (() => void) | undefined;
      let worker: CodexAgent | undefined;
      try {
        await stopping?.catch(() => {});
        check();
        if (this.agents.get(id)?.terminal) throw new AppError(409, "This Agent already has an active Codex turn.");
        const dir = conversationDirectory(this.store.dir, agent);
        release = await this.acquireLease();
        check();
        await this.validateCurrent(defaults);
        check();
        if (agent.taskSource === "web" && !this.nativeWebSearchAvailable())
          throw new AppError(400, "Web tasks require Codex Native Login with working live search.");
        const model = this.selectedModel(defaults);
        worker = await this.worker(agent, dir, check);
        check();
        return await run(worker, dir, model, check);
      } finally {
        this.preparing--;
        // Rejected callers can still own a native turn until cancellation is confirmed.
        if (worker?.terminal && release) void worker.terminal.then(release);
        else release?.();
      }
    }).catch((error) => { throw this.failure(error); });
    this.pending.set(id, operation);
    void operation.finally(() => { if (this.pending.get(id) === operation) this.pending.delete(id); }).catch(() => {});
    return operation;
  }

  initializeAgent(agent: RuntimeAgent, defaults: RuntimeDefaults) {
    return this.withAgent(agent, defaults, async (worker, dir) => {
      const resumed = await worker.initialize(agent, dir, defaults);
      this.scheduleMemory(agent.id, resumed ? "resume" : "restore");
    });
  }

  // An optional maintenance write must not discard a completed reply or task result.
  private scheduleMemory(id: string, source: "turn" | "resume" | "restore" = "turn") {
    try { this.store.codex.scheduleMemory(id, source); }
    catch { console.warn("Could not schedule Codex background memory processing."); }
  }

  /** Inspect only an existing worker. Turn admission would start processes and refresh credentials. */
  async memory(id: string) {
    const worker = this.agents.get(id);
    const current = () => !this.closed && !this.deactivating && !this.authChanging &&
      !this.stoppingAgents.has(id) && this.agents.get(id) === worker && !worker?.retired;
    const unavailable = () => new AppError(503, "Codex memory is unavailable for this Agent. Try again shortly.");
    if (!worker || !current()) throw unavailable();
    const result = await worker.memory(id).catch(() => { throw unavailable(); });
    if (!current() || (result.consolidated_sessions === null && result.summary === null)) throw unavailable();
    return result;
  }

  triggerMemory(id: string, defaults: RuntimeDefaults, signal: AbortSignal) {
    const agent = { id, conversationId: memoryConversationId };
    return this.withAgent(agent, defaults, async (worker, dir, model, check) => {
      const interrupt = () => { void worker.interruptCurrent().catch(() => {}); };
      signal.addEventListener("abort", interrupt, { once: true });
      try { await worker.run(agent, dir, defaults, model, "", [], check); }
      catch (error) {
        // Do not let an unconfirmed maintenance interrupt block the next
        // owner request or steer it into the still-running background turn.
        if (worker.terminal) await worker.close();
        throw error;
      } finally { signal.removeEventListener("abort", interrupt); }
    }, signal);
  }

  run(agent: RuntimeAgent, defaults: RuntimeDefaults, text: string, media: MediaInput[] = []): Promise<RuntimeReply> {
    return this.withAgent(agent, defaults, async (worker, dir, model, check) => {
      const reply = await worker.run(agent, dir, defaults, model, text, media, check);
      this.scheduleMemory(agent.id);
      return reply;
    });
  }

  async call(agent: RuntimeAgent, defaults: RuntimeDefaults, call: RuntimeCall) {
    const requireNative = () => {
      call.signal.throwIfAborted();
      if (!this.nativeLoginAvailable() || agent.taskSource || agent.tools || agent.conversationId)
        throw new AppError(400, "Voice calls require Codex Native Login in the main conversation.");
    };
    requireNative();
    return this.withAgent(agent, defaults, async (worker, dir, _model, check) => {
      requireNative();
      await worker.call(agent, dir, defaults, call, () => { check(); requireNative(); });
      if (this.store.codex.thread(agent)?.submitted) this.scheduleMemory(agent.id);
    });
  }

  stopAgent(id: string): Promise<void> {
    const existing = this.stoppingAgents.get(id);
    if (existing) return existing;
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    const stopping = this.stopAgentSessions(id, this.pending.get(id));
    this.stoppingAgents.set(id, stopping);
    void stopping.finally(() => { if (this.stoppingAgents.get(id) === stopping) this.stoppingAgents.delete(id); }).catch(() => {});
    return stopping;
  }

  private async stopAgentSessions(id: string, pending?: Promise<unknown>) {
    // Cancellation must never wait for admission, which may be draining this very turn.
    const worker = this.agents.get(id);
    await worker?.interruptCurrent();
    await pending?.catch(() => {});
    if (worker && this.agents.get(id) === worker) {
      if (worker.terminal) throw new AppError(409, "This Agent still has an active Codex turn.");
      await worker.close();
      this.agents.delete(id);
    }
  }

  async deactivate() {
    if (this.deactivation) return this.deactivation;
    this.deactivating = true;
    const operation = this.deactivateInternal();
    this.deactivation = operation;
    try { await operation; }
    finally { this.deactivating = false; this.deactivation = undefined; }
  }

  private async deactivateInternal() {
    await this.authQueue.catch(() => {});
    await this.authentication.cancel().catch(() => {});
    const nativeLogin = this.nativeLogin;
    if (nativeLogin?.timer) clearTimeout(nativeLogin.timer);
    if (nativeLogin) this.loginState = { status: "cancelled", method: "codex", loginId: nativeLogin.id };
    this.nativeLogin = undefined;
    for (const id of this.pending.keys()) this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    for (const worker of this.agents.values()) void worker.interruptCurrent().catch(() => {});
    // A worker may be waiting for a rotation already accepted by the issuer.
    // Give the login owner a chance to persist it before stopping that process.
    await this.closeAgents();
    await this.client.close();
    if (nativeLogin) this.authState.restoreCheckpoint(nativeLogin.checkpoint);
    if (this.authStateReady) this.authState.snapshot();
    await Promise.allSettled([...this.pending.values(), ...this.stoppingAgents.values()]);
    // A start already waiting for process retirement must also be settled before shutdown ends.
    await this.client.close();
  }

  async close() {
    this.closed = true;
    await this.deactivate();
    await this.applicationTools.close();
    await this.authentication.close();
  }

  sanitizeError(error: unknown): string {
    let message = this.authentication.sanitizeError(error);
    const secrets = new Set(this.submittedSecrets);
    if (this.processToken) secrets.add(this.processToken);
    const collect = (value: unknown) => {
      if (typeof value === "string" && value.length >= 6 && value !== "chatgpt" && value !== "apiKey") secrets.add(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === "object") Object.values(value).forEach(collect);
    };
    for (const method of ["active", "codex", "apiKey"] as const) {
      try {
        const bytes = method === "active" ? this.authState.native() : this.store.codex.credential(method);
        if (bytes) collect(JSON.parse(bytes.toString()));
      } catch { /* A damaged connection must not prevent redaction of the others. */ }
    }
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) message = message.split(secret).join("[redacted]");
    return message.replace(/data:(?:audio|image)\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, "[private media]")
      .replace(/\bBearer\s+[^\s"',]+/gi, "Bearer [redacted]")
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted]")
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]").replace(this.privatePaths, "[private path]");
  }
}
