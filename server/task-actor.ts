import { threadContext, threadReply } from "./conversation.js";
import type { FamilyAgents } from "./family.js";
import { scheduleReceipt, type AgentWake, type PendingTask, type ScheduleClaim, type ScheduleRequest,
  type ScheduleScope, type TaskInput, type TaskUpdate } from "./schedules.js";
import type { Store } from "./store.js";
import { AppError } from "./validation.js";
import type { WakeResult } from "./task-execution.js";

export type ScheduledDelivery = ScheduleScope & { id: string; version?: number };
export type TaskRun = Readonly<{
  claims: ScheduleClaim[]; root?: string; initialContext?: string;
}>;
type OwnerCommand = { scope: ScheduleScope } & (
  | { type: "create"; input: TaskInput; request: ScheduleRequest }
  | { type: "list" }
  | { type: "update"; id: string; version: number; changes: TaskUpdate }
  | { type: "cancel"; id: string; version: number }
);
type Receipt = ReturnType<typeof scheduleReceipt> & { saved?: boolean; cancelled?: boolean };
type Group = { tasks: PendingTask[]; root?: string; initialContext?: string };
type Pending = { type: "pending"; wake: AgentWake };
type Claim = { type: "claim"; wake: AgentWake; group: Group };
export type ToolAccessChange =
  | { type: "grantDisconnected"; agentId: string; binding: string }
  | { type: "grantReconnected"; agentId: string; previous: string; binding: string };
type Lifecycle = ToolAccessChange | { type: "retireAgent"; agentId: string }
  | { type: "release"; wake: AgentWake }
  | { type: "ineligible"; wake: AgentWake; group: Group };
type Operation =
  | { type: "active"; claim: ScheduleClaim }
  | { type: "useTool"; claims: ScheduleClaim[]; binding: string }
  | { type: "deliverable"; task: ScheduledDelivery; route: ScheduleScope };
type Outcome =
  | { type: "completed"; task: TaskRun; result: WakeResult; mailBinding?: string }
  | { type: "failed"; task: TaskRun; message: string; notify: boolean };

/** One durable wake per Agent. Each task keeps its own authorization, lease and delivery. */
export class TaskActor {
  private readonly active = new Set<string>();
  constructor(private store: Store) {}
  private get schedules() { return this.store.schedules; }

  async poll(family: FamilyAgents) {
    if (family.paused || !family.matrix.ready || !this.store.settings().model) return;
    const work: Promise<unknown>[] = [];
    for (const wake of this.schedules.due()) {
      const id = wake.target;
      if (this.active.has(id) || !family.matrix.connected(id)) continue;
      this.active.add(id);
      const operation = family.send(id, { type: "check", wake });
      work.push(operation.finally(() => this.active.delete(id)));
    }
    await Promise.allSettled(work);
  }

  receive(message: OwnerCommand, requireWeb?: () => void): Receipt | Receipt[];
  receive(message: Pending): Group[];
  receive(message: Claim): TaskRun | undefined;
  receive(message: Lifecycle): void;
  receive(message: Outcome | Operation): boolean;
  receive(message: OwnerCommand | Pending | Claim | Outcome | Lifecycle | Operation, requireWeb?: () => void):
    Receipt | Receipt[] | Group[] | TaskRun | boolean | void {
    if ("scope" in message && !this.store.current(message.scope)) {
      if (message.type === "list") return [];
      throw new AppError(404, "That task was not found in this conversation.");
    }
    switch (message.type) {
      case "retireAgent": return void this.schedules.cancelAgent(message.agentId);
      case "grantDisconnected": return void this.schedules.cancelAgent(message.agentId, message.binding);
      case "grantReconnected": return this.schedules.reconnect(message.agentId, message.previous, message.binding);
      case "pending": return this.groups(message.wake);
      case "release": return this.schedules.release(message.wake);
      case "ineligible": return this.schedules.hold(message.wake, message.group.tasks,
        "This conversation is no longer an eligible owner direct message.");
      case "claim": {
        const { tasks, root, initialContext } = message.group;
        if (!this.store.current(tasks[0])) return;
        const claims = this.schedules.claim(message.wake, tasks);
        return claims.length ? { claims, root, initialContext } : undefined;
      }
      case "useTool": return message.claims.every((claim) => this.store.current(claim.schedule))
        && this.schedules.useTool(message.claims, message.binding);
      case "active": return this.store.current(message.claim.schedule) && this.schedules.isLeased(message.claim);
      case "deliverable": {
        const { task, route } = message;
        if (task.agent_id !== route.agent_id || task.room_id !== route.room_id || !this.store.current(task)) return false;
        const current = this.schedules.get(task, task.id);
        return !!current && current.state !== "cancelled" && current.version === (task.version ?? 1);
      }
      case "list": {
        const wake = this.schedules.nextWake(message.scope.agent_id);
        return this.schedules.list(message.scope).map((task) => scheduleReceipt(task, wake));
      }
      case "create": {
        const saved = this.schedules.create(message.scope, message.input, message.request, requireWeb);
        return { saved: true, ...scheduleReceipt(saved, this.schedules.nextWake(saved.agent_id)) };
      }
      case "update": {
        const saved = this.schedules.update(message.scope, message.id, message.version, message.changes, requireWeb);
        return { saved: true, ...scheduleReceipt(saved, this.schedules.nextWake(saved.agent_id)) };
      }
      case "cancel": {
        const task = this.schedules.cancel(message.scope, message.id, message.version);
        if (!task) throw new AppError(404, "That task was not found in this conversation.");
        return { cancelled: task.state === "cancelled", ...scheduleReceipt(task, null) };
      }
    }

    const { claims, root } = message.task;
    const enqueue = (claim: ScheduleClaim, text: string, binding?: string) => {
      const { id, version, agent_id, homeserver, room_id, agent_matrix_id, owner_matrix_id } = claim.schedule;
      const schedule_scope = { id, version, agent_id, homeserver, room_id, agent_matrix_id, owner_matrix_id };
      this.store.addOutbox(agent_id, room_id, {
        text, markdown: true, ...threadReply(root, claim.source_event_id), schedule_scope, ...(binding && { gmail_binding: binding }),
      }, claim.txn_id + "-0");
    };
    if (message.type === "completed") return this.schedules.complete(claims, enqueue, message.result, message.mailBinding);

    return this.store.transaction(() => {
      const paused = claims.filter((claim) => this.schedules.fail(claim, message.message));
      if (message.notify && paused.length) {
        const subject = paused.length === 1 ? "Task " + paused[0].schedule.id : paused.length + " tasks";
        enqueue(paused[0], `${subject} paused. ${message.message}`);
      }
      return paused.length > 0;
    });
  }

  /** Never share a turn across Matrix conversations, web permissions or captured mailbox grants. */
  private groups(wake: AgentWake): Group[] {
    const groups = new Map<string, Group>();
    for (const task of this.schedules.pending(wake)) {
      if (!this.store.current(task)) continue;
      const source = this.store.threadSource(task, task.source_event_id);
      const root = typeof source?.root === "string" ? source.root : undefined;
      const key = JSON.stringify([task.room_id, root, task.source, task.tool_binding, task.verification_run_id !== null]);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { tasks: [], root, initialContext: root ? threadContext(source?.body) : undefined });
      group.tasks.push(task);
    }
    return [...groups.values()];
  }
}
