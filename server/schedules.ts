import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TaskResult } from "./task-execution.js";
import { AppError, required } from "./validation.js";

import { ActorHost, transaction, type Delivery } from "./actor-host.js";
import type { FamilyMail, Route } from "./conversation.js";

export const familyTimeZone = () => process.env.FAMILY_TIME_ZONE || "Asia/Singapore";
export type ScheduleScope = Route;
export type ScheduleIdentity = Omit<ScheduleScope, "room_id">;
export type ScheduleState = "pending" | "running" | "needs_attention" | "done" | "cancelled";
export type TaskTiming = "once" | "daily" | "adaptive" | "interval";
export type TaskAction = "message" | "agent";
export type TaskSource = "web" | "owner" | "gmail";
export const defaultMailInterval = 10;
export type GmailCheckpoint = { checkedAt: number; seen: Record<string, number> };
export type GmailTask = { binding: string; query: string; checkpoint?: GmailCheckpoint };
export type TaskInput = {
  schedule: TaskTiming;
  action: TaskAction;
  text: string;
  source?: TaskSource;
  gmail_query?: string;
  interval_minutes?: number;
  time_zone?: string;
  time?: string;
  at?: string;
  delay_seconds?: number;
  completion_criteria?: string;
};
export type TaskUpdate = Partial<TaskInput> & { complete?: boolean; owner_update?: string };
export type DueTask = Schedule & { wake: Delivery<FamilyMail, "task"> };
export type Schedule = ScheduleScope & {
  id: string;
  version: number;
  schedule: TaskTiming;
  action: TaskAction;
  source: TaskSource | null;
  gmail: GmailTask | null;
  interval_minutes: number | null;
  completion_criteria: string | null;
  progress: string | null;
  checks: number;
  unchanged: number;
  text: string;
  time_zone: string;
  time: string | null;
  next_run: number;
  next_run_local: string;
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
  gmailBinding?: (scope: ScheduleScope) => string | undefined;
};
type StoredSchedule = Omit<Schedule, "next_run_local" | "action" | "schedule" | "gmail"> & {
  gmail: string | null;
  kind: "reminder" | "briefing";
  source_event_id: string;
  call_id: string;
  request_hash: string;
};

const DAY = 86_400_000;
const YEAR = 365 * DAY;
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

function localDay(instant: number, zone: string) {
  const p = localParts(instant, zone);
  return Date.UTC(p.year, p.month - 1, p.day);
}

