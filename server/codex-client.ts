import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppError } from "./validation.js";
import { agentFilesystem, agentPath, agentSandbox } from "./codex-sandbox.js";
import { memoryIdleHours } from "./codex-store.js";
import type { InitializeParams } from "./generated/codex/InitializeParams.js";
import type { InitializeResponse } from "./generated/codex/InitializeResponse.js";
import type { ChatgptAuthTokensRefreshParams } from "./generated/codex/v2/ChatgptAuthTokensRefreshParams.js";
import type { ChatgptAuthTokensRefreshResponse } from "./generated/codex/v2/ChatgptAuthTokensRefreshResponse.js";

export type RefreshTokens = (params: ChatgptAuthTokensRefreshParams) => Promise<ChatgptAuthTokensRefreshResponse>;

export interface CodexConnection extends EventEmitter {
  readonly homeDir: string;
  refreshTokens?: RefreshTokens;
  start(): Promise<void>;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  setAccessToken(accessToken?: string): Promise<void>;
  close(): Promise<void>;
}

type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  resumeProvider?: string;
};
type Options = {
  binary?: string;
  /** Only the login and discovery process omits the Agent ID. */
  agentId?: string;
  /** Override arguments for a test process; production uses the fixed safety configuration. */
  args?: string[];
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
};

/** Verify each component before creating or changing private Codex state. */
export function privateDirectory(parent: string, ...parts: string[]) {
  try {
    let path = resolve(parent);
    if (realpathSync(path) !== path) throw new Error();
    for (const part of parts) {
      path = join(path, part);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) mkdirSync(path, { mode: 0o700 });
      else if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error();
      else if ((info.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
    }
    return path;
  } catch {
    throw new AppError(400, "The private Codex directory is unsafe or unavailable. Check its permissions and remove links.");
  }
}

export function agentDirectory(dataDir: string, id: string) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new AppError(400, "Invalid Agent ID.");
  return privateDirectory(dataDir, "codex", "agents", id);
}

/** Recheck on every use, including when the process is already running. */
export function agentHome(dataDir: string, id: string) {
  const root = agentDirectory(dataDir, id);
  const home = privateDirectory(root, "home");
  verifyAgentHome(home, true);
  return home;
}

/** Panel reads must not create directories or change their permissions. */
export function verifyAgentHome(home: string, prepare = false) {
  const unsafe = () => new AppError(503, "The private Agent home is unsafe. Check its native files and remove links or credentials.");
  if (realpathSync(home) !== home || lstatSync(join(home, "auth.json"), { throwIfNoEntry: false })) throw unsafe();
  for (const name of ["sessions", "memories", "memories_v2"]) {
    const dir = join(home, name);
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) continue;
    if (prepare) privateDirectory(home, name);
    else if (!entry.isDirectory() || (process.getuid && entry.uid !== process.getuid())) throw unsafe();
    if (name === "sessions") continue;
    for (const file of ["memory_summary.md", "MEMORY.md"]) {
      const info = lstatSync(join(dir, file), { throwIfNoEntry: false });
      if (info && (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()))) throw unsafe();
    }
  }
}

// A thread override replaces the features table. Reuse the safety settings
// for scheduled checks. Only the application task clock can start a follow-up.
export const codexFeatures = {
  shell_tool: true, shell_snapshot: false, view_image: false, browser_use: false, browser_use_external: false,
  computer_use: false, apps: false, plugins: false, remote_plugin: false,
  hooks: false, code_mode: false, memories: true, goals: false, sleep_tool: false, skill_mcp_dependency_install: false,
  workspace_dependencies: false, skip_host_skill_discovery: true,
  // Responses Lite invokes native tools through the isolated Code Mode host.
  code_mode_host: true,
};

/** One isolated, restartable stdio connection to Codex. */
export class CodexClient extends EventEmitter implements CodexConnection {
  readonly homeDir: string;
  refreshTokens?: RefreshTokens;
  private readonly isolatedHome: string;
  private child?: ChildProcessWithoutNullStreams;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private retiring?: Promise<void>;
  private initialized = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private accessToken?: string;

  constructor(dataDir: string, private readonly options: Options = {}) {
    super();
    const root = options.agentId === undefined ? privateDirectory(dataDir, "codex") : agentDirectory(dataDir, options.agentId);
    this.homeDir = privateDirectory(root, "home");
    this.isolatedHome = privateDirectory(root, "host-home");
  }

  /** The runtime drains turn leases before changing the provider's process credentials. */
  async setAccessToken(accessToken?: string) {
    if (accessToken === this.accessToken) return;
    this.accessToken = accessToken;
    await this.close();
  }

