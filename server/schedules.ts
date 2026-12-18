import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WakeResult } from "./task-execution.js";
import { AppError, required } from "./validation.js";

import { ActorHost, transaction, type Delivery } from "./actor-host.js";
import type { FamilyMail, Route } from "./conversation.js";

export const familyTimeZone = () => process.env.FAMILY_TIME_ZONE || "Asia/Singapore";
export type ScheduleScope = Route;
export type ScheduleState = "pending" | "running" | "needs_attention" | "done" | "cancelled";
export type TaskSource = "web" | "owner";
export type TaskInput = {
  text: string;
  source?: TaskSource;
  time_zone?: string;
  at?: string;
  delay_seconds?: number;
  completion_criteria?: string;
};
export type TaskUpdate = Partial<TaskInput> & { complete?: boolean; owner_update?: string };
export type AgentWake = Delivery<FamilyMail, "task">;
export type PendingTask = Schedule & { source_event_id: string };
export type Schedule = ScheduleScope & {
  id: string;
  version: number;
  source: TaskSource | null;
  /** Capture access at delegation. Only tasks that actually use it depend on that grant. */
  tool_binding: string | null;
  tool_used: number;
  timing_hint?: string;
  completion_criteria: string | null;
  progress: string | null;
  progress_private: number;
  text: string;
  time_zone: string;
  /** Original or edited timing context. Only the Agent mailbox drives the clock. */
  requested_at: number;
  state: ScheduleState;
  active_run: string | null;
  last_error: string | null;
  created: number;
  updated: number;
};
export type ScheduleClaim = {
  schedule: Schedule;
  source_event_id: string;
  run_id: string;
  txn_id: string;
  occurrence_at: number;
};
export type ScheduleRequest = { source_event_id: string; call_id: string };
type Options = {
  now?: () => number; defaultTimeZone?: string; maxActivePerAgent?: number; recover?: boolean;
  toolBinding?: (scope: ScheduleScope) => string | undefined;
};
type StoredSchedule = Omit<Schedule, "requested_at" | "timing_hint"> & {
  next_run: number;
  gmail?: string | null;
  checks?: number;
  unchanged?: number;
  kind: "reminder" | "briefing";
  time: string | null;
  interval_minutes: number | null;
  source_event_id: string;
  call_id: string;
  request_hash: string;
};

const scopeColumns = ["agent_id", "room_id", "homeserver", "agent_matrix_id", "owner_matrix_id"] as const;
const scopeWhere = scopeColumns.map((column) => `${column}=?`).join(" AND ");
const formatters = new Map<string, Intl.DateTimeFormat>();

function timeZone(value: unknown): string {
  const zone = required(value, "Time zone", 100);
  if (zone !== "UTC" && !zone.includes("/")) throw new AppError(400, "Use an IANA time zone, such as Asia/Singapore or America/New_York.");
  try { return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone; }
  catch { throw new AppError(400, "Choose a valid IANA time zone."); }
}

function formatter(zone: string) {
  let value = formatters.get(zone);
  if (!value) {
    if (formatters.size >= 64) formatters.clear();
    value = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    formatters.set(zone, value);
  }
  return value;
}

function localParts(instant: number, zone: string) {
  const fields = Object.fromEntries(formatter(zone).formatToParts(instant).map(({ type, value }) => [type, value]));
  return { year: Number(fields.year), month: Number(fields.month), day: Number(fields.day), hour: Number(fields.hour), minute: Number(fields.minute) };
}

