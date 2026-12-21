import { AppError, required } from "./validation.js";
import type { RuntimeReply } from "./runtime.js";
import { scheduleLocalTime, type ScheduleClaim } from "./schedules.js";

const decision = {
  type: "object",
  additionalProperties: false,
  required: ["id", "status", "progress", "message", "next_check"],
  properties: {
    id: { type: "string" },
    status: {
      type: "string", enum: ["done", "continue", "ask", "blocked"],
      description: "done is provisional until completion_review. ask and blocked pause the task.",
    },
    progress: { type: ["string", "null"], maxLength: 2048, description: "Saved progress, or null for unchanged." },
    message: { type: ["string", "null"], maxLength: 16_000, description: "Matrix reply, draft for initial done, or null for silence. Required for ask." },
    next_check: {
      anyOf: [{ type: "integer", minimum: 0 }, { type: "string" }, { type: "null" }],
      description: "Delay in seconds or future RFC3339 timestamp for continue. Null otherwise.",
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

export function taskInput(claims: ScheduleClaim[], now: number) {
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
    const message = item.message === null ? null : required(item.message, "Task message", decision.properties.message.maxLength);
    const progress = item.progress === null ? null : required(item.progress, "Task progress", decision.properties.progress.maxLength);
    if (status === "ask" && !message) invalid();
    if (status === "continue") {
      if (typeof next_check !== "string" && !(typeof next_check === "number" && Number.isSafeInteger(next_check) && next_check >= 0)) invalid();
    } else if (next_check !== null) invalid();
    return { id, status, message, progress, next_check };
  });
  return { tasks };
}
