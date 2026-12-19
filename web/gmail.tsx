import { useEffect, useState, type FormEvent } from "react";
import { api, errorText } from "./api";

type GmailStatus = {
  connection?: { agent_id: string; version: string; revoked: boolean };
  confirmation?: { agent_id: string; email: string; code: string; expires: number };
  error?: string;
};

function CopyValue({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="oauth-flow">
      <div className="section-heading">
        <strong>{label}</strong>
        <button type="button" className="text-button" onClick={async () => {
          try { await navigator.clipboard.writeText(value); setCopied(true); }
          catch { setCopied(false); }
        }}>{copied ? "Copied" : "Copy"}</button>
      </div>
      <code>{value}</code>
    </div>
  );
}

export function GmailSettings({ person, agents, loading, expired, onClose }: {
  person: { id: string; matrix_id: string };
  agents: { id: string; matrix_id: string; display_name: string; status: string }[];
  loading: boolean;
  expired: boolean;
  onClose(): void;
}) {
  const path = `/people/${encodeURIComponent(person.id)}/gmail`;
  const redirect = location.origin + "/api/gmail/oauth/callback";
  const [state, setState] = useState<GmailStatus>();
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [renew, setRenew] = useState(false);
  const [error, setError] = useState(expired ? "This setup expired or changed. Start again in this browser." : "");
  const [info, setInfo] = useState("");
  const connection = state?.connection, proof = state?.confirmation;
  const agent = agents.find((item) => item.id === (connection?.agent_id ?? proof?.agent_id));
  const available = agents.filter((item) => item.status !== "Stopped" && (!connection || item.id === connection.agent_id));
  const secure = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) ||
    (location.protocol === "https:" && location.hostname.includes(".") && !/^[\d.]+$/.test(location.hostname));

  useEffect(() => {
    let stopped = false;
    let timer: number;
    async function load(waiting = false) {
      try {
        const status = await api<GmailStatus>(path);
        if (stopped) return;
        setState(status);
        if (status.confirmation) timer = window.setTimeout(() => void load(true), 2500);
        else if (waiting && !status.connection) setError("This confirmation expired. Please start again.");
      } catch (e) { if (!stopped) setError(errorText(e)); }
    }
    if (!busy) void load();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [path, busy]);

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    setInfo("");
    try {
      const file = data.get("client");
      let web;
      if (file instanceof File && file.size < 64 * 1024) {
        try { web = JSON.parse(await file.text()).web; } catch { /* Reject without quoting the file. */ }
      }
      if (!web || typeof web.client_id !== "string" || typeof web.client_secret !== "string")
        throw new Error("Choose the JSON file for a Google Web application with a client ID and secret.");
      if (!Array.isArray(web.redirect_uris) || !web.redirect_uris.includes(redirect))
        throw new Error("Register the exact redirect URI shown here when creating the Google Web client, then download its JSON.");
      const result = await api<{ url: string }>(path, "POST", {
        agent_id: data.get("agent"), consent: data.get("consent") === "on", redirect_uri: redirect, version: connection?.version,
        client_id: web.client_id, client_secret: web.client_secret,
      });
      window.location.assign(result.url);
    } catch (e) { setError(errorText(e)); setBusy(false); }
  }

  async function disconnect() {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ revoked?: boolean }>(path, "DELETE", connection ? { version: connection.version } : { cancel: true });
      setState({});
      setRemove(false);
      if (result.revoked === false) setError("Disconnected locally. Remove access in your Google Account to finish revocation.");
      else setInfo(connection ? "Gmail disconnected." : "Setup cancelled.");
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  return (
    <div className="gmail">
      <div className="agent-runtime"><strong>{person.matrix_id}</strong><span className="count">Read only</span></div>
      {info && <p role="status">{info}</p>}
      {error || state?.error ? <div role="alert" className="alert">{error || state?.error}</div> : null}
      {!state || loading ? (!error && <p role="status">Checking Gmail settings…</p>) : connection && !renew ? (
        <>
          <h3>{connection.revoked ? "Access expired" : "Connected"} · {agent?.display_name}</h3>
          <p className="hint">{agent?.matrix_id}</p>
          {connection.revoked ? <p className="hint">Reconnect the same mailbox in the original DM to keep your tasks. Then ask the Agent to resume your checks.</p> : (
            <p className="hint">In the private Matrix conversation you confirmed, ask to search or read email. To start a task, try “Check my Gmail for important mail and tell me only when I need to act.” Each wake uses Codex, even if no new mail arrives.</p>
          )}
          {remove && <p className="alert">Disconnecting cancels active tasks that used this Gmail connection. Existing Matrix messages and conversation history stay in place.</p>}
          <div className="actions">
            {connection.revoked && !remove
              ? <button disabled={busy} onClick={() => setRenew(true)}>Reconnect</button>
              : <button className="secondary" disabled={busy} onClick={() => remove ? setRemove(false) : onClose()}>{remove ? "Cancel" : "Done"}</button>}
            <button disabled={busy} className={remove ? "danger" : "secondary danger-text"}
              onClick={() => remove ? void disconnect() : setRemove(true)}>{remove ? "Disconnect Gmail" : "Disconnect"}</button>
          </div>
        </>
      ) : proof ? (
        <>
          <h3>Confirm {proof.email}</h3>
          <p className="hint">Send just this code from {person.matrix_id} in your encrypted one-to-one Matrix chat with <strong>{agent?.matrix_id}</strong>. Only this Agent in that chat will have access.</p>
          <CopyValue label="One-time confirmation" value={proof.code} />
          <p className="hint" role="status">Waiting for confirmation until {new Date(proof.expires).toLocaleTimeString()}…</p>
          <div className="actions"><button className="secondary" disabled={busy} onClick={disconnect}>Cancel Setup</button></div>
        </>
      ) : !secure ? (
        <p className="hint">Open the panel using an HTTPS domain name or localhost to connect Gmail. For Tailscale, use the full HTTPS name from Tailscale Serve.</p>
      ) : !available.length ? (
        <p className="hint">Add and start an Agent for this Person first. You’ll confirm access in your private Matrix chat.</p>
      ) : (
        <form onSubmit={connect}>
          <label>Agent
            <select name="agent" required defaultValue={available.length === 1 ? available[0].id : ""}>
              {available.length > 1 && <option value="" disabled>Choose one Agent</option>}
              {available.map((a) => <option value={a.id} key={a.id}>{a.display_name} ({a.matrix_id})</option>)}
            </select>
          </label>
          <p className="hint">In your <a href="https://console.cloud.google.com/auth/overview/personal" target="_blank" rel="noreferrer">personal Google project</a>, create a Web application client for an AI agent. Register this URI, download the JSON and enable the <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noreferrer">Gmail API</a>.</p>
          <CopyValue label="Redirect URI" value={redirect} />
          <label>Google OAuth client JSON
            <input required type="file" name="client" accept=".json,application/json" />
          </label>
          <p className="hint">Credentials are encrypted on this server. Confirm in Matrix after Google authorization.</p>
          <label className="consent">
            <input name="consent" type="checkbox" required />
            I allow OpenAI to process email summaries and message text through the shared Codex connection for my requests and saved tasks. Content may remain in Matrix history and in this Agent’s Codex conversations and memory.
          </label>
          <div className="actions">
            <button type="button" disabled={busy} className="secondary" onClick={() => renew ? setRenew(false) : onClose()}>Cancel</button>
            <button disabled={busy}>{busy ? "Connecting…" : "Continue to Google"}</button>
          </div>
        </form>
      )}
    </div>
  );
}
