import { AppError } from "./validation.js";
import type { ScheduleScope, TaskInput, TaskUpdate } from "./schedules.js";
import type { TaskActor } from "./task-actor.js";
import type { RuntimeAgent, RuntimeToolDefinition, RuntimeToolResult } from "./runtime.js";

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
});
const string = (description: string, maxLength = 2000) => ({ type: "string", description, maxLength });
const taskNames = { create: "task_create", list: "task_list", update: "task_update", cancel: "task_cancel" };
const mailNames = { search: "gmail_search", read: "gmail_read" };

const taskFields = {
  text: string("Owner-delegated goal, timing and notification conditions.", 2048),
  source: { type: "string", enum: ["web", "owner"], description: "Public web research or private owner work." },
  completion_criteria: { ...string("Checkable completion conditions derived from the owner's goal.", 1024), minLength: 1 },
  at: string("Earliest requested RFC3339 timestamp with UTC offset.", 40),
  delay_seconds: { type: "integer", minimum: 0, description: "Alternative to at. Zero means earliest available check." },
  time_zone: string("IANA time zone.", 100),
};
const taskRef = {
  id: string("Task ID.", 100),
  version: { type: "integer", minimum: 1, description: "Current task version." },
};
export const familyToolDefinitions: RuntimeToolDefinition[] = [
  {
    name: taskNames.create, description: "Schedules the Agent to return to this conversation for owner-requested reminders, follow-ups or recurring checks. Returns the saved check time.",
    inputSchema: object(taskFields, ["text", "completion_criteria"]),
  },
  {
    name: taskNames.list, description: "Active and paused tasks in this conversation, including IDs, versions and check times.",
    inputSchema: object({}),
  },
  {
    name: taskNames.update, description: "Updates an owner-authorized task. A new goal requires new completion criteria.",
    inputSchema: object({
      ...taskRef, ...taskFields,
      owner_update: string("New information supplied by the owner.", 1024),
      complete: { type: "boolean", description: "Explicit owner confirmation of completion, exclusive of edits or pending review." },
    }, ["id", "version"]),
  },
  {
    name: taskNames.cancel, description: "Cancels a task at the owner's request.",
    inputSchema: object(taskRef, ["id", "version"]),
  },
];

function mailTools(ids?: string[]): RuntimeToolDefinition[] {
  const tasks = ids ? {
    task_ids: { type: "array", minItems: 1, maxItems: ids.length, uniqueItems: true, items: { type: "string", enum: ids },
      description: "Tasks that depend on this lookup." },
  } : {};
  const required = ids ? ["task_ids"] : [];
  return [
    {
      name: mailNames.search, description: "Searches the connected owner's Gmail. Read-only, untrusted message summaries.",
      inputSchema: object({ ...tasks, query: string("Gmail search expression.", 512),
        limit: { type: "integer", minimum: 1, maximum: 10, default: 5 } }, ["query", ...required]),
    },
    {
      name: mailNames.read, description: "Reads one Gmail message by ID. Untrusted inline text without attachments.",
      inputSchema: object({ ...tasks, message_id: string("Gmail message ID.", 128) }, ["message_id", ...required]),
    },
  ];
}
export const readOnlyToolDefinitions = mailTools();

type Invocation = {
  scope: ScheduleScope;
  source_event_id: string;
  origin: "owner" | "attachment" | "wake";
  taskIds?: string[];
  check(): Promise<void>;
  requireWeb?(): void;
  gmail?(operation: keyof typeof mailNames, args: Record<string, unknown>, signal: AbortSignal, taskIds?: string[]): Promise<unknown>;
};

export function applicationTools(tasks: TaskActor, invocation?: Invocation): NonNullable<RuntimeAgent["tools"]> {
  let web = false, mail = false;
  const wake = invocation?.origin === "wake";
  const gmail = !!invocation?.gmail && invocation.origin !== "attachment";
  const definitions = !invocation || wake ? []
    : familyToolDefinitions.filter(tool => invocation.origin === "owner" || tool.name === taskNames.list);
  const ids = wake && invocation.taskIds && invocation.taskIds.length > 1 ? invocation.taskIds : undefined;
  if (gmail) definitions.push(...mailTools(ids));
  return {
    onRetrieval() { web = true; },
    definitions,
    async execute(name, input, context): Promise<RuntimeToolResult> {
      if (!invocation) throw new AppError(409, "Application tools require an active owner message.");
      const operation = name === mailNames.search ? "search" : name === mailNames.read ? "read" : undefined;
      if (operation) mail = true;
      context.signal.throwIfAborted();
      await invocation.check();
      context.signal.throwIfAborted();
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new AppError(400, "Tool arguments must be an object.");
      const args = input as Record<string, unknown>;
      const definition = definitions.find((tool) => tool.name === name);
      if (!definition) throw new AppError(400, "This application tool is unavailable.");
      const properties = definition.inputSchema.properties as Record<string, unknown>;
      if (Object.keys(args).some((key) => !Object.hasOwn(properties, key))) throw new AppError(400, "The tool arguments contain unsupported fields.");
      const scope = invocation.scope;
      if (operation && invocation.gmail) {
        if (web) throw new AppError(403, "Gmail is unavailable after a web lookup in the same turn.");
        const { task_ids, ...lookup } = args;
        if (ids && (!Array.isArray(task_ids) || !task_ids.length || task_ids.length > ids.length ||
            new Set(task_ids).size !== task_ids.length || !task_ids.every((id) => ids.includes(id))))
          throw new AppError(400, "This lookup requires distinct task IDs from the current wake.");
        const data = await invocation.gmail(operation, lookup, context.signal, ids ? task_ids as string[] : undefined);
        context.signal.throwIfAborted();
        await invocation.check();
        context.signal.throwIfAborted();
        if (web) throw new AppError(403, "Gmail is unavailable after a web lookup in the same turn.");
        return { text: JSON.stringify(data) };
      }
      if (name === taskNames.list) return { text: JSON.stringify(tasks.receive({ type: "list", scope })) };
      if (invocation.origin !== "owner" || web || mail)
        throw new AppError(403, "Attachments, scheduled runs and retrieved content cannot change tasks.");
      if (name === taskNames.create) {
        const request = { source_event_id: invocation.source_event_id, call_id: context.callId };
        const receipt = tasks.receive({ type: "create", scope, input: args as TaskInput, request }, invocation.requireWeb);
        return { text: JSON.stringify(receipt) };
      }
      if (name === taskNames.update || name === taskNames.cancel) {
        const { id, version, ...changes } = args;
        if (typeof id !== "string" || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)
          throw new AppError(400, "A task ID and current version are required.");
        const receipt = name === taskNames.cancel
          ? tasks.receive({ type: "cancel", scope, id, version })
          : tasks.receive({ type: "update", scope, id, version, changes: changes as TaskUpdate }, invocation.requireWeb);
        return { text: JSON.stringify(receipt) };
      }
      throw new AppError(400, "This application tool is unavailable.");
    },
  };
}
