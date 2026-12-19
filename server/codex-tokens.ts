import type { CodexConnection, RefreshTokens } from "./codex-client.js";
import type { GetAuthStatusParams } from "./generated/codex/GetAuthStatusParams.js";
import type { GetAuthStatusResponse } from "./generated/codex/GetAuthStatusResponse.js";
import type { ChatgptAuthTokensRefreshResponse } from "./generated/codex/v2/ChatgptAuthTokensRefreshResponse.js";
import type { GetAccountResponse } from "./generated/codex/v2/GetAccountResponse.js";
import type { LoginAccountResponse } from "./generated/codex/v2/LoginAccountResponse.js";
import { AppError } from "./validation.js";

type Access = { userId: string; tokens: ChatgptAuthTokensRefreshResponse };
const unavailable = () => new AppError(503, "Codex Native Login could not be renewed. Check the connection in Settings and send a new message.");

function matches(access: Access, account: GetAccountResponse) {
  return account.account?.type === "chatgpt" && account.userId === access.userId &&
    account.workspaceRouting?.chatgptAccountId === access.tokens.chatgptAccountId;
}

/** One selected login. Only the native login process ever rotates its renewable credential. */
export class CodexTokens {
  private current?: Access;
  private pending?: Promise<Access>;
  private retired = false;

  constructor(private readonly request: CodexConnection["request"]) {}

  private status(refreshToken: boolean) {
    const params: GetAuthStatusParams = { includeToken: true, refreshToken };
    return this.request<GetAuthStatusResponse>("getAuthStatus", params);
  }

  async apiKey() {
    const status = await this.status(false);
    if (this.retired || status.authMethod !== "apikey" || !status.authToken)
      throw new AppError(503, "Check the selected API key in Settings.");
    return status.authToken;
  }

  private async read(refresh: boolean): Promise<Access> {
    const status = await this.status(refresh);
    if (this.retired || status.authMethod !== "chatgpt" || !status.authToken) throw unavailable();
    const account = await this.request<GetAccountResponse>("account/read", { refreshToken: false });
    const chatgptAccountId = account.workspaceRouting?.chatgptAccountId;
    if (this.retired || account.account?.type !== "chatgpt" || !account.userId || !chatgptAccountId ||
        (this.current && !matches(this.current, account))) throw unavailable();
    return {
      userId: account.userId,
      tokens: { accessToken: status.authToken, chatgptAccountId, chatgptPlanType: account.account.planType },
    };
  }

  private async load(rejected?: Access): Promise<Access> {
    // A catalog read may already have renewed native auth. Check before rotating again.
    let access = await this.read(false);
    if (rejected && rejected.tokens.accessToken === access.tokens.accessToken) {
      access = await this.read(true);
      // getAuthStatus can return the previous access token after a transient failure.
      if (access.tokens.accessToken === rejected.tokens.accessToken) throw unavailable();
    }
    if (this.retired) throw unavailable();
    this.current = access;
    return access;
  }

  private async access(rejected?: Access): Promise<Access> {
    if (this.retired) throw unavailable();
    if (this.pending) {
      const access = await this.pending;
      // A 401 may have joined an ordinary read while another Agent was starting.
      if (!rejected || rejected.tokens.accessToken !== access.tokens.accessToken) return access;
    }
    if (this.retired) throw unavailable();
    if (rejected && this.current && this.current.tokens.accessToken !== rejected.tokens.accessToken)
      return this.current;
    this.pending ??= this.load(rejected).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  async connect(client: CodexConnection, failed: () => void) {
    let access: Access;
    const refresh: RefreshTokens = async (params) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        if (!access || client.refreshTokens !== refresh || params?.reason !== "unauthorized" ||
            params.previousAccountId !== access.tokens.chatgptAccountId) throw unavailable();
        // Codex waits about ten seconds. Let the owner finish a slow rotation even
        // if this worker has to stop its turn first. Never wait for turn admission here.
        const next = await Promise.race([
          this.access(access),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unavailable()), 8000); timer.unref(); }),
        ]);
        if (this.retired || client.refreshTokens !== refresh) throw unavailable();
        access = next;
        return next.tokens;
      } catch {
        if (client.refreshTokens === refresh) failed();
        throw unavailable();
      } finally { clearTimeout(timer); }
    };
    // Closing or losing this worker clears its handler. An in-flight owner read
    // must never start a replacement child or send credentials after that point.
    client.refreshTokens = refresh;
    access = await this.access();
    if (this.retired || client.refreshTokens !== refresh) throw unavailable();
    const result = await client.request<LoginAccountResponse>("account/login/start", { type: "chatgptAuthTokens", ...access.tokens });
    if (this.retired || result.type !== "chatgptAuthTokens" || client.refreshTokens !== refresh) throw unavailable();
    const account = await client.request<GetAccountResponse>("account/read", { refreshToken: false });
    if (this.retired || client.refreshTokens !== refresh || !matches(access, account)) throw unavailable();
  }

  async retire() {
    this.retired = true;
    await this.pending?.catch(() => {});
    this.current = undefined;
  }
}
