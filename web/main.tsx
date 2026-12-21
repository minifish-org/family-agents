import React, { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
import familyIcon from "./icon.svg";
import { InstallApp } from "./install-app";
import { api, ApiError, errorText } from "./api";
import { GmailSettings } from "./gmail";
import { AgentMemory } from "./memory";

type Person = { id: string; matrix_id: string; display_name: string };
type Agent = {
  id: string;
  person_id: string;
  matrix_id: string;
  display_name: string;
  avatar: string | null;
  instructions: string;
  desired: number;
  status: "Running" | "Stopped" | "Error";
  error?: string | null;
  version: number;
};
type Settings = {
  version: number;
  homeserver: string;
  model: string;
  thinking_level: string;
};
type Model = {
  id: string;
  name: string;
  thinking_levels: string[];
  input_modalities: string[];
  available: boolean;
};
type Avatar = { data: string; mime_type: string };
type CodexAuthMethod = "siwc" | "codex" | "apiKey";
type CodexIdentity = { type: string; email?: string | null; planType?: string };
type CodexAccount = {
  version: string;
  authenticated: boolean;
  auth_method?: CodexAuthMethod | null;
  selected_auth_method?: CodexAuthMethod;
  connections?: Partial<Record<CodexAuthMethod, { configured: boolean; account?: CodexIdentity | null }>>;
  can_reauthorize?: boolean;
  registrations?: { id: string; clientId?: string; email?: string; active?: boolean; selected?: boolean }[];
  account: CodexIdentity | null;
  login?: {
    status: "pending" | "complete" | "error" | "cancelled";
    loginId?: string;
    method?: CodexAuthMethod;
    type?: "chatgpt" | "chatgptDeviceCode";
    prompt?: "callback_url";
    authUrl?: string;
    verificationUrl?: string;
    userCode?: string;
    redirectUri?: string;
    error?: string;
  };
};

const mxidPattern = "^@[^:\\s]+:[^\\s]+$";
const levelLabel = (level: string) =>
  level === "xhigh"
    ? "Extra High"
    : level.charAt(0).toUpperCase() + level.slice(1);

function Arrow() {
  return <span aria-hidden="true">›</span>;
}
function Alert({ children }: { children: React.ReactNode }) {
  return (
    <div className="alert" role="alert">
      {children}
    </div>
  );
}
function Status({ agent }: { agent: Agent }) {
  return (
    <span className={`status ${agent.status.toLowerCase()}`}>
      <span />
      {agent.status}
    </span>
  );
}
function AvatarIcon({ agent }: { agent?: Agent }) {
  return agent?.avatar ? (
    <img className="avatar" src={agent.avatar} alt="" />
  ) : (
    <span className="avatar avatar-fallback" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none">
        <path
          d="M12 3v3m-6 7h.01M18 13h.01M8 17h8M5 8h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = dialog.current!;
    element.showModal();
    return () => {
      element.close();
      previous?.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="dialog-body">
        <div className="section-heading">
          <h2 id={titleId}>{title}</h2>
          <button className="icon-button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

function AddPerson({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (person: Person) => void;
}) {
  const [matrixId, setMatrixId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      onAdded(
        await api<Person>("/people", "POST", { matrix_id: matrixId.trim() }),
      );
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Add Person"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form onSubmit={submit}>
        <label>
          Matrix ID
          <input
            autoFocus
            required
            pattern={mxidPattern}
            title="Enter a full Matrix ID, such as @jack:example.org."
            placeholder="@username:example.org"
            value={matrixId}
            onChange={(event) => setMatrixId(event.target.value)}
          />
        </label>
        <p className="hint">Their display name will be fetched from Matrix.</p>
        {error && <Alert>{error}</Alert>}
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button disabled={busy}>{busy ? "Adding…" : "Add Person"}</button>
        </div>
      </form>
    </Modal>
  );
}

function AgentEditor({
  agent: initialAgent,
  personId,
  onClose,
  onChanged,
}: {
  agent: Agent | null;
  personId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [agent, setAgent] = useState(initialAgent);
  const current = agent && initialAgent && (agent.version > initialAgent.version ? agent : initialAgent);
  const [matrixId, setMatrixId] = useState(initialAgent?.matrix_id ?? "");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState(
    initialAgent?.display_name ?? "",
  );
  const [draft, setDraft] = useState<{ base: string; value: string }>();
  const saved = agent?.instructions ?? "";
  const instructions = draft?.value ?? saved;
  const review = draft && draft.base !== saved && draft.value !== saved;
  const [avatar, setAvatar] = useState<Avatar | null>();
  const [preview, setPreview] = useState(initialAgent?.avatar ?? "");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  function loadVersion(current: Agent) {
    setAgent(current);
    setDraft((edit) => edit?.value === current.instructions ? undefined : edit);
    setConflict(false);
  }
  // Another panel can save instructions while this draft is open.
  useEffect(() => {
    if (!busy && agent && initialAgent && initialAgent.version > agent.version &&
        initialAgent.instructions !== agent.instructions && initialAgent.matrix_id === agent.matrix_id &&
        initialAgent.display_name === agent.display_name && initialAgent.avatar === agent.avatar) {
      loadVersion(initialAgent);
      if (conflict) setError("");
    }
  }, [agent, initialAgent, busy, conflict]);
  function failed(error: unknown) {
    setError(errorText(error));
    setConflict(error instanceof ApiError && error.status === 409);
  }
  async function upload(file?: File) {
    if (!file) return;
    if (
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
        file.type,
      )
    ) {
      setError("Choose a PNG, JPEG, WebP, or GIF image.");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError("Choose an image smaller than 5 MB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result);
      setAvatar({
        data: data.slice(data.indexOf(",") + 1),
        mime_type: file.type,
      });
      setPreview(data);
      setError("");
    };
    reader.onerror = () =>
      setError("The image could not be read. Please try another file.");
    reader.readAsDataURL(file);
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (review) return;
    setBusy("save");
    setError("");
    setConflict(false);
    try {
      const body = {
        person_id: personId,
        matrix_id: matrixId.trim(),
        password,
        display_name: displayName.trim(),
        instructions,
        ...(avatar !== undefined ? { avatar } : {}),
        ...(agent ? { version: agent.version } : {}),
      };
      await api<Agent>(
        agent ? `/agents/${agent.id}` : "/agents",
        agent ? "PUT" : "POST",
        body,
      );
      onChanged();
      onClose();
    } catch (error) {
      failed(error);
    } finally {
      setBusy("");
    }
  }
  async function lifecycle(action: string) {
    if (!agent) return;
    setBusy(action);
    setError("");
    setConflict(false);
    try {
      const updated = await api<Agent>(
        `/agents/${agent.id}/${action}`,
        "POST",
        { version: agent.version },
      );
      setAgent(updated);
      onChanged();
    } catch (error) {
      failed(error);
    } finally {
      setBusy("");
    }
  }
  async function reloadVersion() {
    if (!agent) return;
    setBusy("reload");
    try {
      const current = await api<Agent>(`/agents/${agent.id}`);
      if (current.matrix_id !== agent.matrix_id) {
        setError("The Matrix account changed. Close this window and reopen the Agent.");
        setConflict(false);
        return;
      }
      if (displayName === agent.display_name) setDisplayName(current.display_name);
      if (avatar === undefined) setPreview(current.avatar ?? "");
      loadVersion(current);
      setError("Latest version loaded. Review your edits before saving.");
    } catch (error) {
      failed(error);
    } finally {
      setBusy("");
    }
  }
  async function remove() {
    if (!agent) return;
    setBusy("delete");
    setError("");
    try {
      await api(`/agents/${agent.id}`, "DELETE", { version: agent.version });
      onChanged();
      onClose();
    } catch (error) {
      failed(error);
      setConfirmDelete(false);
    } finally {
      setBusy("");
    }
  }
  return (
    <Modal
      title={agent ? "Agent Details" : "Add Agent"}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {agent && (
        <div className="agent-runtime">
          <Status agent={agent} />
          <div className="lifecycle">
            <button
              className="small secondary"
              type="button"
              disabled={!!busy || agent.status === "Running"}
              onClick={() => void lifecycle("start")}
            >
              {busy === "start" ? "Starting…" : "Start"}
            </button>
            <button
              className="small secondary"
              type="button"
              disabled={!!busy || agent.status === "Stopped"}
              onClick={() => void lifecycle("stop")}
            >
              {busy === "stop" ? "Stopping…" : "Stop"}
            </button>
            <button
              className="small secondary"
              type="button"
              disabled={!!busy}
              onClick={() => void lifecycle("restart")}
            >
              {busy === "restart" ? "Restarting…" : "Restart"}
            </button>
          </div>
        </div>
      )}
      {agent?.error && <Alert>{agent.error}</Alert>}
      {current && current.matrix_id === agent?.matrix_id && (
        <AgentMemory key={current.version} agentId={current.id} stopped={!current.desired} />
      )}
      <form onSubmit={submit}>
        <label>
          Matrix ID
          <input
            required
            autoFocus={!agent}
            pattern={mxidPattern}
            title="Enter a full Matrix ID, such as @assistant:example.org."
            value={matrixId}
            onChange={(event) => setMatrixId(event.target.value)}
            placeholder="@assistant:example.org"
            autoComplete="off"
          />
        </label>
        <label>
          Password
          <input
            type="password"
            required={!agent}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            placeholder={
              agent ? "Leave blank to keep password" : "Matrix account password"
            }
          />
        </label>
        <label>
          Display Name
          <input
            required
            maxLength={256}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder="My Assistant"
          />
        </label>
        <label>
          Avatar <span className="optional">optional</span>
          <span className="image-upload">
            {preview ? (
              <img className="avatar" src={preview} alt="Avatar preview" />
            ) : (
              <AvatarIcon />
            )}
            <span className="upload-control">
              Upload Image
              <input
                type="file"
                aria-label="Avatar"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={(event) => void upload(event.target.files?.[0])}
              />
            </span>
            {preview && (
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  setAvatar(null);
                  setPreview("");
                }}
              >
                Remove Image
              </button>
            )}
          </span>
        </label>
        <label>
          Instructions <span className="optional">optional</span>
          <textarea
            rows={5}
            maxLength={65536}
            value={instructions}
            onChange={({ target: { value } }) => setDraft(value === saved ? undefined : { base: draft?.base ?? saved, value })}
            placeholder="You are a helpful assistant…"
          />
        </label>
        <p className="hint">Only this panel can change Instructions. Changes apply from the next message or task check. Keep private details out of this shared panel.</p>
        {review && (
          <Alert>
            Instructions changed while you were editing. Your draft is above.
            <label>
              Latest saved instructions
              <textarea rows={3} readOnly value={saved} placeholder="No instructions" />
            </label>
            <div className="actions">
              <button type="button" className="secondary small" onClick={() => setDraft(undefined)}>Use latest</button>
              <button type="button" className="secondary small" onClick={() => setDraft({ base: saved, value: instructions })}>Keep my draft</button>
            </div>
          </Alert>
        )}
        {error && (
          <Alert>
            {error}
            {conflict && (
              <button
                className="text-button"
                type="button"
                disabled={!!busy}
                onClick={() => void reloadVersion()}
              >
                Load Latest Version
              </button>
            )}
          </Alert>
        )}
        <div className="actions">
          <button
            className="secondary"
            type="button"
            disabled={!!busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button disabled={!!busy || !!review}>
            {busy === "save"
              ? "Saving…"
              : agent
                ? "Save Changes"
                : "Create Agent"}
          </button>
        </div>
      </form>
      {agent && (
        <div className="delete-area">
          {confirmDelete ? (
            <div className="delete-confirm">
              <p>
                Delete <strong>{agent.display_name}</strong>? This stops the
                Agent and removes its local configuration.
              </p>
              <div className="actions">
                <button
                  className="secondary small"
                  disabled={!!busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
                <button
                  className="danger small"
                  disabled={!!busy}
                  onClick={() => void remove()}
                >
                  {busy === "delete" ? "Deleting…" : "Delete Agent"}
                </button>
              </div>
            </div>
          ) : (
            <button
              className="text-button danger-text"
              disabled={!!busy}
              onClick={() => setConfirmDelete(true)}
            >
              Delete Agent
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}

function CodexAuthentication({ onChanged, disabled }: {
  onChanged: () => void;
  disabled: boolean;
}) {
  const [account, setAccount] = useState<CodexAccount | null>(null);
  const [method, setMethod] = useState<CodexAuthMethod | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [registrationId, setRegistrationId] = useState("");
  const [planNotice, setPlanNotice] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<{
    loginId: string;
    method: CodexAuthMethod;
    url?: string;
    verificationUrl?: string;
    userCode?: string;
    redirectUri?: string;
  } | null>(null);
  const alive = useRef(true);
  const request = useRef(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  function signInError(error: unknown) {
    const message = typeof error === "string" ? error : errorText(error);
    return /[?&](?:code|state|client_id)=/.test(message)
      ? "Sign in could not be completed. Start sign in again."
      : message;
  }
  async function refresh() {
    const current = ++request.current;
    try {
      const next = await api<CodexAccount>("/codex/account");
      if (!alive.current || current !== request.current) return;
      setAccount(next);
      setMethod((selected) => selected || (next.login?.status === "pending" ? next.login.method : undefined) || next.selected_auth_method || next.auth_method || "siwc");
      if (next.authenticated && next.auth_method === "siwc" && !localStorage.getItem("family-agents.chatgpt-plan-notice"))
        setPlanNotice(true);
      setRegistrationId((selected) => selected && (selected === "new" || next.registrations?.some((item) => item.id === selected))
        ? selected : next.registrations?.find((item) => item.selected || item.active)?.id || next.registrations?.[0]?.id || "");
      if (next.login?.status === "error") setError(signInError(next.login.error || "Sign in failed. Try again."));
      if (next.login?.status === "complete" && account?.login?.status === "pending") setError("");
      if (next.login?.status === "pending" && next.login.loginId) {
        const login = next.login;
        setPending((previous) => ({
          loginId: login.loginId!,
          method: login.method || (login.prompt === "callback_url" ? "siwc" : "codex"),
          url: login.authUrl || (previous?.loginId === login.loginId ? previous?.url : undefined),
          verificationUrl: login.verificationUrl || (previous?.loginId === login.loginId ? previous?.verificationUrl : undefined),
          userCode: login.userCode || (previous?.loginId === login.loginId ? previous?.userCode : undefined),
          redirectUri: login.redirectUri || (previous?.loginId === login.loginId ? previous?.redirectUri : undefined),
        }));
      } else setPending(null);
      if (next.authenticated && next.login?.status !== "pending") changed.current();
    } catch (error) {
      if (alive.current && current === request.current) setError(signInError(error));
    }
  }
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => { alive.current = false; request.current++; };
  }, []);
  useEffect(() => { setCallbackUrl(""); }, [pending?.loginId]);
  useEffect(() => {
    if ((!pending && account?.login?.status !== "pending") || busy) return;
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => window.clearInterval(timer);
  }, [pending, account?.login?.status, busy]);

  async function authenticate(type: "apiKey" | "chatgpt" | "codex" | "codexDeviceCode") {
    if (!account || busy) return;
    if (type === "apiKey" && !apiKey.trim()) {
      setError("Enter an API key.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    setCallbackUrl("");
    try {
      const result = await api<{
        type: string;
        loginId?: string;
        method?: CodexAuthMethod;
        authUrl?: string;
        verificationUrl?: string;
        userCode?: string;
        redirectUri?: string;
      }>("/codex/login", "POST", {
        type,
        version: account.version,
        ...(type === "apiKey" ? { apiKey } : type === "chatgpt" ? {
          newAccount: registrationId === "new",
          ...(registrationId && registrationId !== "new" ? { registrationId } : {}),
        } : {}),
      });
      if (!alive.current) return;
      setApiKey("");
      if (result.loginId)
        setPending({ loginId: result.loginId, method: result.method || (type === "chatgpt" ? "siwc" : "codex"), url: result.authUrl, verificationUrl: result.verificationUrl, userCode: result.userCode, redirectUri: result.redirectUri });
      await refresh();
    } catch (error) {
      if (alive.current) {
        setError(signInError(error));
        if (error instanceof ApiError && error.status === 409) void refresh();
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function useConnection() {
    if (!account || !method || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api("/codex/auth-method", "POST", { method, version: account.version });
      if (!alive.current) return;
      await refresh();
      setNotice("Active connection updated.");
      changed.current();
    } catch (error) {
      if (alive.current) {
        setError(signInError(error));
        if (error instanceof ApiError && error.status === 409) void refresh();
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function completeSignIn() {
    if (!account || !pending || pending.method !== "siwc" || busy || !callbackUrl.trim()) return;
    const address = callbackUrl.trim();
    setCallbackUrl("");
    setBusy(true);
    setError("");
    try {
      await api("/codex/login/callback", "POST", {
        loginId: pending.loginId,
        callbackUrl: address,
        version: account.version,
      });
      if (!alive.current) return;
      await refresh();
      changed.current();
    } catch (error) {
      if (alive.current) {
        setError(error instanceof ApiError && error.status === 409
          ? "Sign in changed in another browser. Refresh the status before continuing."
          : "Sign in could not be completed. Check the complete address from your browser, or cancel and start again.");
        void refresh();
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function endAuthentication(cancel: boolean) {
    if (!account || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    setCallbackUrl("");
    try {
      const result = await api<{ warning?: string; revocationConfirmed?: boolean }>(cancel ? "/codex/login/cancel" : "/codex/account", cancel ? "POST" : "DELETE", {
        version: account.version,
        ...(pending ? { loginId: pending.loginId } : {}),
      });
      if (!alive.current) return;
      setPending(null);
      setRegistrationId("");
      setPlanNotice(false);
      if (!cancel && result.revocationConfirmed === false)
        setNotice(result.warning || "Signed out locally. Review this app’s access in ChatGPT settings because revocation could not be confirmed.");
      await refresh();
      changed.current();
    } catch (error) {
      if (alive.current) {
        setError(signInError(error));
        if (error instanceof ApiError && error.status === 409) void refresh();
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  function safeLoginUrl(address?: string) {
    try {
      const url = new URL(address || "");
      if (url.protocol === "https:" && url.hostname === "auth.openai.com" && !url.username && !url.password) return url.href;
    } catch {}
    return undefined;
  }
  const loginUrl = safeLoginUrl(pending?.url);
  const verificationUrl = safeLoginUrl(pending?.verificationUrl);
  const waiting = !!pending || account?.login?.status === "pending";
  const locked = busy || disabled || !account;
  const activeMethod = account?.auth_method;
  const selectedMethod = method || "siwc";
  const methodLabels: Record<CodexAuthMethod, string> = {
    siwc: "Sign in with ChatGPT (New)",
    codex: "Codex Native Login",
    apiKey: "API Key",
  };
  const selectedConnection = account?.connections?.[selectedMethod];
  const selectedIsActive = account?.authenticated && activeMethod === selectedMethod;
  return (
    <section className="panel">
      <h2>Codex Authentication</h2>
      <p role="status">
        {account ? account.authenticated
          ? `Active connection: ${activeMethod ? methodLabels[activeMethod] : "ChatGPT"}${account.account?.email ? ` — ${account.account.email}` : ""}${account.account?.planType ? ` (${account.account.planType})` : ""}.`
          : "Not signed in." : error ? "Codex is unavailable." : "Checking Codex authentication…"}
      </p>
      {account?.authenticated && account.auth_method === "siwc" && <p className="hint">Using your ChatGPT plan. <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage</a>.</p>}
      <div className="connection-actions">
        <button type="button" className="secondary small" disabled={busy || disabled} onClick={() => { setError(""); void refresh(); }}>Refresh Status</button>
        {account?.authenticated && <button type="button" className="text-button" disabled={locked || waiting} onClick={() => void endAuthentication(false)}>Sign Out</button>}
      </div>
      <label htmlFor="codex-auth-method">Connection Method</label>
      <select id="codex-auth-method" value={selectedMethod} disabled={locked || waiting} onChange={(event) => {
        setMethod(event.target.value as CodexAuthMethod);
        setApiKey("");
        setCallbackUrl("");
        setError("");
        setNotice("");
      }}>
        {Object.entries(methodLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {waiting ? (
        <div className="oauth-flow">
          <p role="status">Complete {methodLabels[pending?.method || selectedMethod]} in the browser. This page updates automatically.</p>
          {pending?.userCode ? <>
            <p>Enter this code: <strong>{pending.userCode}</strong></p>
            {verificationUrl && <a className="button" href={verificationUrl} target="_blank" rel="noreferrer">Open Device Sign In</a>}
          </> : loginUrl && <a className="button" href={loginUrl} target="_blank" rel="noreferrer">Open ChatGPT Sign In</a>}
          {pending?.method === "siwc" && <>
            <p className="hint">If the final browser page cannot open, copy its full address and paste it below. This also works when your browser is on another computer.</p>
            <label>
              Final Browser URL
              <input type="text" autoComplete="off" autoCapitalize="off" spellCheck={false}
                value={callbackUrl} disabled={locked}
                placeholder={pending.redirectUri || "Paste the complete final browser address"}
                onChange={(event) => setCallbackUrl(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void completeSignIn(); } }} />
            </label>
          </>}
          {pending?.method === "codex" && !pending.userCode && <p className="hint">Finish in a browser on the service computer. For a browser on another computer, cancel and use Sign In with Device Code.</p>}
          <div className="connection-actions">
            {pending?.method === "siwc" && <button type="button" className="secondary small" disabled={locked || !callbackUrl.trim()} onClick={() => void completeSignIn()}>Complete Sign In</button>}
            <button type="button" className="text-button" disabled={locked} onClick={() => void endAuthentication(true)}>Cancel Sign In</button>
          </div>
        </div>
      ) : (
        <>
          {selectedConnection?.configured && <>
            <p className="hint">{selectedIsActive ? "This connection is active." : `Saved connection${selectedConnection.account?.email ? `: ${selectedConnection.account.email}` : ""}. Choose Use Connection to activate it.`}</p>
            {!selectedIsActive && <div className="connection-actions">
              <button type="button" className="secondary small" disabled={locked} onClick={() => void useConnection()}>Use Connection</button>
            </div>}
          </>}
          {selectedMethod === "siwc" && <>
            {!!account?.registrations?.length && <>
              <label htmlFor="codex-chatgpt-account">ChatGPT Account</label>
              <select id="codex-chatgpt-account" value={registrationId} disabled={locked} onChange={(event) => setRegistrationId(event.target.value)}>
                {account.registrations.map((item) => <option key={item.id} value={item.id}>
                  {item.email || "Saved ChatGPT account"}{account.registrations!.filter((other) => other.email === item.email).length > 1 ? ` (${(item.clientId || item.id).slice(-8)})` : ""}{account.authenticated && account.auth_method === "siwc" && (item.selected || item.active) ? " (connected)" : ""}
                </option>)}
                <option value="new">Another ChatGPT account or workspace</option>
              </select>
            </>}
            <div className="connection-actions">
              <button type="button" className="secondary small" data-oai-siwc-button="" disabled={locked} onClick={() => void authenticate("chatgpt")}>Continue with ChatGPT</button>
            </div>
            <p className="hint">Use your ChatGPT plan for conversations, calculations and time zone conversions. This connection does not grant access to your ChatGPT conversations. Native web search is currently unavailable with this connection, and image generation is not supported. Use Codex Native Login for those features when your account permits them.</p>
          </>}
          {selectedMethod === "codex" && <>
            <div className="connection-actions">
              <button type="button" className="secondary small" disabled={locked} onClick={() => void authenticate("codexDeviceCode")}>Sign In with Device Code</button>
              <button type="button" className="text-button" disabled={locked} onClick={() => void authenticate("codex")}>Sign In in Browser</button>
            </div>
            <p className="hint">Use device code when your browser is on another computer. This connection supports live search, public webpages, weather, market data, and image generation when your model and account permit them. Calculations and time tools are also available.</p>
          </>}
          {selectedMethod === "apiKey" && <>
            <label className="codex-key">
              API Key
              <input type="password" autoComplete="off" value={apiKey} disabled={locked}
                onChange={(event) => setApiKey(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void authenticate("apiKey"); } }}
                placeholder="Enter an OpenAI API key" />
            </label>
            <div className="connection-actions">
              <button type="button" className="secondary small" disabled={locked || !apiKey.trim()} onClick={() => void authenticate("apiKey")}>Save API Key</button>
            </div>
          </>}
        </>
      )}
      {planNotice && account?.authenticated && account.auth_method === "siwc" && <div className="oauth-flow">
        <p>You’re using your ChatGPT plan.</p>
        <p className="hint">You can review and manage this app’s usage in <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">ChatGPT usage settings</a>.</p>
        <button type="button" className="secondary small" onClick={() => {
          localStorage.setItem("family-agents.chatgpt-plan-notice", "dismissed");
          setPlanNotice(false);
        }}>Got it</button>
      </div>}
      {notice && <p className="hint" role="status">{notice}</p>}
      {error && <Alert>{error}</Alert>}
    </section>
  );
}

function SettingsPage({ onBack }: { onBack: () => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [models, setModels] = useState<Model[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const selection = useRef(0);
  const modelRequest = useRef(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);
  async function loadModels() {
    const request = ++modelRequest.current;
    setLoadingModels(true);
    try {
      const catalog = await api<Model[]>("/models");
      if (request === modelRequest.current)
        setModels(catalog.filter((model) => model.available));
    } catch (error) {
      if (request === modelRequest.current) {
        setModels([]);
        setError(errorText(error));
      }
    } finally {
      if (request === modelRequest.current) setLoadingModels(false);
    }
  }
  async function loadSettings() {
    try {
      const next = await api<Settings>("/settings");
      selection.current++;
      setSettings(next);
      setConflict(false);
      setError("");
      await loadModels();
    } catch (error) {
      setError(errorText(error));
    }
  }
  useEffect(() => {
    void loadSettings();
    return () => { modelRequest.current++; selection.current++; };
  }, []);
  async function chooseModel(model: string) {
    if (!settings) return;
    const next = { ...settings, model };
    const request = ++selection.current;
    setSettings(next);
    setSelecting(true);
    setError("");
    setNotice("");
    try {
      const result = await api<{
        thinking_level: string;
        thinking_levels: string[];
      }>("/model-selection", "POST", next);
      if (selection.current === request)
        setSettings((current) =>
          current
            ? { ...current, thinking_level: result.thinking_level }
            : current,
        );
    } catch (error) {
      if (selection.current === request) setError(errorText(error));
    } finally {
      if (selection.current === request) setSelecting(false);
    }
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!settings) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await api<Settings>("/settings", "PUT", settings);
      setSettings(saved);
      setNotice(
        "Settings saved. Agents use these defaults from their next turn.",
      );
      setConflict(false);
    } catch (error) {
      setError(errorText(error));
      setConflict(error instanceof ApiError && error.status === 409);
    } finally {
      setBusy(false);
    }
  }
  const selected = models.find((model) => model.id === settings?.model);
  const levels = selected?.thinking_levels ?? [];
  return (
    <>
      <button className="back-button" onClick={onBack}>
        ‹ Family Agents
      </button>
      <div className="page-heading">
        <h1>Settings</h1>
        <p>Shared defaults for all family Agents.</p>
      </div>
      {!settings ? (
        <p role="status">{error || "Loading settings…"}</p>
      ) : (
        <form onSubmit={save} className="settings-form">
          <section className="panel">
            <h2>Matrix Server</h2>
            <label className="sr-only" htmlFor="homeserver">
              Matrix Server
            </label>
            <input
              id="homeserver"
              type="url"
              required
              placeholder="https://matrix.example.org"
              value={settings.homeserver}
              onChange={(event) =>
                setSettings({ ...settings, homeserver: event.target.value })
              }
            />
          </section>
          <CodexAuthentication onChanged={() => void loadModels()} disabled={busy} />
          <section className="panel">
            <h2>Default Model</h2>
            <label className="sr-only" htmlFor="default-model">
              Default Model
            </label>
            <select
              id="default-model"
              required
              value={selected?.id ?? ""}
              disabled={busy || loadingModels || !models.length}
              onChange={(event) => void chooseModel(event.target.value)}
            >
              <option value="" disabled>
                {loadingModels
                  ? "Loading models…"
                  : models.length
                    ? "Select a model"
                    : "Sign in to Codex first"}
              </option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name || model.id}{model.input_modalities.includes("audio") ? " · Voice" : ""}
                </option>
              ))}
            </select>
            {!loadingModels && !models.length && (
              <p className="hint" role="status">
                No models are available yet. Check Codex authentication above and refresh the status.
              </p>
            )}
            {!loadingModels && settings.model && !selected && (
              <p className="hint" role="status">
                Saved model {settings.model} is unavailable. Check Codex authentication or choose another available model.
              </p>
            )}
            <label className="thinking-level">
              Thinking Level
              <select
                disabled={!selected || selecting || busy}
                value={
                  levels.includes(settings.thinking_level)
                    ? settings.thinking_level
                    : ""
                }
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    thinking_level: event.target.value,
                  })
                }
              >
                {!levels.length && (
                  <option value="">Select a model first</option>
                )}
                {levels.map((level) => (
                  <option key={level} value={level}>
                    {levelLabel(level)}
                  </option>
                ))}
              </select>
            </label>
          </section>
          {error && (
            <Alert>
              {error}
              {conflict && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    if (
                      window.confirm(
                        "Reload saved settings? This replaces your unsaved settings.",
                      )
                    )
                      void loadSettings();
                  }}
                >
                  Reload Settings
                </button>
              )}
            </Alert>
          )}
          {notice && (
            <p className="notice" role="status">
              {notice}
            </p>
          )}
          <div className="actions">
            <button disabled={busy || selecting || loadingModels || !selected}>
              {busy ? "Saving…" : "Save Settings"}
            </button>
          </div>
          <section className="panel">
            <h2>Tasks in Matrix</h2>
            <p className="hint">Tell your Agent the goal. It decides when to start and when to check again. Include a deadline or notification preference if you have one.</p>
            <p className="hint">Try “Watch for the stable release and tell me when it ships.” Web checks need Codex Native Login and working live search. Connect Gmail under Person for read-only mail checks.</p>
            <p className="hint">Describe a saved task to change, resume or cancel it.</p>
            <p className="hint">Type “cancel” to stop the current reply. Saved tasks stay in place.</p>
          </section>
          <section className="panel">
            <h2>Messages in Matrix</h2>
            <p className="hint">Models marked “Voice” accept voice messages up to 8 MiB. Use the microphone in Matrix to manage tasks or read mail in the chat where you connected Gmail. Audio uploads without the voice marker stay attachments.</p>
            <p className="hint">Paste text into the chat or send a photo or screenshot if your model supports images. Choose the image option in your Matrix client. Your Agent cannot read file attachments.</p>
          </section>
        </form>
      )}
    </>
  );
}

function App() {
  const [gmailReturn] = useState(() => new URLSearchParams(window.location.search).get("gmail"));
  const [gmailOpen, setGmailOpen] = useState(!!gmailReturn);
  const [people, setPeople] = useState<Person[]>([]);
  const [personId, setPersonId] = useState(
    () => (gmailReturn !== "expired" && gmailReturn) || localStorage.getItem("family-agents.person") || "",
  );
  const person = people.find((entry) => entry.id === personId);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [settings, setSettings] = useState(false);
  const [addPerson, setAddPerson] = useState(false);
  const [editor, setEditor] = useState<Agent | "new" | null>(null);
  const [error, setError] = useState("");
  const [loadingPeople, setLoadingPeople] = useState(true);
  const [loadingAgents, setLoadingAgents] = useState(false);
  const personRequest = useRef(0);
  async function loadPeople() {
    try {
      const result = await api<Person[]>("/people");
      setPeople(result);
      setPersonId((current) =>
        result.some((person) => person.id === current)
          ? current
          : (result[0]?.id ?? ""),
      );
      setError("");
    } catch (error) {
      setError(errorText(error));
    } finally {
      setLoadingPeople(false);
    }
  }
  async function loadAgents(showLoading = false) {
    if (!personId) {
      setAgents([]);
      return;
    }
    const request = ++personRequest.current;
    if (showLoading) {
      setLoadingAgents(true);
      setAgents([]);
    }
    try {
      const result = await api<Agent[]>(
        `/agents?person_id=${encodeURIComponent(personId)}`,
      );
      if (request === personRequest.current) {
        setAgents(result);
        setError("");
      }
    } catch (error) {
      if (request === personRequest.current) setError(errorText(error));
    } finally {
      if (request === personRequest.current) setLoadingAgents(false);
    }
  }
  useEffect(() => {
    if (gmailReturn) window.history.replaceState(null, "", "/");
    void loadPeople();
  }, []);
  useEffect(() => {
    localStorage.setItem("family-agents.person", personId);
    void loadAgents(true);
    const timer = window.setInterval(() => void loadAgents(), 5000);
    return () => {
      window.clearInterval(timer);
      personRequest.current++;
    };
  }, [personId]);
  return (
    <div className="app-shell">
      <header>
        <a
          className="brand"
          href="/"
          onClick={(event) => {
            event.preventDefault();
            setSettings(false);
          }}
        >
          <img
            className="brand-mark"
            src={familyIcon}
            alt=""
            aria-hidden="true"
          />
          Family Agents
        </a>
        <div className="header-actions">
          <InstallApp />
          {!settings && (
            <button className="secondary small" onClick={() => setSettings(true)}>
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
              >
                <path
                  d="m10 3-1 3-3 1-3 3 2 2-1 4 3 1 2 4h4l1-3 4-1 3-4-2-2 1-4-3-1-2-3h-5Z"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <circle
                  cx="12"
                  cy="12"
                  r="3"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
              </svg>
              Settings
            </button>
          )}
        </div>
      </header>
      <main>
        {settings ? (
          <SettingsPage
            onBack={() => {
              setSettings(false);
              void loadAgents();
            }}
          />
        ) : (
          <>
            <div className="page-heading">
              <h1>Your family’s Agents</h1>
              <p>A little help, one Matrix conversation away.</p>
            </div>
            <section className="person-picker">
              <div className="section-heading">
                <label htmlFor="person">Person</label>
                {person && <button className="text-button" onClick={() => setGmailOpen(true)}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <rect x="2.5" y="4.5" width="19" height="15" rx="3" />
                    <path d="m3 6 9 7 9-7" />
                  </svg>
                  Gmail
                </button>}
              </div>
              <select
                id="person"
                value={personId}
                disabled={loadingPeople}
                onChange={(event) => {
                  if (event.target.value === "__add__") setAddPerson(true);
                  else setPersonId(event.target.value);
                }}
              >
                {!people.length && (
                  <option value="">
                    {loadingPeople ? "Loading people…" : "Select a person"}
                  </option>
                )}
                {people.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.display_name === person.matrix_id
                      ? person.matrix_id
                      : `${person.display_name} (${person.matrix_id})`}
                  </option>
                ))}
                <option value="__add__">+ Add Person</option>
              </select>
            </section>
            {error && (
              <Alert>
                {error}
                <button
                  className="text-button"
                  onClick={() => {
                    void loadPeople();
                    void loadAgents();
                  }}
                >
                  Try Again
                </button>
              </Alert>
            )}
            <section className="agents-section">
              <div className="section-heading">
                <h2>Agents</h2>
                {personId && <span className="count">{agents.length}</span>}
              </div>
              {loadingAgents ? (
                <div className="empty-state" role="status">
                  Loading Agents…
                </div>
              ) : agents.length ? (
                <div className="agent-list">
                  {agents.map((agent) => (
                    <button
                      className="agent-card"
                      key={agent.id}
                      onClick={() => setEditor(agent)}
                    >
                      <AvatarIcon agent={agent} />
                      <span className="agent-info">
                        <strong>{agent.display_name}</strong>
                        <span className="matrix-id">{agent.matrix_id}</span>
                        <Status agent={agent} />
                      </span>
                      <Arrow />
                    </button>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  <AvatarIcon />
                  <h3>
                    {personId
                      ? "Ready for a helping hand?"
                      : "Welcome to the family."}
                  </h3>
                  <p>
                    {personId
                      ? "Add an Agent to get started."
                      : "Add a person using their Matrix ID."}
                  </p>
                  {!personId && (
                    <button
                      className="secondary"
                      onClick={() => setAddPerson(true)}
                    >
                      + Add Person
                    </button>
                  )}
                </div>
              )}
              {personId && (
                <button className="add-agent" onClick={() => setEditor("new")}>
                  + Add Agent
                </button>
              )}
            </section>
          </>
        )}
      </main>
      <footer>
        <a
          href="https://github.com/minifish-org/family-agents"
          target="_blank"
          rel="noreferrer"
        >
          View on GitHub
        </a>
        <a href="/source.tar.gz" download>Download Source (.tar.gz)</a>
      </footer>
      {addPerson && (
        <AddPerson
          onClose={() => setAddPerson(false)}
          onAdded={(person) => {
            setPeople((current) => [...current, person]);
            setPersonId(person.id);
            setAddPerson(false);
          }}
        />
      )}
      {editor && (
        <AgentEditor
          key={editor === "new" ? "new" : editor.id}
          agent={editor === "new" ? null : agents.find((agent) => agent.id === editor.id) ?? null}
          personId={personId}
          onClose={() => setEditor(null)}
          onChanged={() => void loadAgents()}
        />
      )}
      {gmailOpen && person && (
        <Modal title="Gmail" onClose={() => setGmailOpen(false)}>
          <GmailSettings key={person.id} person={person} agents={agents.filter((a) => a.person_id === person.id)}
            loading={loadingAgents} expired={gmailReturn === "expired"} onClose={() => setGmailOpen(false)} />
        </Modal>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