export function scheduleLocalTime(instant: number, zone: string) {
  const p = localParts(instant, zone), pad = (n: number) => String(n).padStart(2, "0");
  const seconds = new Date(instant).getUTCSeconds();
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}${seconds ? ":" + pad(seconds) : ""} ${zone}`;
}

function absoluteTime(value: unknown): number {
  const text = required(value, "Task time", 40);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(text);
  if (!match) throw new AppError(400, "Use an ISO date and time with an explicit UTC offset, such as 2026-11-06T19:00:00+08:00.");
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0));
  const calendar = new Date(Date.UTC(year, month - 1, day));
  const offset = match[8];
  if (year < 2000 || calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
    || hour > 23 || minute > 59 || second > 59 || (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4)) > 59)))
    throw new AppError(400, "The task date or time is invalid.");
  const result = Date.parse(text);
  if (!Number.isFinite(result)) throw new AppError(400, "The task date or time is invalid.");
  return result;
}

function scopeValues(scope: ScheduleScope): string[] {
  return scopeColumns.map((column) => required(scope[column], "Schedule routing", 2048));
}

/** Keep identity, routing, lease and idempotency details out of the model context. */
export function scheduleReceipt(task: Schedule, wake: number | null) {
  const active = task.state === "pending" || task.state === "running";
  return {
    id: task.id, version: task.version,
    text: task.text, state: task.state, time_zone: task.time_zone,
    ...(task.source && { source: task.source }),
    ...(task.timing_hint && { timing_hint: task.timing_hint }),
    ...(active && { requested_for: new Date(task.requested_at).toISOString() }),
    ...(active && wake !== null && { agent_wake: new Date(wake).toISOString(), local_time: scheduleLocalTime(wake, task.time_zone) }),
    ...(task.completion_criteria && { completion_criteria: task.completion_criteria }),
    ...(!task.tool_used && !task.progress_private && task.progress && { progress: task.progress }),
    ...(task.last_error && { message: task.last_error }),
  };
}

/** Codex chooses one instant or a delay from the commit, never a recurrence rule. */
function wakeTime(choice: string | number, now: number): number {
  if (typeof choice === "number") {
    const next = now + choice * 1000;
    if (!Number.isSafeInteger(choice) || choice < 0 || !Number.isFinite(new Date(next).getTime()))
      throw new AppError(400, "Choose a nonnegative whole number of seconds that gives a valid date.");
    return next;
  }
  const next = absoluteTime(choice);
  if (next <= now) throw new AppError(400, "Choose a future time or use zero seconds for the next turn.");
  return next;
}

function taskFields(input: TaskUpdate, now: number, defaultZone: string, prior?: Schedule) {
  const fields = ["text", "source", "time_zone", "at", "delay_seconds", "completion_criteria", "owner_update"];
  if (Object.keys(input).some((key) => !fields.includes(key)))
    throw new AppError(400, "Specify the goal and an optional wake for the Agent.");
  const source = input.source === undefined ? prior?.source ?? "owner" : input.source;
  if (source !== "web" && source !== "owner") throw new AppError(400, "Choose web or owner as the task source.");
  const text = required(input.text === undefined ? prior?.text : input.text, "Task instructions", 2048);
  const zone = timeZone(input.time_zone === undefined ? prior?.time_zone ?? defaultZone : input.time_zone);
  const criteria = input.completion_criteria === undefined ? prior?.completion_criteria ?? null
    : required(input.completion_criteria, "Completion criteria", 1024);
  if (input.at !== undefined && input.delay_seconds !== undefined)
    throw new AppError(400, "Choose either a date and time or a delay in seconds.");
  if (input.at !== undefined && typeof input.at !== "string") throw new AppError(400, "Use an RFC3339 date and time.");
  if (input.delay_seconds !== undefined && typeof input.delay_seconds !== "number") throw new AppError(400, "Use a delay in seconds.");
  const choice = input.at ?? input.delay_seconds;
  const next = choice === undefined && prior?.state === "pending" ? undefined : wakeTime(choice ?? 0, now);
  return { text, source, zone, next, criteria };
}

/** Persistent task state, scoped mutations and occurrence leases. */
export class ScheduleStore {
  private readonly now: () => number;
  private readonly defaultTimeZone: string;
  private readonly maximum: number;
  private readonly host: ActorHost<FamilyMail>;
  private readonly toolBinding: Options["toolBinding"];

  constructor(private readonly db: DatabaseSync, options: Options = {}, host?: ActorHost<FamilyMail>) {
    this.now = options.now ?? Date.now;
    this.toolBinding = options.toolBinding;
    this.defaultTimeZone = timeZone(options.defaultTimeZone ?? "Asia/Singapore");
    this.maximum = options.maxActivePerAgent ?? 20;
    if (!Number.isInteger(this.maximum) || this.maximum < 1 || this.maximum > 100) throw new Error("Invalid schedule limit.");
    this.host = host ?? new ActorHost<FamilyMail>(db, this.now);
    transaction(db, () => {
      const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
      const columns = this.init();
      if (version < 4 && columns.has("gmail")) this.upgradeMailTasks();
      if (version < 3) this.upgradeTasks();
      if (version < 5) this.upgradeWakes();
      if (options.recover !== false) this.recoverInterrupted();
    });
  }

  init() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS schedules(
      id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,room_id TEXT NOT NULL,
      homeserver TEXT NOT NULL,agent_matrix_id TEXT NOT NULL,owner_matrix_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('reminder','briefing')),text TEXT NOT NULL,time_zone TEXT NOT NULL,time TEXT,
      next_run INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','running','needs_attention','done','cancelled')),
      active_run TEXT,last_error TEXT,source_event_id TEXT NOT NULL,call_id TEXT NOT NULL,request_hash TEXT NOT NULL,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(agent_id,source_event_id,call_id));
      CREATE INDEX IF NOT EXISTS schedules_agent ON schedules(agent_id,state);
      CREATE TABLE IF NOT EXISTS schedule_runs(
      id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      occurrence_at INTEGER NOT NULL,txn_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL,
      error TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(schedule_id,occurrence_at));`);

    const columns = new Set(this.db.prepare("PRAGMA table_info(schedules)").all().map((row) => row.name));
    for (const [name, definition] of Object.entries({
      version: "INTEGER NOT NULL DEFAULT 1",
      source: "TEXT CHECK(source IN ('web','owner'))",
      completion_criteria: "TEXT",
      progress: "TEXT",
      progress_private: "INTEGER NOT NULL DEFAULT 0",
      tool_binding: "TEXT",
      tool_used: "INTEGER NOT NULL DEFAULT 0",
      interval_minutes: "INTEGER CHECK(interval_minutes BETWEEN 1 AND 1440)",
    })) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE schedules ADD COLUMN ${name} ${definition}`);
    }
    return columns;
  }

  private upgradeMailTasks() {
    // Preserve the old search as context, never as a request to the mail provider.
    const save = this.db.prepare(`UPDATE schedules SET source='owner',tool_binding=?,tool_used=1,progress=? WHERE id=?`);
    for (const row of this.db.prepare("SELECT id,gmail,created,progress FROM schedules WHERE gmail IS NOT NULL").all()) {
      const { binding, query, since, checkpoint } = JSON.parse(String(row.gmail));
      const last = new Date(checkpoint?.checkedAt ?? since ?? row.created).toISOString();
      const hint = `Previous Gmail filter: ${JSON.stringify(query)}. ${checkpoint ? "Last checked" : "Delegated"} at ${last}.`;
      save.run(binding, [row.progress, hint].filter(Boolean).join("\n").slice(0, 2048), row.id);
    }
  }

  private upgradeTasks() {
    // Literal reminder text was never authorized as a goal. Leave committed deliveries intact.
    const message = "Fixed reminders have been retired. Cancel this record and request a new Agent task if needed.";
    const now = this.now();
    for (const row of this.db.prepare(`UPDATE schedules SET state='needs_attention',active_run=NULL,last_error=?,updated=?
      WHERE kind='reminder' AND state IN ('pending','running','needs_attention') RETURNING id`).all(message, now)) {
      this.host.stop("task", String(row.id));
      this.db.prepare(`UPDATE schedule_runs SET state='needs_attention',error=?,updated=?
        WHERE schedule_id=? AND state IN ('pending','running')`).run(message, now, row.id);
    }
  }

  /** Fold old per-task alarms into one per Agent. Preserve the original dates as prompt context. */
  private upgradeWakes() {
    const legacy = this.db.prepare(`SELECT m.seq,s.agent_id FROM actor_messages m JOIN schedules s ON s.id=m.target
      WHERE m.actor='task' AND m.key='wake' AND s.state='pending' ORDER BY m.at,m.seq`).all();
    const migrated = new Map<string, number>();
    for (const row of legacy) if (!migrated.has(String(row.agent_id))) migrated.set(String(row.agent_id), Number(row.seq));
    this.db.exec("DELETE FROM actor_messages WHERE actor='task' AND json_type(body,'$.version') IS NOT NULL");
    for (const { agent_id, deadline } of this.db.prepare(`SELECT agent_id,min(next_run) deadline FROM schedules
      WHERE state='pending' GROUP BY agent_id ORDER BY deadline,agent_id`).all()) {
      const id = String(agent_id), seq = migrated.get(id);
      if (this.nextWake(id) !== null) continue;
      if (seq) this.db.prepare("INSERT INTO actor_messages(seq,actor,target,key,at,body) VALUES(?,'task',?,'wake',?,'{}')").run(seq, id, deadline);
      else this.host.sendAt("task", id, "wake", {}, Number(deadline));
    }
  }

  nextWake(agentId: string): number | null {
    const row = this.db.prepare("SELECT at FROM actor_messages WHERE actor='task' AND target=? AND key='wake'").get(agentId);
    return row ? Number(row.at) : null;
  }

  /** A new owner request or another isolated conversation may bring the single alarm forward. */
  private arm(agentId: string, at: number, replace = false) {
    const prior = this.nextWake(agentId);
    // Same-millisecond edits and immediate continuations need a fresh occurrence and Matrix transaction.
    const last = this.db.prepare(`SELECT max((SELECT max(occurrence_at) FROM schedule_runs WHERE schedule_id=s.id)) AS at
      FROM schedules s WHERE agent_id=? AND state IN ('pending','running')`).get(agentId)!.at;
    if (prior !== null && !replace) at = Math.min(prior, at);
    if (last !== null) at = Math.max(at, Number(last) + 1);
    if (prior === at) return;
    this.host.stop("task", agentId);
    this.host.sendAt("task", agentId, "wake", {}, at);
  }

  private hasWaiting(agentId: string, exceptId?: string) {
    return !!this.db.prepare(`SELECT 1 FROM schedules WHERE agent_id=? AND state='pending'
      AND active_run IS NULL AND id IS NOT ? LIMIT 1`).get(agentId, exceptId ?? null);
  }

  private disarmIfIdle(agentId: string) {
    if (!this.hasWaiting(agentId)) this.host.stop("task", agentId);
  }

  private record(row: unknown): Schedule | null {
    if (!row) return null;
    const value = row as StoredSchedule;
    const { source_event_id: _, call_id: __, request_hash: ___, kind, time, interval_minutes,
      gmail: _legacy, checks: _checks, unchanged: _unchanged, next_run, ...task } = value;
    // A saved cadence is context for the Agent. It never schedules the next occurrence here.
    const hint = time ? `Daily at ${time} in ${task.time_zone}` : interval_minutes ? `Every ${interval_minutes} minutes` : undefined;
    return {
      ...task,
      source: kind === "reminder" ? null : task.source ?? "web",
      ...(hint && kind !== "reminder" && { timing_hint: hint }),
      requested_at: next_run,
    };
  }

  get(scope: ScheduleScope, id: string): Schedule | null {
    return this.record(this.db.prepare(`SELECT * FROM schedules WHERE id=? AND ${scopeWhere}`).get(id, ...scopeValues(scope)));
  }

  list(scope: ScheduleScope): Schedule[] {
    return this.db.prepare(`SELECT * FROM schedules WHERE ${scopeWhere} AND state IN ('pending','running','needs_attention') ORDER BY created,id`)
      .all(...scopeValues(scope)).map((row) => this.record(row)!);
  }

  create(scope: ScheduleScope, input: TaskInput, request: ScheduleRequest, requireWeb?: () => void): Schedule {
    const values = scopeValues(scope), event = required(request.source_event_id, "Source event", 2048), call = required(request.call_id, "Tool call", 1024);
    const hash = createHash("sha256").update(JSON.stringify(input, Object.keys(input).sort())).digest("hex");
    return transaction(this.db, () => {
      const existing = this.db.prepare("SELECT * FROM schedules WHERE agent_id=? AND source_event_id=? AND call_id=?").get(values[0], event, call) as StoredSchedule | undefined;
      if (existing) {
        if (existing.request_hash !== hash || scopeColumns.some((column, index) => existing[column] !== values[index]))
          throw new AppError(409, "This task request already completed with different details. List tasks before trying again.");
        return this.record(existing)!;
      }
      const now = this.now(), fields = taskFields(input, now, this.defaultTimeZone);
      const at = fields.next ?? now;
      if (fields.source === "web") requireWeb?.();
      const active = this.db.prepare("SELECT count(*) AS count FROM schedules WHERE agent_id=? AND state IN ('pending','running','needs_attention')").get(values[0])!.count as number;
      if (active >= this.maximum) throw new AppError(400, `An Agent can have at most ${this.maximum} active tasks. Cancel one before adding another.`);
      const id = randomUUID();
      this.db.prepare(`INSERT INTO schedules(id,agent_id,room_id,homeserver,agent_matrix_id,owner_matrix_id,
        kind,text,time_zone,next_run,state,source_event_id,call_id,request_hash,created,updated,source,completion_criteria,tool_binding)
        VALUES(?,?,?,?,?,?,'briefing',?,?,?,'pending',?,?,?,?,?,?,?,?)`)
        .run(id, ...values, fields.text, fields.zone, at, event, call, hash, now, now,
          fields.source, fields.criteria, fields.source === "owner" ? this.toolBinding?.(scope) ?? null : null);
      this.arm(scope.agent_id, at);
      return this.get(scope, id)!;
    });
  }

  update(scope: ScheduleScope, id: string, version: number, input: TaskUpdate, requireWeb?: () => void): Schedule {
    return transaction(this.db, () => {
      const task = this.get(scope, required(id, "Task ID", 100));
      if (!task) throw new AppError(404, "That task was not found in this conversation.");
      if (!task.source) throw new AppError(409, "This retired reminder can only be cancelled.");
      if (task.version !== version || (task.state !== "pending" && task.state !== "needs_attention"))
        throw new AppError(409, "This task has changed or is running. List tasks before editing it.");
      const now = this.now();
      if (input.complete !== undefined) {
        if (input.complete !== true || Object.keys(input).length !== 1)
          throw new AppError(400, "Use complete by itself to finish the task.");
        this.db.prepare("UPDATE schedules SET state='done',active_run=NULL,version=version+1,last_error=NULL,updated=? WHERE id=?").run(now, task.id);
        this.disarmIfIdle(task.agent_id);
        return this.get(scope, id)!;
      }
      if (!Object.keys(input).length && task.state !== "needs_attention")
        throw new AppError(400, "Specify what the owner wants to change.");
      const fields = taskFields(input, now, this.defaultTimeZone, task);
      if (fields.source === "web") requireWeb?.();
      const keepProgress = task.text === fields.text && task.completion_criteria === fields.criteria && task.source === fields.source;
      let progress = keepProgress ? task.progress : null;
      if (input.owner_update !== undefined) {
        const note = required(input.owner_update, "Owner update", 1024);
        progress = [progress, "Owner update: " + note].filter(Boolean).join("\n").slice(-2048);
      }
      const keepHint = input.text === undefined && input.source === undefined;
      const binding = fields.source === "owner" ? this.toolBinding?.(scope) ?? null : null;
      if (task.tool_used && fields.source === "owner" && binding !== task.tool_binding)
        throw new AppError(403, "The original access grant is unavailable. Reconnect before resuming this task.");
      this.db.prepare(`UPDATE schedules SET text=?,time_zone=?,next_run=?,source=?,completion_criteria=?,tool_binding=?,tool_used=?,
        time=CASE WHEN ? THEN time END,interval_minutes=CASE WHEN ? THEN interval_minutes END,
        progress=?,progress_private=?,version=version+1,state='pending',active_run=NULL,last_error=NULL,updated=? WHERE id=?`)
        .run(fields.text, fields.zone, fields.next ?? task.requested_at, fields.source, fields.criteria, binding,
          binding ? task.tool_used : 0, +keepHint, +keepHint, progress, keepProgress ? task.progress_private : 0, now, task.id);
      if (fields.next !== undefined || task.active_run) {
        this.arm(scope.agent_id, fields.next ?? now, !this.hasWaiting(scope.agent_id, task.id));
      }
      return this.get(scope, id)!;
    });
  }

  cancel(scope: ScheduleScope, id: string, version?: number): Schedule | null {
    return transaction(this.db, () => {
      const schedule = this.get(scope, required(id, "Task ID", 100));
      if (!schedule) return null;
      if (schedule.state !== "done" && schedule.state !== "cancelled") {
        if (version !== undefined && schedule.version !== version)
          throw new AppError(409, "This task changed. List tasks before cancelling it.");
        this.db.prepare("UPDATE schedules SET state='cancelled',version=version+1,active_run=NULL,last_error=NULL,updated=? WHERE id=?").run(this.now(), schedule.id);
        this.db.prepare("UPDATE schedule_runs SET state='cancelled',updated=? WHERE schedule_id=? AND state IN ('pending','running','needs_attention')").run(this.now(), schedule.id);
        this.disarmIfIdle(schedule.agent_id);
      }
      return this.get(scope, schedule.id);
    });
  }

  /** Reauthorization of the same account invalidates earlier leases and pending deliveries. */
  reconnect(agentId: string, previous: string, binding: string) {
    const now = this.now();
    this.db.prepare(`UPDATE schedules SET tool_binding=? WHERE agent_id=? AND tool_binding=? AND tool_used=0
      AND state IN ('pending','running','needs_attention')`)
      .run(binding, agentId, previous);
    for (const task of this.db.prepare(`UPDATE schedules SET tool_binding=?,
        state='needs_attention',active_run=NULL,version=version+1,updated=?,last_error='Access restored. Ask to resume this task.'
        WHERE agent_id=? AND tool_binding=? AND tool_used=1 AND state IN ('pending','running','needs_attention') RETURNING id`)
      .all(binding, now, agentId, previous)) {
      this.db.prepare("UPDATE schedule_runs SET state='needs_attention',updated=? WHERE schedule_id=? AND state='running'")
        .run(now, task.id);
    }
    this.disarmIfIdle(agentId);
  }

  /** A disconnected grant retires only tasks that used it. */
  cancelAgent(agentId: string, binding?: string): number {
    const id = required(agentId, "Agent ID", 256);
    return transaction(this.db, () => {
      const now = this.now();
      const retired = this.db.prepare(`UPDATE schedules SET state='cancelled',version=version+1,active_run=NULL,last_error=NULL,updated=?
        WHERE agent_id=? AND state IN ('pending','running','needs_attention')
        AND (? IS NULL OR (tool_binding=? AND tool_used=1)) RETURNING id`).all(now, id, binding ?? null, binding ?? null);
      for (const task of retired) {
        this.db.prepare("UPDATE schedule_runs SET state='cancelled',updated=? WHERE schedule_id=? AND state IN ('pending','running','needs_attention')")
          .run(now, task.id);
      }
      // A shared turn may have seen mail while working on an unrelated goal. Retain the goal without that context.
      if (binding) this.db.prepare(`UPDATE schedules SET progress=NULL,progress_private=0
        WHERE agent_id=? AND tool_binding=? AND tool_used=0 AND progress_private=1`).run(id, binding);
      this.disarmIfIdle(id);
      return retired.length;
    });
  }

  due() { return this.host.ready("task"); }

  /** Snapshot candidates for room validation. Keep the original alarm until a scope is ready. */
  pending(wake: AgentWake): PendingTask[] {
    const ready = this.host.ready("task", wake.target, 1)[0];
    if (ready?.seq !== wake.seq || ready.at !== wake.at) return [];
    return this.db.prepare(`SELECT * FROM schedules WHERE agent_id=? AND state='pending' AND active_run IS NULL
      ORDER BY created,rowid`).all(wake.target).map((row) => ({
        ...this.record(row)!, source_event_id: String(row.source_event_id),
      }));
  }

  /** The first validated group consumes the alarm and reserves the rest for this same wake. */
  private reserve(wake: AgentWake, tasks: PendingTask[]) {
    const token = String(wake.seq);
    const read = this.db.prepare(`SELECT active_run FROM schedules WHERE id=? AND ${scopeWhere}
      AND state='pending' AND version=? AND source_event_id=? AND kind='briefing' AND coalesce(source,'web')=? AND tool_binding IS ?`);
    const reserved: PendingTask[] = [], fresh: PendingTask[] = [];
    for (const task of tasks) {
      if (task.agent_id !== wake.target) continue;
      const row = read.get(task.id, ...scopeValues(task), task.version, task.source_event_id, task.source, task.tool_binding);
      if (row?.active_run === token) reserved.push(task);
      if (row?.active_run === null) fresh.push(task);
    }
    if (reserved.length || !fresh.length || this.nextWake(wake.target) !== wake.at) return reserved;
    return this.host.receive(wake, () => {
      this.db.prepare(`UPDATE schedules SET active_run=? WHERE agent_id=? AND state='pending' AND active_run IS NULL`)
        .run(token, wake.target);
      return fresh;
    }) ?? [];
  }

  /** Work left before inference (for example by a transport failure) is safe to retry. */
  release(wake: AgentWake) {
    transaction(this.db, () => {
      const pending = this.db.prepare(`UPDATE schedules SET active_run=NULL
        WHERE agent_id=? AND state='pending' AND active_run=?`).run(wake.target, String(wake.seq));
      if (pending.changes && this.nextWake(wake.target) === null) this.arm(wake.target, wake.at);
    });
  }

  hold(wake: AgentWake, tasks: PendingTask[], reason: string) {
    return transaction(this.db, () => {
      const pause = this.db.prepare(`UPDATE schedules SET state='needs_attention',active_run=NULL,last_error=?,updated=? WHERE id=?`);
      const error = required(reason, "Schedule error", 1024), now = this.now();
      for (const task of this.reserve(wake, tasks)) pause.run(error, now, task.id);
    });
  }

  /** A turn can only claim still-current reservations from the same validated conversation. */
  claim(wake: AgentWake, tasks: PendingTask[]): ScheduleClaim[] {
    return transaction(this.db, () => {
      const now = this.now(), claims: ScheduleClaim[] = [];
      for (const task of this.reserve(wake, tasks)) {
        const run = randomUUID(), txn = "schedule-" + createHash("sha256").update(`${task.id}:${wake.at}`).digest("hex");
        const saved = this.db.prepare(`INSERT INTO schedule_runs VALUES(?,?,?,?,'running',NULL,?,?)
          ON CONFLICT(schedule_id,occurrence_at) DO NOTHING`).run(run, task.id, wake.at, txn, now, now);
        if (!saved.changes) {
          this.hold(wake, [task], "This occurrence was already processed. Review the task before resuming.");
          continue;
        }
        this.db.prepare("UPDATE schedules SET state='running',active_run=?,last_error=NULL,updated=? WHERE id=?").run(run, now, task.id);
        claims.push({ schedule: this.get(task, task.id)!, source_event_id: task.source_event_id,
          run_id: run, txn_id: txn, occurrence_at: wake.at });
      }
      return claims;
    });
  }

  isLeased(claim: ScheduleClaim) { return !!this.leased(claim); }

  useTool(claims: ScheduleClaim[], binding: string) {
    return transaction(this.db, () => {
      if (!claims.length || claims.some((claim) => {
        const task = this.leased(claim);
        return !task || binding !== task.tool_binding || binding !== this.toolBinding?.(task);
      })) return false;
      const mark = this.db.prepare("UPDATE schedules SET tool_used=1 WHERE id=?");
      for (const claim of claims) mark.run(claim.schedule.id);
      return true;
    });
  }

  private leased(claim: ScheduleClaim) {
    const current = this.get(claim.schedule, claim.schedule.id);
    if (!current || current.state !== "running" || current.active_run !== claim.run_id
      || current.version !== claim.schedule.version) return null;
    const run = this.db.prepare("SELECT txn_id FROM schedule_runs WHERE id=? AND schedule_id=? AND occurrence_at=? AND state='running'")
      .get(claim.run_id, current.id, claim.occurrence_at);
    return run?.txn_id === claim.txn_id ? current : null;
  }

  /** Commit all current decisions, their original deliveries and one shared wake together. */
  complete(claims: ScheduleClaim[], enqueue: (claim: ScheduleClaim, message: string, binding?: string) => unknown,
    result: WakeResult, mailBinding?: string): boolean {
    return transaction(this.db, () => {
      const decisions = new Map(result.tasks.map((item) => [item.id, item]));
      if (decisions.size !== claims.length || result.tasks.length !== claims.length ||
          claims.some(({ schedule }) => !decisions.has(schedule.id))) throw new AppError(400, "Expected one decision per task.");
      // An owner message may have cancelled one task while its siblings can still commit.
      const live = claims.flatMap((claim) => {
        const current = this.leased(claim);
        return current ? [{ claim, current, decision: decisions.get(current.id)! }] : [];
      });
      if (!live.length) return false;
      const now = this.now();
      const continuing = live.some(({ decision }) => decision.status === "continue");
      if (result.tasks.some((task) => task.status === "continue") !== (result.next_check !== null))
        throw new AppError(400, "Choose one Agent wake only when work continues.");
      const next = continuing ? wakeTime(result.next_check!, now) : null;
      for (const { claim, current, decision } of live) {
        const sensitive = current.tool_used || current.progress_private || mailBinding;
        const binding = mailBinding ?? (sensitive ? current.tool_binding : undefined);
        if (sensitive && (!binding || current.tool_binding !== binding || binding !== this.toolBinding?.(current)))
          throw new AppError(409, "Access changed during this turn. Check the connection before resuming.");
        const { status, message, progress } = decision;
        const state = status === "continue" ? "pending" : status === "done" ? "done" : "needs_attention";
        if (message) {
          const queued = enqueue(claim, message, binding ?? undefined);
          if (queued && typeof (queued as { then?: unknown }).then === "function") throw new Error("Scheduled outbox persistence must be synchronous.");
        }
        const attention = binding ? "Review this task in the original conversation." : message?.slice(0, 1024);
        this.db.prepare("UPDATE schedule_runs SET state='done',updated=? WHERE id=? AND state='running'").run(now, claim.run_id);
        this.db.prepare(`UPDATE schedules SET state=?,active_run=NULL,last_error=?,progress=?,progress_private=?,updated=?
          WHERE id=?`).run(state, state === "needs_attention" ? attention ?? null : null, progress ?? current.progress,
            progress === null ? current.progress_private : Number(!!binding), now, current.id);
      }
      if (next !== null) this.arm(live[0].current.agent_id, next);
      return true;
    });
  }

  fail(claim: ScheduleClaim, message = "This scheduled operation did not complete. Review it before resuming."): boolean {
    return transaction(this.db, () => {
      const current = this.leased(claim);
      if (!current) return false;
      const error = required(message, "Schedule error", 1024), now = this.now();
      this.db.prepare("UPDATE schedules SET state='needs_attention',active_run=NULL,last_error=?,updated=? WHERE id=?").run(error, now, current.id);
      this.db.prepare("UPDATE schedule_runs SET state='needs_attention',error=?,updated=? WHERE id=?").run(error, now, claim.run_id);
      return true;
    });
  }

  recoverInterrupted() {
    return transaction(this.db, () => {
      const now = this.now(), message = "The Agent task was interrupted. It was not rerun automatically. Ask to resume it.";
      this.db.prepare("UPDATE schedule_runs SET state='needs_attention',error=?,updated=? WHERE state='running'").run(message, now);
      this.db.prepare("UPDATE schedules SET state='needs_attention',active_run=NULL,last_error=?,updated=? WHERE state='running'").run(message, now);
      // No model call was submitted for a reservation that never became a running lease.
      for (const row of this.db.prepare("UPDATE schedules SET active_run=NULL WHERE state='pending' AND active_run IS NOT NULL RETURNING agent_id").all())
        if (this.nextWake(String(row.agent_id)) === null) this.arm(String(row.agent_id), now);
    });
  }
}
