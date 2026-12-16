import { Parser } from "htmlparser2";
import type { GmailReader } from "./gmail.js";
import type { GmailCheckpoint, Schedule } from "./schedules.js";
import { AppError, required } from "./validation.js";

const overlap = 600_000;
const maxBatch = 40;
const day = 86_400_000;
const incomplete = () => new AppError(502, "Gmail returned incomplete mail results. Try again before relying on this check.");
const tooMany = () => new AppError(400, "Too many messages for a complete Gmail check. Narrow the Gmail query and resume the task.");
const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
type Part = {
  headers?: { name: string; value: string }[];
  mimeType?: string;
  filename?: string;
  body?: { attachmentId?: string; data?: string };
  parts?: Part[];
};

function header(part: Part, name: string) {
  if (!Array.isArray(part.headers)) return "";
  const value = part.headers.find((h) => typeof h?.name === "string" && h.name.toLowerCase() === name)?.value;
  return typeof value === "string" ? value : "";
}

function clean(text: string) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}

// Only text nodes are used. No document, embedded resources or URLs are opened.
function htmlText(html: string) {
  const hidden = new Set(["head", "style", "script", "template", "noscript", "svg"]);
  const blocks = new Set(["br", "p", "div", "li", "tr", "td", "blockquote", "hr", "h1", "h2", "h3"]);
  let skip = 0, text = "";
  new Parser({
    onopentag(name) {
      if (hidden.has(name)) skip++;
      if (!skip && blocks.has(name)) text += "\n";
    },
    onclosetag(name) {
      if (hidden.has(name)) skip--;
      if (!skip && blocks.has(name)) text += "\n";
    },
    ontext(value) { if (!skip) text += value; },
  }).end(html);
  return text.replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n");
}

function bodyText(part: Part, depth = 0): string {
  if (depth > 16 || !part || part.filename || part.body?.attachmentId ||
      /^attachment\b/i.test(header(part, "content-disposition").trim())) return "";
  const type = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
  if (Array.isArray(part.parts) && type.startsWith("multipart/")) {
    if (type === "multipart/alternative") {
      const plain = part.parts.find((part) => part?.mimeType === "text/plain");
      if (plain) {
        const text = bodyText(plain, depth + 1);
        if (text) return text;
      }
      return part.parts.map((child) => bodyText(child, depth + 1)).find(Boolean) ?? "";
    }
    return part.parts.map((child) => bodyText(child, depth + 1)).filter(Boolean).join("\n");
  }
  const data = part.body?.data;
  if ((type !== "text/plain" && type !== "text/html") || !data) return "";
  if (typeof data !== "string" || !/^[\w-]+={0,2}$/.test(data)) throw incomplete();
  const bytes = Buffer.from(data, "base64url");
  const charset = /charset=["']?([^"' ;]+)/i.exec(header(part, "content-type"))?.[1];
  let text: string;
  try { text = new TextDecoder(charset).decode(bytes); }
  catch { text = bytes.toString("utf8"); }
  return clean(type === "text/html" ? htmlText(text) : text);
}

async function list(read: GmailReader, query: string, limit: number, complete: boolean) {
  const ids = new Set<string>(), pages = new Set<string>();
  const params = new URLSearchParams({ q: query, maxResults: String(Math.min(100, limit)), fields: "messages(id),nextPageToken,resultSizeEstimate" });
  for (;;) {
    const page = await read(null, params);
    const entries = page.messages === undefined && page.resultSizeEstimate === 0 ? [] : page.messages;
    if (!Array.isArray(entries) || (!entries.length && page.resultSizeEstimate !== undefined && page.resultSizeEstimate !== 0))
      throw incomplete();
    for (const entry of entries) {
      if (!validId(entry?.id)) throw incomplete();
      ids.add(entry.id);
      if (ids.size > limit && complete) throw tooMany();
    }
    const token = page.nextPageToken;
    if (token === undefined) return { ids: [...ids].slice(0, limit), more: ids.size > limit };
    if (typeof token !== "string" || !token || token.length > 4096 || pages.has(token)) throw incomplete();
    if (!complete && ids.size >= limit) return { ids: [...ids].slice(0, limit), more: true };
    if (pages.size >= 9) throw tooMany();
    pages.add(token);
    params.set("pageToken", token);
  }
}

async function message(read: GmailReader, id: string, full = false) {
  // Partial responses omit bodies and attachments entirely for searches and background checks.
  const params = new URLSearchParams({ format: "full", fields: "id,internalDate,snippet," + (full ? "payload" : "payload(headers)") });
  const data = await read(id, params);
  const part = data.payload as Part;
  const stamp = Number(data.internalDate);
  if (data.id !== id || typeof data.internalDate !== "string" || !/^\d+$/.test(data.internalDate) || !Number.isSafeInteger(stamp) ||
      stamp < 0 || stamp > 8.64e15 || !Array.isArray(part?.headers) || typeof data.snippet !== "string") throw incomplete();
  const summary = {
    id, received: new Date(stamp).toISOString(),
    from: clean(header(part, "from")).slice(0, 256), subject: clean(header(part, "subject")).slice(0, 320),
    snippet: clean(data.snippet).slice(0, 400),
  };
  if (!full) return summary;
  const text = bodyText(part);
  return { ...summary, text: text.slice(0, 16_000), truncated: text.length > 16_000,
    ...(!text && { note: "No inline text available. Attachments are excluded." }) };
}

async function summaries(read: GmailReader, ids: string[]) {
  const messages = [];
  for (let i = 0; i < ids.length; i += 4) {
    // Do not release the Agent slot with other requests still in flight after a partial failure.
    const batch = await Promise.allSettled(ids.slice(i, i + 4).map((id) => message(read, id)));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      messages.push(result.value);
    }
  }
  return messages;
}

