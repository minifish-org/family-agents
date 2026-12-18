import { threadContext, threadReply, type ThreadReply } from "./conversation.js";
import type { FamilyAgents } from "./family.js";
import { scheduleReceipt, type DueTask, type ScheduleClaim, type ScheduleRequest,
  type ScheduleScope, type TaskInput, type TaskUpdate } from "./schedules.js";
import type { Store } from "./store.js";
import { AppError } from "./validation.js";
import type { TaskResult } from "./task-execution.js";

export type ScheduledDelivery = ScheduleScope & { id: string; version?: number };
export type TaskRun = Readonly<{
  claim: ScheduleClaim; thread?: ThreadReply; initialContext?: string;
}>;
type OwnerCommand = { scope: ScheduleScope } & (
  | { type: "create"; input: TaskInput; request: ScheduleRequest }
  | { type: "list" }
  | { type: "update"; id: string; version: number; changes: TaskUpdate }
  | { type: "cancel"; id: string; version: number }
);
type Receipt = ReturnType<typeof scheduleReceipt> & { saved?: boolean; cancelled?: boolean };
type Wake = { type: "wake"; job: DueTask };
export type ToolAccessChange =
  | { type: "grantDisconnected"; agentId: string; binding: string }
  | { type: "grantReconnected"; agentId: string; previous: string; binding: string };
type Lifecycle = ToolAccessChange | { type: "retireAgent"; agentId: string };
type Operation =
  | { type: "active"; claim: ScheduleClaim }
  | { type: "useTool"; claim: ScheduleClaim; binding: string }
  | { type: "deliverable"; task: ScheduledDelivery; route: ScheduleScope };
type Outcome =
  | { type: "ineligible"; job: DueTask }
  | { type: "completed"; task: TaskRun; result: TaskResult }
  | { type: "failed"; task: TaskRun; message: string; notify: boolean };

/** One logical actor per task ID. Only the schedule and occurrence rows survive between messages. */
export class TaskActor {
  private readonly active = new Set<number>();
  constructor(private store: Store) {}
  private get schedules() { return this.store.schedules; }

  async poll(family: FamilyAgents) {
    const { store } = this;
    if (family.paused || !family.matrix.ready || !store.settings().model) return;
    const work: Promise<unknown>[] = [];
    for (const job of this.schedules.due()) {
      if (this.active.has(job.wake.seq) || !family.matrix.connected(job.agent_id) || !store.current(job)) continue;
      this.active.add(job.wake.seq);
      const operation = family.send(job.agent_id, { type: "check", job });
      work.push(operation.finally(() => this.active.delete(job.wake.seq)));
    }
    await Promise.allSettled(work);
  }

  receive(message: OwnerCommand, requireWeb?: () => void): Receipt | Receipt[];
  receive(message: Wake): TaskRun | undefined;
  receive(message: Lifecycle): void;
  receive(message: Outcome | Operation): boolean;
  receive(message: OwnerCommand | Wake | Outcome | Lifecycle | Operation, requireWeb?: () => void):
    Receipt | Receipt[] | TaskRun | boolean | void {
    if ("scope" in message && !this.store.current(message.scope)) {
      if (message.type === "list") return [];
      throw new AppError(404, "That task was not found in this conversation.");
    }
    switch (message.type) {
      case "retireAgent": return void this.schedules.cancelAgent(message.agentId);
      case "grantDisconnected": return void this.schedules.cancelAgent(message.agentId, message.binding);
      case "grantReconnected": return this.schedules.reconnect(message.agentId, message.previous, message.binding);
      case "useTool": return this.store.current(message.claim.schedule) && this.schedules.useTool(message.claim, message.binding);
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
    const { id, version, agent_id, homeserver, room_id, agent_matrix_id, owner_matrix_id } = claim.schedule;
    const schedule_scope = { id, version, agent_id, homeserver, room_id, agent_matrix_id, owner_matrix_id };
    const enqueue = (txn: string, text: string, binding?: string) => this.store.addOutbox(agent_id, room_id,
      { text, markdown: true, ...thread, schedule_scope, ...(binding && { gmail_binding: binding }) }, `${txn}-0`);
    if (message.type === "completed") return this.schedules.complete(claim, enqueue, message.result);

    return this.store.transaction(() => {
      if (!this.schedules.fail(claim, message.message)) return false;
      if (message.notify) enqueue(claim.txn_id, `Task ${id} paused. ${message.message}`);
      return true;
    });
  }
}
