export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function required(value: unknown, name: string, max = 65536): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new AppError(400, `${name} is required (maximum ${max} characters).`);
  return value.trim();
}
export function password(value: unknown): string {
  if (typeof value !== "string" || !value.length || value.length > 4096)
    throw new AppError(400, "Password is required (maximum 4096 characters).");
  return value;
}
export function matrixId(value: unknown): string {
  const id = required(value, "Matrix ID", 255);
  if (!/^@[^\s:]+:[^\s/#?]+$/.test(id))
    throw new AppError(400, "Use a full Matrix ID, such as @name:example.org.");
  return id;
}
export function imageMimeType(bytes: Buffer) {
  return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
    : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? "image/jpeg"
    : ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii")) ? "image/gif"
    : bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP" ? "image/webp" : undefined;
}
export type MessageMedia = { data: string; mime_type: string; voice?: boolean };
export const unsupportedAudio = "Send an encrypted voice message up to 8 MiB in Ogg, WebM, M4A, MP3 or WAV format, or send text.";

function validMediaData(data: unknown) {
  return typeof data === "string" && data.length > 0 && data.length <= 11_184_812 && data.length % 4 === 0
    && /^[A-Za-z0-9+/]+={0,2}$/.test(data) && Buffer.byteLength(data, "base64") <= 8 * 1024 * 1024;
}

export function image(value: unknown): MessageMedia | null {
  if (value == null) return null;
  const v = value as MessageMedia;
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(v.mime_type) || !validMediaData(v.data))
    throw new AppError(400, "Upload a PNG, JPEG, WebP, or GIF image up to 8 MiB.");
  return { data: v.data, mime_type: v.mime_type };
}

export function validateMessageMedia(value: unknown) {
  const media = value as MessageMedia;
  if (typeof media?.mime_type === "string" && media.mime_type.startsWith("audio/")) {
    if (!["audio/ogg", "audio/webm", "audio/mp4", "audio/mpeg", "audio/wav"].includes(media.mime_type)
      || !validMediaData(media.data)) throw new AppError(400, unsupportedAudio);
  } else image(value);
}
