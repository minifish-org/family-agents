import { useEffect, useState } from "react";
import { api, ApiError } from "./api";
import type { RuntimeMemory } from "../server/runtime";

export function AgentMemory({ agentId, stopped }: { agentId: string; stopped: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="agent-memory" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Memory <span className="optional">Read only</span></summary>
      {open && (stopped
        ? <p className="hint">Start this Agent to view its memory.</p>
        : <MemorySnapshot agentId={agentId} />)}
    </details>
  );
}

function MemorySnapshot({ agentId }: { agentId: string }) {
  const [memory, setMemory] = useState<RuntimeMemory>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setMemory(undefined);
    setError("");
    void api<RuntimeMemory>(`/agents/${encodeURIComponent(agentId)}/memory`, "GET", undefined, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setMemory(result);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof ApiError && cause.status === 409
          ? "This Agent changed. Close and reopen its details."
          : "Could not load memory. Check that the Agent is running and try again.");
      });
    return () => controller.abort();
  }, [agentId, revision]);

  const loading = !memory && !error;
  return (
    <div className="memory-body" aria-busy={loading}>
      <div className="memory-heading">
        <span role="status">
          {loading ? "Loading memory…" : memory?.consolidated_sessions == null
            ? "Session count unavailable"
            : <><strong>{memory.consolidated_sessions}</strong> {memory.consolidated_sessions === 1 ? "session" : "sessions"} consolidated</>}
        </span>
        <button type="button" className="text-button" disabled={loading} onClick={() => setRevision((n) => n + 1)}>
          {error ? "Try again" : "Refresh"}
        </button>
      </div>
      {memory?.consolidated_sessions != null && (
        <p className="hint">The largest group of sessions Codex has combined in one update to Memory v2.</p>
      )}
      {error && <p className="alert" role="alert">{error}</p>}
      {memory && (memory.summary === null
        ? <p className="memory-empty">Summary unavailable. Try refreshing after this Agent’s next conversation.</p>
        : !memory.summary.length
          ? <p className="memory-empty">No profile, preferences or tips in the summary yet.</p>
          : memory.summary.map(({ title, text }, index) => (
            <section key={index}>
              <h3>{title}</h3>
              <p dir="auto">{text}</p>
            </section>
          )))}
      <p className="hint">Anyone with panel access can view this summary. It omits individual notes and conversation references.</p>
    </div>
  );
}
