/** Shared HTTP primitives for the Wanderer Worker. */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Extra fields merged into the error body, e.g. `candidates` for an ambiguous name. */
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Swift renders UUIDs in uppercase while D1 stores the lowercase ids we
 * generate, and SQLite compares text case-sensitively. Normalize UUID-shaped
 * values so both spellings address the same row.
 */
export function normalizeId(value: string): string {
  return UUID_PATTERN.test(value) ? value.toLowerCase() : value;
}

/**
 * The path the router matches: empty segments dropped, so `/v1/me/`,
 * `//v1/me` and `/v1/me` are the same route. Every access rule that looks at
 * a path must look at this form.
 */
export function canonicalPath(pathname: string): string {
  return "/" + pathname.split("/").filter(Boolean).join("/");
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Browser origins of the Wanderer web app, used when WEB_ORIGINS is not set. */
export const DEFAULT_WEB_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "https://wanderer.yoinklabs.dev",
  "https://www.wanderer.yoinklabs.dev",
];

/** The WEB_ORIGINS list (comma separated). */
export function configuredOrigins(env: { WEB_ORIGINS?: string }): string[] {
  return (env.WEB_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
}

/** Where share and invite links point. */
export function shareBase(env: { APP_SHARE_BASE_URL?: string }): string {
  return env.APP_SHARE_BASE_URL ?? "https://api.yoinklabs.dev";
}

const tooLarge = () => new ApiError(413, "payload_too_large", "That request is too large.");

/**
 * Reads at most `limit` bytes of a request or response body. A declared
 * Content-Length over the limit is refused before anything is read, and the
 * body is read through its stream and cut off as soon as it passes the limit.
 */
export async function readBodyBytes(
  message: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  limit: number,
): Promise<Uint8Array> {
  const declared = Number(message.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();
  if (!message.body) return new Uint8Array();
  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * The one JSON body reader. `optional` treats an empty body as `{}`;
 * otherwise an empty body is a 400.
 */
export async function readJson<T = Record<string, unknown>>(
  request: Request,
  { limit = 1_000_000, optional = false }: { limit?: number; optional?: boolean } = {},
): Promise<T> {
  const text = new TextDecoder().decode(await readBodyBytes(request, limit));
  if (text.trim().length === 0) {
    if (optional) return {} as T;
    throw new ApiError(400, "empty_body", "A JSON body is required.");
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(400, "invalid_json", "The request body is not valid JSON.");
  }
}

export function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max) {
    throw new ApiError(400, "invalid_value", `"${field}" must be text up to ${max} characters.`);
  }
  return value;
}