export function scheduleLocalTime(instant: number, zone: string) {
  const p = localParts(instant, zone), pad = (n: number) => String(n).padStart(2, "0");
  const seconds = new Date(instant).getUTCSeconds();
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}${seconds ? ":" + pad(seconds) : ""} ${zone}`;
}

/** Daily wall-clock occurrences are resolved locally, including DST gaps and folds. */
export function nextDailyTime(time: string, zoneInput: string, after: number, previousOccurrence?: number): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new AppError(400, "Use a daily time in HH:mm format.");
  if (!Number.isFinite(after)) throw new AppError(400, "The schedule time is invalid.");
  const zone = timeZone(zoneInput), [hour, minute] = time.split(":").map(Number);
  let firstDay = localDay(after, zone);
  if (previousOccurrence !== undefined) firstDay = Math.max(firstDay, localDay(previousOccurrence, zone) + DAY);
  for (let dayIndex = 0; dayIndex < 8; dayIndex++) {
    const day = firstDay + dayIndex * DAY, desired = day + (hour * 60 + minute) * 60_000;
    const offsets = new Set<number>();
    for (let sample = desired - 36 * 3_600_000; sample <= desired + 36 * 3_600_000; sample += 6 * 3_600_000) {
      const p = localParts(sample, zone);
      offsets.add(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - sample);
    }
    // A skipped time runs at the first valid minute afterward, once on that local day.
    for (let wall = desired; wall < day + DAY; wall += 60_000) {
      const expected = new Date(wall);
      const candidates = [...offsets].map((offset) => wall - offset).filter((candidate) => {
        const p = localParts(candidate, zone);
        return p.year === expected.getUTCFullYear() && p.month === expected.getUTCMonth() + 1 && p.day === expected.getUTCDate()
          && p.hour === expected.getUTCHours() && p.minute === expected.getUTCMinutes();
      });
      if (!candidates.length) continue;
      const future = candidates.filter((candidate) => candidate > after);
      if (future.length) return Math.min(...future);
      break;
    }
  }
  throw new AppError(400, "The next daily time could not be resolved. Choose another time zone or time.");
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
export function scheduleReceipt(task: Schedule) {
  const active = task.state === "pending" || task.state === "running";
  return {
    id: task.id, version: task.version, schedule: task.schedule, action: task.action,
    text: task.text, state: task.state, time_zone: task.time_zone,
    ...(task.source && { source: task.source }),
    ...(task.gmail && { gmail_query: task.gmail.query }),
    ...(task.interval_minutes && { interval_minutes: task.interval_minutes }),
    ...(task.gmail?.checkpoint && { last_checked: new Date(task.gmail.checkpoint.checkedAt).toISOString() }),
    ...(task.time && { time: task.time }),
    ...(active && { scheduled_for: new Date(task.next_run).toISOString(), local_time: task.next_run_local }),
    ...(task.completion_criteria && { completion_criteria: task.completion_criteria }),
    ...(task.progress && { progress: task.progress }),
    ...(task.last_error && { message: task.last_error }),
  };
}

function deadline(input: TaskUpdate, now: number) {
  if (input.at === undefined && input.delay_seconds === undefined)
    throw new AppError(400, "Ask the owner for a clock time or delay before saving this task.");
  if (input.at !== undefined && input.delay_seconds !== undefined)
    throw new AppError(400, "Choose exactly one date and time or delay in seconds.");
  if (input.delay_seconds !== undefined && !Number.isInteger(input.delay_seconds))
    throw new AppError(400, "Use a whole number of seconds.");
  const next = input.delay_seconds === undefined ? absoluteTime(input.at) : now + input.delay_seconds * 1000;
  if (next < now + 1000 || next > now + YEAR)
    throw new AppError(400, "Choose a time at least one second and at most 365 days from now.");
  return next;
}

/** The existing kind column selects execution only. The clock and criteria determine recurrence. */
function taskFields(input: TaskUpdate, now: number, defaultZone: string, binding: () => string | undefined, prior?: Schedule) {
  const schedule = input.schedule === undefined ? prior?.schedule : input.schedule;
  const action = input.action === undefined ? prior?.action : input.action;
  if (schedule !== "once" && schedule !== "daily" && schedule !== "adaptive" && schedule !== "interval")
    throw new AppError(400, "Choose once, daily, interval or adaptive scheduling.");
  if (action !== "message" && action !== "agent")
    throw new AppError(400, "Choose a fixed message or an Agent task.");
  if (action === "message" && (schedule === "adaptive" || input.source !== undefined))
    throw new AppError(400, "Fixed messages support once or daily timing without a lookup.");
  const source = action === "message" ? null : input.source === undefined ? prior?.source ?? "web" : input.source;
  if (action === "agent" && source !== "web" && source !== "owner" && source !== "gmail")
    throw new AppError(400, "Choose web, owner or Gmail as the task source.");
  if (source !== "gmail" && (schedule === "interval" || input.gmail_query !== undefined))
    throw new AppError(400, "Only Gmail checks use an interval or a Gmail query.");
  if (schedule !== "interval" && input.interval_minutes !== undefined)
    throw new AppError(400, "Use interval_minutes only with an interval schedule.");
  let gmail: string | null = null;
  if (source === "gmail") {
    if (schedule === "adaptive") throw new AppError(400, "Use once, daily or interval for Gmail checks.");
    const id = binding();
    if (!id || (prior?.gmail && prior.gmail.binding !== id))
      throw new AppError(403, "Connect Gmail for this Person and confirm this Agent in this conversation first.");
    const query = input.gmail_query === undefined ? prior?.gmail?.query ?? "in:inbox" : required(input.gmail_query, "Gmail query", 512);
    gmail = JSON.stringify({ binding: id, query, checkpoint: prior?.gmail?.checkpoint });
  }
  const text = required(input.text === undefined ? prior?.text : input.text, "Task instructions", 2048);
  const zone = timeZone(input.time_zone === undefined ? prior?.time_zone ?? defaultZone : input.time_zone);
  if (schedule !== "adaptive" && input.completion_criteria !== undefined)
    throw new AppError(400, "Only adaptive tasks have completion criteria.");
  const criteria = schedule === "adaptive"
    ? required(input.completion_criteria === undefined ? prior?.completion_criteria : input.completion_criteria, "Completion criteria", 1024)
    : null;
  const dated = input.at !== undefined || input.delay_seconds !== undefined;
  if (((schedule === "daily" || schedule === "interval") && dated) || (schedule !== "daily" && input.time !== undefined))
    throw new AppError(400, "Use time for daily tasks and at or delay_seconds for a single check.");
  const time = schedule === "daily" ? required(input.time === undefined ? prior?.time : input.time, "Daily time", 5) : null;
  const interval = schedule === "interval" ? (input.interval_minutes === undefined
    ? prior?.interval_minutes ?? defaultMailInterval : input.interval_minutes) : null;
  let next: number;
  if (schedule === "interval") {
    if (!interval || !Number.isInteger(interval) || interval < 1 || interval > 1440)
      throw new AppError(400, "Choose a Gmail interval from 1 to 1440 whole minutes.");
    next = prior?.state === "pending" && prior.interval_minutes === interval ? prior.next_run : now + interval * 60_000;
  } else if (time !== null) {
    next = prior?.state === "pending" && prior.time === time && prior.time_zone === zone
      ? prior.next_run : nextDailyTime(time, zone, now);
  } else if (prior && !dated && prior.schedule === schedule && prior.state === "pending") {
    next = prior.next_run;
  } else {
    next = deadline(input, now);
  }
  // Older databases constrain source to web or owner. The private Gmail column identifies a mail task.
  return { kind: action === "message" ? "reminder" : "briefing", text, source: gmail ? null : source,
    zone, time, next, criteria, gmail, interval };
}

/** Persistent task state, scoped mutations and occurrence leases. */
export class ScheduleStore {
  private readonly now: () => number;
  private readonly defaultTimeZone: string;
  private readonly maximum: number;
  private readonly host: ActorHost<FamilyMail>;
  private readonly gmailBinding: Options["gmailBinding"];

  constructor(private readonly db: DatabaseSync, options: Options = {}, host?: ActorHost<FamilyMail>) {
    this.now = options.now ?? Date.now;
    this.gmailBinding = options.gmailBinding;
    this.defaultTimeZone = timeZone(options.defaultTimeZone ?? "Asia/Singapore");
    this.maximum = options.maxActivePerAgent ?? 20;
    if (!Number.isInteger(this.maximum) || this.maximum < 1 || this.maximum > 100) throw new Error("Invalid schedule limit.");
    this.host = host ?? new ActorHost<FamilyMail>(db, this.now);
    transaction(db, () => {
      this.init();
      if (options.recover !== false) this.recoverInterrupted();
      // Backfill existing tasks in a pre-host database. Identical pending wakes are idempotent.
      if (db.prepare("PRAGMA user_version").get()!.user_version === 0) {
        const pending = db.prepare("SELECT id,version,next_run FROM schedules WHERE state='pending' ORDER BY next_run,id");
        for (const row of pending.iterate())
          this.host.sendAt("task", String(row.id), "wake", { version: Number(row.version) }, Number(row.next_run));
      }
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
      CREATE INDEX IF NOT EXISTS schedules_due ON schedules(state,next_run);
      CREATE TABLE IF NOT EXISTS schedule_runs(
      id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      occurrence_at INTEGER NOT NULL,txn_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL,
      error TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(schedule_id,occurrence_at));`);

    // Old reminders have no clock, old briefings have a daily clock and require live web results.
    const columns = new Set(this.db.prepare("PRAGMA table_info(schedules)").all().map((row) => row.name));
    for (const [name, definition] of Object.entries({
      version: "INTEGER NOT NULL DEFAULT 1",
      source: "TEXT CHECK(source IN ('web','owner'))",
      completion_criteria: "TEXT",
      progress: "TEXT",
      checks: "INTEGER NOT NULL DEFAULT 0",
      unchanged: "INTEGER NOT NULL DEFAULT 0",
      gmail: "TEXT",
      interval_minutes: "INTEGER CHECK(interval_minutes BETWEEN 1 AND 1440)",
    })) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE schedules ADD COLUMN ${name} ${definition}`);
    }
  }

  private arm(id: string, version: number, at: number) {
    this.host.stop("task", id);
    this.host.sendAt("task", id, "wake", { version }, at);
  }

  private record(row: unknown): Schedule | null {
    if (!row) return null;
    const value = row as StoredSchedule;
    const { source_event_id: _, call_id: __, request_hash: ___, kind, ...task } = value;
    return {
      ...task,
      action: kind === "reminder" ? "message" : "agent",
      source: kind === "reminder" ? null : task.gmail ? "gmail" : task.source ?? "web",
      gmail: task.gmail ? JSON.parse(task.gmail) : null,
      schedule: task.interval_minutes ? "interval" : task.completion_criteria ? "adaptive" : task.time ? "daily" : "once",
      next_run_local: scheduleLocalTime(task.next_run, task.time_zone),
    };
  }

  get(scope: ScheduleScope, id: string): Schedule | null {
    return this.record(this.db.prepare(`SELECT * FROM schedules WHERE id=? AND ${scopeWhere}`).get(id, ...scopeValues(scope)));
  }

  list(scope: ScheduleScope): Schedule[] {
    return this.db.prepare(`SELECT * FROM schedules WHERE ${scopeWhere} AND state IN ('pending','running','needs_attention') ORDER BY next_run,id`)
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
      const now = this.now(), fields = taskFields(input, now, this.defaultTimeZone, () => this.gmailBinding?.(scope));
      if (fields.source === "web") requireWeb?.();
      const active = this.db.prepare("SELECT count(*) AS count FROM schedules WHERE agent_id=? AND state IN ('pending','running','needs_attention')").get(values[0])!.count as number;
      if (active >= this.maximum) throw new AppError(400, `An Agent can have at most ${this.maximum} active tasks. Cancel one before adding another.`);
      const id = randomUUID();
      this.db.prepare(`INSERT INTO schedules(id,agent_id,room_id,homeserver,agent_matrix_id,owner_matrix_id,
        kind,text,time_zone,time,next_run,state,source_event_id,call_id,request_hash,created,updated,source,completion_criteria,gmail,interval_minutes)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?)`)
        .run(id, ...values, fields.kind, fields.text, fields.zone, fields.time, fields.next, event, call, hash, now, now,
          fields.source, fields.criteria, fields.gmail, fields.interval);
      this.arm(id, 1, fields.next);
      return this.get(scope, id)!;
    });
  }

  update(scope: ScheduleScope, id: string, version: number, input: TaskUpdate, requireWeb?: () => void): Schedule {
    return transaction(this.db, () => {
      const task = this.get(scope, required(id, "Task ID", 100));
      if (!task) throw new AppError(404, "That task was not found in this conversation.");
      if (task.version !== version || (task.state !== "pending" && task.state !== "needs_attention"))
        throw new AppError(409, "This task has changed or is running. List tasks before editing it.");
      const now = this.now();
      if (input.complete !== undefined) {
        if (input.complete !== true || task.schedule !== "adaptive" || Object.keys(input).length !== 1)
          throw new AppError(400, "Only use complete by itself when the owner confirms a follow-up is finished.");
        this.host.stop("task", task.id);
        this.db.prepare("UPDATE schedules SET state='done',version=version+1,last_error=NULL,updated=? WHERE id=?").run(now, task.id);
        return this.get(scope, id)!;
      }
      if (!Object.keys(input).length && !((task.schedule === "daily" || task.schedule === "interval") && task.state === "needs_attention"))
        throw new AppError(400, "Specify what the owner wants to change.");
      const fields = taskFields(input, now, this.defaultTimeZone, () => this.gmailBinding?.(scope), task);
      if (fields.source === "web") requireWeb?.();
      let progress = task.text === fields.text && task.completion_criteria === fields.criteria && task.source === fields.source
        ? task.progress : null;
      if (input.owner_update !== undefined) {
        if (!fields.criteria) throw new AppError(400, "Only adaptive tasks accept owner updates.");
        const note = required(input.owner_update, "Owner update", 1024);
        progress = [progress, "Owner update: " + note].filter(Boolean).join("\n").slice(-2048);
      }
      this.db.prepare(`UPDATE schedules SET kind=?,text=?,time_zone=?,time=?,next_run=?,source=?,completion_criteria=?,
        gmail=?,interval_minutes=?,progress=?,checks=0,unchanged=0,version=version+1,state='pending',last_error=NULL,updated=? WHERE id=?`)
        .run(fields.kind, fields.text, fields.zone, fields.time, fields.next, fields.source, fields.criteria,
          fields.gmail, fields.interval, progress, now, task.id);
      this.arm(task.id, task.version + 1, fields.next);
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
        this.host.stop("task", schedule.id);
        this.db.prepare("UPDATE schedules SET state='cancelled',version=version+1,active_run=NULL,last_error=NULL,updated=? WHERE id=?").run(this.now(), schedule.id);
        this.db.prepare("UPDATE schedule_runs SET state='cancelled',updated=? WHERE schedule_id=? AND state IN ('pending','running','needs_attention')").run(this.now(), schedule.id);
      }
      return this.get(scope, schedule.id);
    });
  }

  /** Preserve checkpoints for the same verified mailbox. Old wakes, leases and deliveries stay retired. */
  reconnectGmail(agentId: string, previous: string, binding: string) {
    const now = this.now();
    for (const task of this.db.prepare(`UPDATE schedules SET gmail=json_set(gmail,'$.binding',?),
        state='needs_attention',active_run=NULL,version=version+1,updated=?,last_error='Gmail reconnected. Ask to resume this check.'
        WHERE agent_id=? AND json_extract(gmail,'$.binding')=? AND state IN ('pending','running','needs_attention') RETURNING id`)
      .all(binding, now, agentId, previous)) {
      this.host.stop("task", String(task.id));
      this.db.prepare("UPDATE schedule_runs SET state='needs_attention',updated=? WHERE schedule_id=? AND state='running'")
        .run(now, task.id);
    }
  }

  /** Application lifecycle only. A Gmail disconnect retires just the selected grant's tasks. */
  cancelAgent(agentId: string, gmailBinding?: string): number {
    const id = required(agentId, "Agent ID", 256);
    return transaction(this.db, () => {
      const now = this.now();
      const binding = gmailBinding === undefined ? null : required(gmailBinding, "Gmail binding", 256);
      const retired = this.db.prepare(`UPDATE schedules SET state='cancelled',version=version+1,active_run=NULL,last_error=NULL,updated=?
        WHERE agent_id=? AND state IN ('pending','running','needs_attention')
        AND (? IS NULL OR json_extract(gmail,'$.binding')=?) RETURNING id`).all(now, id, binding, binding);
      for (const task of retired) {
        this.host.stop("task", String(task.id));
        this.db.prepare("UPDATE schedule_runs SET state='cancelled',updated=? WHERE schedule_id=? AND state IN ('pending','running','needs_attention')")
          .run(now, task.id);
      }
      return retired.length;
    });
  }

  due(limit?: number, identity?: ScheduleIdentity): DueTask[] {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new AppError(400, "The schedule batch limit is invalid.");
    const columns = identity ? scopeColumns.filter((key) => key !== "room_id") : [];
    const values = columns.map((key) => required(identity![key], "Schedule routing", 2048));
    const due: DueTask[] = [];
    const read = this.db.prepare(`SELECT * FROM schedules WHERE id=? AND version=? AND next_run=?
      AND state='pending' ${columns.map((key) => `AND ${key}=?`).join(" ")}`);
    for (const wake of this.host.ready("task")) {
      const job = this.record(read.get(wake.target, wake.message.version, wake.at, ...values));
      if (job) due.push({ ...job, wake });
      if (due.length === limit) break;
    }
    return due;
  }

  /** Invalid routing is terminal until the owner reviews or replaces the schedule. */
  hold(scope: ScheduleScope, id: string, message: string, version?: number): boolean {
    return transaction(this.db, () => {
      const schedule = this.get(scope, id);
      if (!schedule || schedule.state !== "pending" || (version !== undefined && version !== schedule.version)) return false;
      const error = required(message, "Schedule error", 1024);
      this.host.stop("task", id);
      this.db.prepare("UPDATE schedules SET state='needs_attention',last_error=?,updated=? WHERE id=? AND state='pending'")
        .run(error, this.now(), schedule.id);
      return true;
    });
  }

  claim(id: string, scope: ScheduleScope, version?: number, wake = this.host.ready("task", id, 1)[0]): ScheduleClaim | null {
    if (!wake || wake.target !== id || (version !== undefined && wake.message.version !== version)) return null;
    const schedule = this.get(scope, id), now = this.now();
    if (!schedule || schedule.state !== "pending" || schedule.next_run !== wake.at || schedule.version !== wake.message.version) return null;
    return this.host.receive(wake, () => {
      const occurrence = createHash("sha256").update(`${schedule.id}:${schedule.next_run}`).digest("hex"), txn = `schedule-${occurrence}`, run = randomUUID();
      const row = this.db.prepare(`INSERT INTO schedule_runs VALUES(?,?,?,?,'running',NULL,?,?)
        ON CONFLICT(schedule_id,occurrence_at) DO UPDATE SET id=excluded.id,state='running',error=NULL,updated=excluded.updated
        WHERE schedule_runs.state='pending' RETURNING txn_id`).get(run, schedule.id, schedule.next_run, txn, now, now);
      if (!row) {
        this.hold(scope, id, "This occurrence was already processed. Choose a new time.");
        return null;
      }
      this.db.prepare("UPDATE schedules SET state='running',active_run=?,last_error=NULL,updated=? WHERE id=? AND state='pending'").run(run, now, schedule.id);
      const source = this.db.prepare("SELECT source_event_id FROM schedules WHERE id=?").get(id)!;
      return { schedule: this.get(scope, id)!, source_event_id: source.source_event_id as string, run_id: run, txn_id: String(row.txn_id), occurrence_at: schedule.next_run };
    }) ?? null;
  }

  isLeased(claim: ScheduleClaim) { return !!this.leased(claim); }

  private leased(claim: ScheduleClaim) {
    const current = this.get(claim.schedule, claim.schedule.id);
    if (!current || current.state !== "running" || current.active_run !== claim.run_id
      || current.next_run !== claim.occurrence_at || current.version !== claim.schedule.version) return null;
    const run = this.db.prepare("SELECT txn_id FROM schedule_runs WHERE id=? AND schedule_id=? AND occurrence_at=? AND state='running'")
      .get(claim.run_id, current.id, claim.occurrence_at);
    return run?.txn_id === claim.txn_id ? current : null;
  }

  /** A reminder has no model execution to replay before its atomic outbox commit. */
  returnReminder(claim: ScheduleClaim): boolean {
    return transaction(this.db, () => {
      const current = this.leased(claim);
      if (current?.action !== "message") return false;
      const now = this.now();
      this.db.prepare("UPDATE schedule_runs SET state='pending',updated=? WHERE id=? AND state='running'").run(now, claim.run_id);
      this.db.prepare("UPDATE schedules SET state='pending',active_run=NULL,last_error=NULL,updated=? WHERE id=? AND active_run=?")
        .run(now, current.id, claim.run_id);
      this.arm(current.id, current.version, current.next_run);
      return true;
    });
  }

  /** The callback must synchronously persist outbox delivery using this stable transaction ID. */
  complete(claim: ScheduleClaim, enqueue: (txnId: string, message: string) => unknown, result?: TaskResult, checkpoint?: GmailCheckpoint): boolean {
    return transaction(this.db, () => {
      const current = this.leased(claim);
      if (!current) return false;
      const now = this.now();
      if (current.action === "agent" && !result) throw new AppError(400, "Missing task result.");
      if (current.gmail) {
        if (!checkpoint || current.gmail.binding !== this.gmailBinding?.(current) ||
            !Number.isSafeInteger(checkpoint.checkedAt) || checkpoint.checkedAt < (current.gmail.checkpoint?.checkedAt ?? current.created) ||
            checkpoint.checkedAt > now) throw new AppError(409, "This Gmail check could not be verified. Review Gmail access before resuming.");
        this.db.prepare("UPDATE schedules SET gmail=? WHERE id=?").run(JSON.stringify({ ...current.gmail, checkpoint }), current.id);
      }
      let state: ScheduleState = "done", next = current.next_run;
      let message = current.action === "message"
        ? `${now - claim.occurrence_at > 60_000 ? "Delayed reminder" : "Reminder"}: ${current.text}`
        : result!.message;
      let progress = current.progress, unchanged = current.unchanged, checks = current.checks;
      if (current.schedule === "adaptive" && result) {
        checks++;
        unchanged = !result.progress || result.progress === progress ? unchanged + 1 : 0;
        progress = result.progress ?? progress;
        if (result.status === "ask") state = "needs_attention";
        if (result.status === "continue") {
          const proposed = absoluteTime(result.next_check);
          // The prompt's clock is the start of this check. Allow for time spent searching.
          if (proposed <= now || proposed < current.updated + 3_600_000 || proposed > now + YEAR)
            throw new AppError(400, "The next follow-up must be between one hour and 365 days away.");
          if (unchanged >= 3 || checks >= 30) {
            state = "needs_attention";
            message = `Should I keep checking this task? ${current.text}
