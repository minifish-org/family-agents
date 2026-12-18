import { createHash } from "node:crypto";
import type { ThreadReply } from "./conversation.js";
import type { RuntimeReply } from "./runtime.js";
import type { Store } from "./store.js";
import { AppError, imageMimeType } from "./validation.js";

export function notice(store: Store, id: string, room: string, key: string, text: string, thread?: ThreadReply) {
  const txn = `notice-${createHash("sha256").update(`${id}:${key}`).digest("hex")}`;
  store.addOutbox(id, room, { text, ...thread }, txn);
}

export function replyPayloads(result: RuntimeReply) {
  const payloads: Record<string, unknown>[] = [];
  let attachmentBytes = 0, files = 0;
  if (result.text.trim()) payloads.push({ text: result.text, markdown: true });
  for (const file of result.attachments ?? []) {
    if (typeof file.mimeType !== "string" || typeof file.data !== "string"
      || !file.data.length || file.data.length > 11_184_812 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)
      || typeof file.name !== "string" || !file.name.trim() || file.name.length > 255 || file.name.trim() !== file.name
      || file.name.startsWith(".") || /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(file.name))
      throw new AppError(400, "The generated file cannot be delivered.");
    const bytes = Buffer.from(file.data, "base64");
    if (bytes.toString("base64") !== file.data || bytes.length > 8 * 1024 * 1024) throw new AppError(413, "Generated files must be no larger than 8 MiB.");
    attachmentBytes += bytes.length;
    if (attachmentBytes > 16 * 1024 * 1024) throw new AppError(413, "Reply attachments exceed the 16 MiB delivery limit.");
    const attachment = { data: file.data, mime_type: file.mimeType, filename: file.name };
    if (file.mimeType.startsWith("image/")) {
      if (imageMimeType(bytes) !== file.mimeType) throw new AppError(400, "The generated file is not a supported image.");
      payloads.push({ media: attachment });
      continue;
    }
    if (++files > 4) throw new AppError(413, "A reply can contain at most four files.");
    if (file.mimeType === "application/pdf") {
      if (!file.name.toLowerCase().endsWith(".pdf") || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) || !bytes.subarray(-2048).includes(Buffer.from("%%EOF")))
        throw new AppError(400, "The generated PDF cannot be delivered.");
    } else if (file.mimeType === "text/csv") {
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new AppError(400, "The generated CSV cannot be delivered."); }
      if (!file.name.toLowerCase().endsWith(".csv") || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text))
        throw new AppError(400, "The generated CSV cannot be delivered.");
    } else throw new AppError(400, "The generated file type is unsupported.");
    payloads.push({ file: attachment });
  }
  return payloads;
}
