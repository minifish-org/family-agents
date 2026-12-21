/** Application-facing runtime behavior. Native SDK/protocol objects stay in adapters. */
export interface RuntimeDefaults {
  model: string;
  thinking_level: string;
}
export interface RuntimeAgent {
  id: string;
  /** An application-derived Matrix thread key. An absent key selects the Agent's main session. */
  conversationId?: string;
  /** Earlier root text supplied as background for a new conversation's first turn. */
  initialContext?: string;
  /** Latest visible Agent preferences for this turn, including an explicit clear. */
  instructions?: string;
  /** Present only for a scheduled model check. */
  taskSource?: "web" | "owner";
  tools?: RuntimeTools;
}
export interface RuntimeToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface RuntimeToolResult {
  text: string;
}
/** The application captures owner, room and message identity in this per-run closure. */
export interface RuntimeTools {
  /** The trusted adapter has exposed external content during this turn. */
  onRetrieval?(): void;
  definitions: RuntimeToolDefinition[];
  execute(name: string, args: unknown, context: { callId: string; signal: AbortSignal }): Promise<RuntimeToolResult>;
}
export interface RuntimeAttachment {
  data: string;
  mimeType: string;
  name: string;
}
export type MediaInput = Pick<RuntimeAttachment, "data" | "mimeType">;
export interface RuntimeReply {
  text: string;
  attachments?: RuntimeAttachment[];
}
export interface RuntimeModel {
  id: string;
  name: string;
  thinking_levels: readonly string[];
  input_modalities: readonly string[];
  available: boolean;
}
/** A live, read-only view. Missing values are distinct from zero and an empty summary. */
export interface RuntimeMemory {
  consolidated_sessions: number | null;
  summary: { title: string; text: string }[] | null;
}
/** One live, audio-only WebRTC negotiation. Never persist either description. */
export interface RuntimeCall {
  id: string;
  name: string;
  offer: string;
  signal: AbortSignal;
  answer(sdp: string): Promise<void>;
}
export interface AgentRuntime {
  initialize(): Promise<void>;
  validate(defaults: RuntimeDefaults): Promise<void>;
  models(): Promise<RuntimeModel[]>;
  selection(defaults: RuntimeDefaults): Promise<{
    thinking_level: string;
    thinking_levels: readonly string[];
  }>;
  initializeAgent(agent: RuntimeAgent, defaults: RuntimeDefaults): Promise<void>;
  memory(id: string): Promise<RuntimeMemory>;
  triggerMemory(id: string, defaults: RuntimeDefaults, signal: AbortSignal): Promise<void>;
  run(agent: RuntimeAgent, defaults: RuntimeDefaults, text: string, media?: MediaInput[]): Promise<RuntimeReply>;
  call(agent: RuntimeAgent, defaults: RuntimeDefaults, call: RuntimeCall): Promise<void>;
  stopAgent(id: string): Promise<void>;
  /** Release active sessions/processes while preserving credentials and conversation data. */
  deactivate(): Promise<void>;
  close(): Promise<void>;
  sanitizeError(error: unknown): string;
}