export async function gmailLookup(read: GmailReader, name: "gmail_search" | "gmail_read", args: Record<string, unknown>) {
  if (name === "gmail_read") {
    if (!validId(args.message_id)) throw new AppError(400, "Use a message ID from Gmail search.");
    return { untrusted_email: await message(read, args.message_id, true) };
  }
  const query = required(args.query, "Gmail query", 512);
  const limit = args.limit === undefined ? 5 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10)
    throw new AppError(400, "Request between 1 and 10 Gmail search results.");
  const { ids, more } = await list(read, query, limit, false);
  return { untrusted_email: await summaries(read, ids), more };
}

/** Revisit the boundary for late indexing. Keep only IDs that can appear in the next overlap. */
export async function checkGmail(read: GmailReader, task: Schedule, checkedAt: number) {
  const { query, checkpoint } = task.gmail!;
  const start = task.schedule === "interval" ? task.created : Math.min(task.created, checkedAt - day);
  const since = checkpoint ? Math.max(start, checkpoint.checkedAt - overlap) : start;
  const after = Math.max(0, Math.floor(since / 1000) - 1), before = Math.floor(checkedAt / 1000) + 1;
  const { ids } = await list(read, `after:${after} before:${before} (${query})`, 500, true);
  const previous = checkpoint?.seen ?? {};
  const fresh = ids.filter((id) => !Object.hasOwn(previous, id));
  if (fresh.length > maxBatch) throw tooMany();
  const mail = (await summaries(read, fresh)).filter(({ received }) => {
    const time = Date.parse(received);
    return time >= since && time <= checkedAt;
  });
  const seen = Object.fromEntries([
    ...Object.entries(previous), ...mail.map(({ id, received }) => [id, Date.parse(received)] as const),
  ].filter(([, time]) => time >= checkedAt - overlap));
  const next: GmailCheckpoint = { checkedAt, seen };
  return { mail: mail.map(({ id, ...summary }) => summary), checkpoint: next };
}
