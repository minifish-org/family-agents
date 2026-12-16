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
export type Image = { data: string; mime_type: string };
export function image(value: unknown): Image | null {
  if (value == null) return null;
  const v = value as Image;
  if (
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
      v.mime_type,
    ) ||
    typeof v.data !== "string" ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(v.data) ||
    !v.data.length ||
    v.data.length > 11_184_812
  )
    throw new AppError(
      400,
      "Upload a PNG, JPEG, WebP, or GIF image up to 8 MiB.",
    );
  return { data: v.data, mime_type: v.mime_type };
}
