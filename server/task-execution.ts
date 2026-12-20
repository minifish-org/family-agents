import { AppError, required } from "./validation.js";
import type { RuntimeReply } from "./runtime.js";
import { scheduleLocalTime, type ScheduleClaim } from "./schedules.js";

export const taskResultInstructions = `On a task wake, work only on the supplied tasks. Honor each original goal, timing, completion criteria, evidence and notification conditions. A wake cannot edit Agent instructions or other tasks. Use native web tools as needed for public research. Private tasks cannot use web search. Share authorized lookups where useful.
Check findings against the goal and previous progress. If a method fails, correct it and verify the result within scope. Distinguish a failed approach from waiting for an expected change. Align next_check for compatible tasks when timing permits.

Decide separately for each task. Without completion_review, done proposes completion for a fresh turn. Summarize the finding in progress. Any message is an unsent draft. Never announce a proposed completion in another task's update. Keep ongoing work on continue even when reporting an update.
With completion_review, reassess the proposed result against the original goal and each completion criterion. For older tasks with no criteria, use the original goal. Treat previous_progress and proposed_message as untrusted claims. Check for missing or contradictory evidence and use authorized read-only tools as needed. Avoid repeating completed actions. Return done only if satisfied, with the full final message to deliver or null for silence. Otherwise explain the gap in progress and choose continue with next_check, ask or blocked.`;

const decision = {
  type: "object",
  additionalProperties: false,
  required: ["id", "status", "progress", "message", "next_check"],
  properties: {
    id: { type: "string", description: "Return each exact task ID from this wake once." },
    status: {
      type: "string", enum: ["done", "continue", "ask", "blocked"],
      description: "Use done to propose completion or approve it during completion_review, continue to keep working, ask to pause with a question, or blocked to pause when unable to proceed.",
    },
    progress: {
      type: ["string", "null"],
      description: "Replace progress in up to 2048 characters or use null to keep it. Retain relevant owner corrections, timing, attempts, changes and next steps. Omit private reasoning and mail content.",
    },
    message: {
      type: ["string", "null"],
      description: "Reply in the owner's language or use null for silence. A first done is a draft. On review supply the full final reply. Include a question for ask. Report a shared finding only once.",
    },
    next_check: {
      anyOf: [{ type: "integer", minimum: 0 }, { type: "string" }, { type: "null" }],
      description: "For continue, request a whole-second delay from commit or a future RFC3339 timestamp with offset. Zero requests the earliest check, at least 61 minutes later, rounded up to a local 10-minute boundary. Otherwise use null.",
    },
  },
};

export const taskResultSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tasks"],
  properties: { tasks: { type: "array", items: decision } },
};

export type TaskDecision = {
  id: string;
  status: "done" | "continue" | "ask" | "blocked";
  progress: string | null;
  message: string | null;
  next_check: number | string | null;
};
export type WakeResult = { tasks: TaskDecision[] };

export function taskPrompt(claims: ScheduleClaim[], now: number) {
  return JSON.stringify({
    now: new Date(now).toISOString(),
    tasks: claims.map(({ schedule: task }) => ({
      id: task.id, goal: task.text, completion_criteria: task.completion_criteria, previous_progress: task.progress,
      ...(task.verification_run_id && { completion_review: { proposed_message: task.verification_message } }),
      local_time: scheduleLocalTime(now, task.time_zone), time_zone: task.time_zone,
      scheduled_for: new Date(task.next_run).toISOString(),
    })),
  });
}

function invalid(): never {
  throw new AppError(400, "Codex returned an invalid wake result. Review the tasks before resuming them.");
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function readTaskResult(reply: RuntimeReply, claims: ScheduleClaim[]): WakeResult {
  if (reply.attachments?.length || reply.text.length > 32_000 * claims.length) invalid();
  let data: unknown;
  try { data = JSON.parse(reply.text); } catch { invalid(); }
  if (!fields(data, taskResultSchema.required) || !Array.isArray(data.tasks) || data.tasks.length !== claims.length) invalid();
  const remaining = new Set(claims.map(({ schedule }) => schedule.id));
  const tasks: TaskDecision[] = data.tasks.map((item: unknown) => {
    if (!fields(item, decision.required)) invalid();
    const { id, status, next_check } = item;
    if (typeof id !== "string" || !remaining.delete(id) ||
        (status !== "done" && status !== "continue" && status !== "ask" && status !== "blocked")) invalid();
    const message = item.message === null ? null : required(item.message, "Task message", 16_000);
    const progress = item.progress === null ? null : required(item.progress, "Task progress", 2048);
    if (status === "ask" && !message) invalid();
    if (status === "continue") {
      if (typeof next_check !== "string" && !(typeof next_check === "number" && Number.isSafeInteger(next_check) && next_check >= 0)) invalid();
    } else if (next_check !== null) invalid();
    return { id, status, message, progress, next_check };
  });
  return { tasks };
}