Please tell me when to check again, or ask me to stop.`;
          } else {
            state = "pending";
            next = proposed;
          }
        }
      } else if (current.interval_minutes) {
        state = "pending";
        const period = current.interval_minutes * 60_000;
        next = claim.occurrence_at + Math.max(1, Math.floor((now - claim.occurrence_at) / period) + 1) * period;
      } else if (current.time) {
        state = "pending";
        next = nextDailyTime(current.time, current.time_zone, now, claim.occurrence_at);
      }
      if (message) {
        const queued = enqueue(claim.txn_id, message);
        if (queued && typeof (queued as { then?: unknown }).then === "function") throw new Error("Scheduled outbox persistence must be synchronous.");
      }
      this.db.prepare("UPDATE schedule_runs SET state='done',updated=? WHERE id=? AND state='running'").run(now, claim.run_id);
      this.db.prepare(`UPDATE schedules SET state=?,next_run=?,active_run=NULL,last_error=?,progress=?,checks=?,unchanged=?,updated=?
        WHERE id=?`).run(state, next, state === "needs_attention" ? message?.slice(0, 1024) ?? null : null,
          progress, checks, unchanged, now, current.id);
      if (state === "pending") this.arm(current.id, current.version, next);
      return true;
    });
  }

  fail(claim: ScheduleClaim, message = "This scheduled operation did not complete. Review or cancel it before creating a replacement."): boolean {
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
      const now = this.now(), message = "The Agent task was interrupted. It was not rerun automatically. Ask to reschedule it.";
      const reminders = this.db.prepare("UPDATE schedule_runs SET state='pending',updated=? WHERE state='running' AND schedule_id IN (SELECT id FROM schedules WHERE kind='reminder' AND state='running')").run(now).changes;
      for (const row of this.db.prepare(`UPDATE schedules SET state='pending',active_run=NULL,last_error=NULL,updated=?
        WHERE kind='reminder' AND state='running' RETURNING id,version,next_run`).all(now))
        this.arm(String(row.id), Number(row.version), Number(row.next_run));
      const briefings = this.db.prepare("UPDATE schedule_runs SET state='needs_attention',error=?,updated=? WHERE state='running' AND schedule_id IN (SELECT id FROM schedules WHERE kind='briefing' AND state='running')").run(message, now).changes;
      this.db.prepare("UPDATE schedules SET state='needs_attention',active_run=NULL,last_error=?,updated=? WHERE kind='briefing' AND state='running'").run(message, now);
      return { reminders, briefings };
    });
  }
}
