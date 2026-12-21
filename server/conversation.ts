export type ThreadReply = { thread_root_id: string; reply_to_event_id: string };

export const unsupportedFile = "File attachments are not supported. Paste the text or send a screenshot as an image.";

export function threadReply(root: string | undefined, eventId: string): ThreadReply | undefined {
  return root ? { thread_root_id: root, reply_to_event_id: eventId } : undefined;
}

export function threadContext(body: unknown) {
  if (typeof body !== "string" || body.length > 4000 || !body.trim()) return;
  return body;
}

export type Route = {
  agent_id: string;
  room_id: string;
  homeserver: string;
  agent_matrix_id: string;
  owner_matrix_id: string;
};

/** Large immutable bodies stay in the inbox and outbox. The key is the event or transaction ID. */
export type FamilyMail = {
  agent: Route;
  matrix: Route;
  task: Record<string, never>;
  /** The latest conversation activity or a cooldown for a claimed trigger. */
  codex: { activityAt: number } | { cooldownFor: number };
};

export const cancelRequest = /^(?:cancel|stop|取消|停止|中止)(?:\s*(?:reply|response|processing|当前|本次|回答|回复|处理|生成))*[.!！。]?$/i;
