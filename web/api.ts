export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      response.status === 409
        ? "This item changed. Reload the latest version before saving. Your edits are still here."
        : (typeof value.error === "string"
            ? value.error
            : value.error?.message) ||
          value.message ||
          `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return value as T;
}
export function errorText(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}