  async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.retiring) await this.retiring;
    if (this.initialized && this.child) return;
    if (this.starting) return this.starting;
    const operation = this.launch();
    this.starting = operation;
    try {
      await operation;
    } finally {
      if (this.starting === operation) this.starting = undefined;
    }
  }

  private arguments() {
    const agent = this.options.agentId !== undefined;
    const features = agent ? codexFeatures : { ...codexFeatures, memories: false, shell_tool: false };
    return [
      "app-server", "--listen", "stdio://",
      "-c", 'default_permissions="family_agent"',
      "-c", agent ? agentFilesystem : 'permissions.family_agent.filesystem={":root"="deny"}',
      "-c", "permissions.family_agent.network.enabled=false",
      "-c", 'approval_policy="on-request"',
      "-c", 'web_search="live"',
      ...Object.entries(features).flatMap(([name, enabled]) => ["-c", `features.${name}=${enabled}`]),
      "-c", `memories.generate_memories=${agent}`,
      "-c", `memories.use_memories=${agent}`,
      "-c", `memories.dedicated_tools=${agent}`,
      ...(agent ? ["-c", `memories.min_rollout_idle_hours=${memoryIdleHours}`] : []),
      // Native image generation remains subject to the SDK's account/model gates.
      // The new ChatGPT plan flow does not authorize that native endpoint.
      "-c", `features.image_generation=${!this.accessToken}`,
      "-c", "project_doc_max_bytes=0",
      "-c", agent ? 'cli_auth_credentials_store="ephemeral"' : 'cli_auth_credentials_store="file"',
      "-c", 'shell_environment_policy.inherit="none"',
      "-c", "allow_login_shell=false",
      ...(agent ? ["-c", `shell_environment_policy.set={PATH="${agentPath}"}`] : []),
      // Saved threads retain their provider. Keep its public definition available
      // so native resume can report a provider mismatch and fork the saved history.
      // The credential environment variable is supplied only while SIWC is selected.
      "-c", 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
      "-c", 'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
      "-c", 'model_providers.openai_chatgpt_plan.env_key="FAMILY_CODEX_SIWC_TOKEN"',
      "-c", 'model_providers.openai_chatgpt_plan.wire_api="responses"',
      "-c", 'model_providers.openai_chatgpt_plan.requires_openai_auth=false',
      "-c", 'model_providers.openai_chatgpt_plan.supports_websockets=false',
      "-c", 'model_providers.openai_chatgpt_plan.supports_standalone_web_search=true',
      "-c", this.accessToken ? 'model_provider="openai_chatgpt_plan"' : 'model_provider="openai"',
    ];
  }

  private async launch() {
    // Do not inherit the desktop Codex account, plugins, MCP servers, or provider keys.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"])
      if (process.env[key] !== undefined) env[key] = process.env[key];
    env.HOME = this.isolatedHome;
    env.CODEX_HOME = this.homeDir;
    if (this.accessToken) env.FAMILY_CODEX_SIWC_TOKEN = this.accessToken;
    const binary = this.options.binary ?? process.env.CODEX_BIN ?? "codex";
    const args = this.options.args ?? this.arguments();
    const agent = this.options.agentId !== undefined;
    if (agent) {
      // A worker may restart after its original directory checks.
      privateDirectory(this.homeDir);
      privateDirectory(this.isolatedHome, "threads");
      env.PATH = agentPath;
      env.TMPDIR = "/tmp";
      delete env.TEMP;
      delete env.TMP;
    }
    const launch = agent ? agentSandbox(binary, this.homeDir, this.isolatedHome, args) : { binary, args };
    const child = spawn(launch.binary, launch.args, {
      cwd: this.isolatedHome,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.initialized = false;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      buffer += chunk;
      // Bound protocol buffering even for messages with inline media.
      if (Buffer.byteLength(buffer) > 32 * 1024 * 1024) {
        this.fail(child, new Error("Codex App Server exceeded the protocol message limit."));
        return;
      }
      let boundary: number;
      while ((boundary = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 1);
        if (!line) continue;
        try {
          const message: unknown = JSON.parse(line);
          if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error();
          this.receive(child, message as Record<string, any>);
        } catch {
          this.fail(child, new Error("Codex App Server returned an invalid protocol message."));
          return;
        }
      }
    });
    // Native diagnostics may contain provider details. Drain stderr separately, never forward it.
    child.stderr.resume();
    child.stdin.on("error", () => this.fail(child, new Error("Codex App Server connection was lost.")));
    child.once("error", (error: NodeJS.ErrnoException) => {
      this.fail(child, new Error(error.code === "ENOENT"
        ? "Codex is not installed. Install the Codex CLI or set CODEX_BIN."
        : "Codex App Server could not start."));
    });
    child.once("exit", () => this.fail(child, new Error(agent && !this.initialized
      ? "The Codex Agent sandbox could not start. Check the Codex distribution and Linux user namespace permissions."
      : "Codex App Server disconnected. Send a new message to reconnect. The interrupted turn will not be replayed.")));
    const params: InitializeParams = {
      clientInfo: { name: "family_agents", title: "Family Agents", version: "2.0.0" },
      // The pinned protocol gates environment selection, named permissions and turn context on this flag.
      capabilities: { experimentalApi: true, requestAttestation: false },
    };
    try {
      await this.sendRequest<InitializeResponse>("initialize", params);
      if (this.child !== child) throw new Error("Codex App Server disconnected during initialization.");
      this.write(child, { method: "initialized" });
      this.initialized = true;
    } catch (error) {
      this.fail(child, error instanceof Error ? error : new Error("Codex initialization failed."));
      throw error;
    }
  }

  async request<T = unknown>(method: string, params: unknown = null): Promise<T> {
    const inspect = method === "memory/status" || method === "thread/memory/read";
    if (!inspect) await this.start();
    else if (!this.initialized) throw new Error("Codex memory is unavailable.");
    return this.sendRequest<T>(method, params, inspect);
  }

  private sendRequest<T>(method: string, params: unknown, inspect = false): Promise<T> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("Codex App Server is disconnected."));
    const id = this.nextId++;
    const resumeProvider = method === "thread/resume" && params && typeof params === "object"
      && "modelProvider" in params && typeof params.modelProvider === "string"
      ? params.modelProvider : undefined;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A slow panel read must never terminate a conversation on the same connection.
        if (inspect) {
          this.pending.delete(id);
          reject(new Error("Codex memory read timed out."));
          return;
        }
        // A timed-out request may already have executed. Tear down the connection; never replay it.
        this.fail(child, new Error("Codex App Server request timed out. The operation was not retried."));
      }, this.options.requestTimeoutMs ?? (inspect ? 5000 : 30_000));
      timer.unref();
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer, resumeProvider });
      try {
        this.write(child, { id, method, params });
      } catch {
        this.fail(child, new Error("Codex App Server connection was lost."));
      }
    });
  }

  private write(child: ChildProcessWithoutNullStreams, message: unknown) {
    child.stdin.write(JSON.stringify(message) + "\n");
  }

  private receive(child: ChildProcessWithoutNullStreams, message: Record<string, any>) {
    if (typeof message.method === "string") {
      if (message.id !== undefined) this.serverRequest(child, message);
      else this.emit("notification", message.method, message.params);
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      // Do not expose arbitrary native/provider error bodies containing credentials or reasoning.
      const error = new Error("Codex App Server rejected the request. Check its authentication and selected model.");
      // Codex 0.170 reports the provider mismatch as a configuration error on resume.
      const nativeMessage = message.error.message;
      const mismatch = pending.resumeProvider && message.error.code === -32600 && typeof nativeMessage === "string"
        ? /^failed to load configuration: Cannot change this thread's model provider from `([^`]+)` to `([^`]+)` on resume\.$/.exec(nativeMessage)
        : null;
      const providerMismatch = message.error.data?.type === "modelProviderMismatch"
        || (mismatch && mismatch[1] !== mismatch[2] && mismatch[2] === pending.resumeProvider);
      Object.assign(error, {
        code: message.error.code,
        ...(providerMismatch ? { reason: "modelProviderMismatch" } : {}),
      });
      pending.reject(error);
    } else pending.resolve(message.result);
  }

  private serverRequest(child: ChildProcessWithoutNullStreams, message: Record<string, any>) {
    const { id, method, params } = message;
    if (method === "account/chatgptAuthTokens/refresh" && this.refreshTokens) {
      const refresh = this.refreshTokens;
      const reply = (value: object) => {
        if (this.child === child && this.refreshTokens === refresh) this.write(child, { id, ...value });
      };
      void refresh(params).then(
        (result) => reply({ result }),
        () => reply({ error: { code: -32603, message: "Native Codex authentication could not be renewed." } }),
      );
      return;
    }
    let result: unknown;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval")
      result = { decision: "decline" };
    else if (method === "item/permissions/requestApproval")
      result = { permissions: {}, scope: "turn" };
    else if (method === "execCommandApproval" || method === "applyPatchApproval")
      result = { decision: "denied" };
    else if (method === "item/tool/requestUserInput")
      result = { answers: {} };
    else {
      if (this.child === child) this.write(child, { id, error: { code: -32601, message: "This client does not support this server request." } });
      return;
    }
    if (this.child === child) this.write(child, { id, result });
    this.emit("approval-denied", params);
  }

  private fail(child: ChildProcessWithoutNullStreams, error: Error) {
    if (this.child !== child) return;
    this.child = undefined;
    this.initialized = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    const retiring = this.terminate(child, false);
    this.retiring = retiring;
    void retiring.finally(() => {
      if (this.retiring === retiring) this.retiring = undefined;
    });
    this.emit("disconnect", error);
  }

  async close(): Promise<void> {
    if (this.stopping) return this.stopping;
    const operation = this.stop();
    this.stopping = operation;
    try {
      await operation;
    } finally {
      if (this.stopping === operation) this.stopping = undefined;
    }
  }

  private async stop() {
    if (this.retiring) await this.retiring;
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.initialized = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Codex App Server was stopped."));
    }
    this.pending.clear();
    await this.terminate(child, true);
  }

  private terminate(child: ChildProcessWithoutNullStreams, graceful: boolean) {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let killTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 1000);
        killTimer.unref();
      }, this.options.shutdownTimeoutMs ?? 3000);
      timer.unref();
      child.once("close", () => { clearTimeout(timer); clearTimeout(killTimer); resolve(); });
      if (graceful) child.stdin.end();
      else child.kill("SIGTERM");
    });
  }
}
