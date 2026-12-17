import { threadContext, threadReply, type ThreadReply } from "./conversation.js";
import type { FamilyAgents } from "./family.js";
import type { RuntimeReply } from "./runtime.js";
import { scheduleReceipt, type DueTask, type GmailCheckpoint, type ScheduleClaim, type ScheduleRequest,
  type ScheduleScope, type TaskInput, type TaskUpdate } from "./schedules.js";
import type { Store } from "./store.js";
import { AppError } from "./validation.js";
import { readTaskResult } from "./task-execution.js";

export type ScheduledDelivery = ScheduleScope & { id: string; version?: number };
export type TaskRun = Readonly<{
  claim: ScheduleClaim; thread?: ThreadReply; initialContext?: string;
}>;
export type GmailResult = { checkpoint: GmailCheckpoint; empty: boolean };
type OwnerCommand = { scope: ScheduleScope } & (
  | { type: "create"; input: TaskInput; request: ScheduleRequest }
  | { type: "list" }
  | { type: "update"; id: string; version: number; changes: TaskUpdate }
  | { type: "cancel"; id: string; version: number }
);
type Receipt = ReturnType<typeof scheduleReceipt> & { saved?: boolean; cancelled?: boolean };
type Wake = { type: "wake"; job: DueTask };
export type GmailLifecycle =
  | { type: "gmailDisconnected"; agentId: string; binding: string }
  | { type: "gmailReconnected"; agentId: string; previous: string; binding: string };
type Lifecycle = GmailLifecycle | { type: "retireAgent"; agentId: string };
type Query =
  | { type: "active"; claim: ScheduleClaim }
  | { type: "deliverable"; task: ScheduledDelivery; route: ScheduleScope };
type Outcome =
  | { type: "ineligible"; job: DueTask }
  | { type: "retry"; task: TaskRun }
  | { type: "completed"; task: TaskRun; reply?: RuntimeReply; gmail?: GmailResult }
  | { type: "failed"; task: TaskRun; message: string; notify: boolean };

/** One logical actor per task ID. Only the schedule and occurrence rows survive between messages. */
export class TaskActor {
  private readonly active = new Set<number>();
  constructor(private store: Store) {}
  private get schedules() { return this.store.schedules; }

  async poll(family: FamilyAgents) {
    const { store } = this;
    if (family.paused || !family.matrix.ready) return;
    const work: Promise<unknown>[] = [];
    for (const job of this.schedules.due()) {
      if (this.active.has(job.wake.seq) || !family.matrix.connected(job.agent_id) || !store.current(job)) continue;
      if (job.action === "agent" && !store.settings().model) continue;
      this.active.add(job.wake.seq);
      const operation = job.action === "message"
        ? store.host.track(this.fixed(job, family))
        : family.send(job.agent_id, { type: "check", job });
      work.push(operation.finally(() => this.active.delete(job.wake.seq)));
    }
    await Promise.allSettled(work);
  }

  /** A fixed message never occupies an Agent model slot, including during room validation. */
  private async fixed(job: DueTask, family: FamilyAgents) {
    try { await family.matrix.validate(job); }
    catch { return; }
    if (family.paused || !family.matrix.connected(job.agent_id) || !this.store.current(job)) return;
    const task = this.receive({ type: "wake", job });
    if (!task) return;
    try {
      await family.matrix.validate(job);
      if (family.paused || !family.matrix.connected(job.agent_id) || !this.store.current(job))
        return void this.receive({ type: "retry", task });
      this.receive({ type: "completed", task });
    } catch {
      this.receive({ type: "retry", task });
      return;
    }
    await family.matrix.flush(job.agent_id);
  }

  receive(message: OwnerCommand, requireWeb?: () => void): Receipt | Receipt[];
  receive(message: Wake): TaskRun | undefined;
  receive(message: Lifecycle): void;
  receive(message: Outcome | Query): boolean;
  receive(message: OwnerCommand | Wake | Outcome | Lifecycle | Query, requireWeb?: () => void):
    Receipt | Receipt[] | TaskRun | boolean | void {
    if ("scope" in message && !this.store.current(message.scope)) {
      if (message.type === "list") return [];
      throw new AppError(404, "That task was not found in this conversation.");
    }
    switch (message.type) {
      case "retireAgent": return void this.schedules.cancelAgent(message.agentId);
      case "gmailDisconnected": return void this.schedules.cancelAgent(message.agentId, message.binding);
      case "gmailReconnected": return this.schedules.reconnectGmail(message.agentId, message.previous, message.binding);
      case "active": return this.store.current(message.claim.schedule) && this.schedules.isLeased(message.claim);
      case "deliverable": {
        const { task, route } = message;
        if (task.agent_id !== route.agent_id || task.room_id !== route.room_id || !this.store.current(task)) return false;
        const current = this.schedules.get(task, task.id);
        return !!current && current.state !== "cancelled" && current.version === (task.version ?? 1);
      }
      case "list": return this.schedules.list(message.scope).map(scheduleReceipt);
      case "create": {
        const saved = this.schedules.create(message.scope, message.input, message.request, requireWeb);
        return { saved: true, ...scheduleReceipt(saved) };
      }
      case "update": {
        const saved = this.schedules.update(message.scope, message.id, message.version, message.changes, requireWeb);
        return { saved: true, ...scheduleReceipt(saved) };
      }
      case "cancel": {
        const task = this.schedules.cancel(message.scope, message.id, message.version);
        if (!task) throw new AppError(404, "That task was not found in this conversation.");
        return { cancelled: task.state === "cancelled", ...scheduleReceipt(task) };
      }
    }
    if (message.type === "ineligible") {
      const { job } = message;
      if (!this.store.current(job)) return false;
      // A late validation failure cannot consume the wake for an edited or reissued task.
      return this.store.host.receive(job.wake, () => this.schedules.hold(job, job.id,
        "This conversation is no longer an eligible owner direct message.", job.version)) ?? false;
    }
    if (message.type === "wake") return this.store.transaction(() => {
      const { job } = message;
      if (!this.store.current(job)) return;
      const claim = this.schedules.claim(job.id, job, job.version, job.wake);
      if (!claim) return;
      // Resolve the original owner event, even if a later edit came from another thread.
      const source = this.store.threadSource(job, claim.source_event_id);
      const thread = threadReply(typeof source?.root === "string" ? source.root : undefined, claim.source_event_id);
      return { claim, thread, initialContext: thread ? threadContext(source?.body) : undefined };
    });

    const { claim, thread } = message.task;
    if (message.type === "retry") return this.schedules.returnReminder(claim);
    const { id, version, agent_id, homeserver, room_id, agent_matrix_id, owner_matrix_id, action } = claim.schedule;
    const schedule_scope = { id, version, agent_id, homeserver, room_id, agent_matrix_id, owner_matrix_id };
    const binding = message.type === "completed" && claim.schedule.gmail?.binding;
    const enqueue = (txn: string, text: string) => this.store.addOutbox(agent_id, room_id,
      { text, markdown: action !== "message", ...thread, schedule_scope, ...(binding && { gmail_binding: binding }) }, `${txn}-0`);
    if (message.type === "completed") {
      const gmail = message.gmail;
      const result = gmail?.empty ? { status: "done" as const, message: null, progress: null, next_check: null }
        : message.reply && readTaskResult(claim.schedule, message.reply);
      return this.schedules.complete(claim, enqueue, result, gmail?.checkpoint);
    }

    return this.store.transaction(() => {
      if (!this.schedules.fail(claim, message.message)) return false;
      if (message.notify) enqueue(claim.txn_id, `Task ${id} paused. ${message.message}`);
      return true;
    });
  }
}
