/**
 * Files for tools: a fileInput ({content_base64}, {url}, {attachment_id}) ->
 * an attachment on the trip, always through the REST upload route. URL
 * fetches are public https only (no private hosts, no redirects), capped
 * while streaming and rate limited like uploads.
 */
import { INLINE_FILE_BYTES } from "../../../cli/lib/catalog.mjs";
import { MIME_TYPES, asciiHeader, coverImageType, encodeNote, mimeFor } from "../../../cli/lib/mime.mjs";
import { ApiError, readBodyBytes } from "../http";
import { enforceRateLimit } from "../rateLimit";
import type { Ctx } from "./operations";
import { defined, fileRef, type Bundle, type Row } from "./shared";

const MAX_FETCH_BYTES = 10_000_000;
const FETCH_TYPES = [...new Set(Object.values(MIME_TYPES))];
/** Longest base64 text that can decode to INLINE_FILE_BYTES. */
const MAX_BASE64_CHARS = Math.ceil(INLINE_FILE_BYTES / 3) * 4;

type Base64Codec = {
  fromBase64?: (text: string) => Uint8Array;
};

function privateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host.startsWith("[") || host.includes(":")) return true; // no IPv6 literals
  const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** Decodes content_base64, refusing anything over the inline cap before decoding it. */
function base64Bytes(value: string): Uint8Array {
  const text = /\s/.test(value) ? value.replace(/\s/g, "") : value;
  const tooLarge = () => new ApiError(413, "payload_too_large", "content_base64 is limited to 5 MB. Use url, or the CLI with a path.");
  if (text.length > MAX_BASE64_CHARS) throw tooLarge();
  let bytes: Uint8Array;
  try {
    const native = (Uint8Array as unknown as Base64Codec).fromBase64;
    if (native) {
      bytes = native(text);
    } else {
      const binary = atob(text);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    }
  } catch {
    throw new ApiError(400, "invalid_file", "content_base64 is not valid base64.");
  }
  if (bytes.byteLength > INLINE_FILE_BYTES) throw tooLarge();
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const native = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (native) return native.call(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function publicFileUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || privateHost(url.hostname) || (url.port && url.port !== "443")) {
    throw new ApiError(400, "invalid_url", "Only public https URLs can be fetched.");
  }
  return url;
}

async function fetchFile(ctx: Ctx, url: URL): Promise<{ bytes: Uint8Array; type: string }> {
  // Counted before any network work, like an upload.
  await enforceRateLimit(ctx.env, `upload-fetch:${ctx.user.id}`, 30, 60);
  let response: Response;
  try {
    response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { accept: FETCH_TYPES.join(", ") } });
  } catch {
    throw new ApiError(502, "fetch_failed", "That URL could not be fetched.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiError(502, "fetch_failed", `That URL answered ${response.status}${response.status >= 300 && response.status < 400 ? " (redirects are not followed)" : ""}.`);
  }
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!FETCH_TYPES.includes(type)) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiError(415, "unsupported_media", `Files of type ${type || "unknown"} are not accepted.`);
  }
  const bytes = await readBodyBytes(response, MAX_FETCH_BYTES).catch((error) => {
    if (error instanceof ApiError && error.status === 413) throw new ApiError(413, "payload_too_large", "That file is larger than 10 MB.");
    throw error;
  });
  return { bytes, type };
}

function coverImage(bytes: Uint8Array, declared?: string) {
  const contentType = coverImageType(bytes);
  if (!contentType || (declared && !declared.toLowerCase().startsWith("image/"))) {
    throw new ApiError(415, "unsupported_media", "Choose a JPEG, PNG, WebP, GIF or HEIC/HEIF cover image.");
  }
  return { bytes, contentType };
}

/** Validate the source now, defer network and storage reads until PATCH checks write access. */
export function prepareCover(ctx: Ctx, b: Bundle, file: Row) {
  if (ctx.dry && b.members.some(m => m.user_id === ctx.user.id && m.role === "viewer")) {
    throw new ApiError(403, "read_only", "You have view-only access to this trip.");
  }
  if (file.path) {
    if (ctx.dry) return; // CLI preflight sends a placeholder without a local path or bytes.
    throw new ApiError(400, "local_path", "A local cover path requires the Wanderer CLI or stdio MCP.");
  }
  if (file.attachment_id) {
    // Only publish an exact match on this trip. Never guess by a partial file name.
    const attachment = b.attachments.find(f => f.id === file.attachment_id);
    if (!attachment) throw new ApiError(404, "not_found", "That file was not found on this trip.");
    if (!attachment.mime_type?.startsWith("image/")) throw new ApiError(415, "unsupported_media", "Choose an image file.");
    return async () => {
      const object = await ctx.env.MEDIA.get(attachment.storage_path);
      if (!object) throw new ApiError(404, "not_found", "That image is no longer available.");
      if (object.size > MAX_FETCH_BYTES) throw new ApiError(413, "payload_too_large", "That image is larger than 10 MB.");
      return coverImage(new Uint8Array(await object.arrayBuffer()), attachment.mime_type);
    };
  }
  if (file.url) {
    const url = publicFileUrl(file.url);
    return async () => {
      const { bytes, type } = await fetchFile(ctx, url);
      return coverImage(bytes, type);
    };
  }
  const image = coverImage(base64Bytes(file.content_base64), file.mime_type);
  return async () => image;
}

interface FileLinks {
  kind?: string;
  reservation_id?: string | null;
  expense_id?: string | null;
  place_id?: string | null;
  note?: string;
  name?: string;
}

/** Turns a fileInput into an attachment on the trip, via the REST upload route. */
export async function uploadFile(ctx: Ctx, b: Bundle, file: Row, links: FileLinks): Promise<Row> {
  const sources = ["path", "content_base64", "url", "attachment_id"].filter((key) => file[key] !== undefined);
  if (sources.length !== 1) throw new ApiError(400, "invalid_file", "Give a file exactly one of path, content_base64, url or attachment_id.");
  const linkBody = defined({ kind: links.kind, reservation_id: links.reservation_id, expense_id: links.expense_id, place_id: links.place_id, note: links.note });

  if (file.attachment_id) {
    const existing = fileRef(b, String(file.attachment_id));
    if (!Object.keys(linkBody).length) return existing;
    return ctx.write("PATCH", `${ctx.base(b)}/attachments/${existing.id}`, linkBody);
  }
  if (file.path) {
    throw new ApiError(400, "local_path", "A local path only works through the wanderer CLI or `wanderer mcp`. Send content_base64 or url instead.");
  }
  let bytes: Uint8Array;
  let name = String(links.name ?? file.name ?? "");
  let type = file.mime_type as string | undefined;
  if (file.content_base64) {
    bytes = base64Bytes(String(file.content_base64));
    name ||= "file";
  } else {
    const url = publicFileUrl(file.url);
    try {
      name ||= decodeURIComponent(url.pathname.split("/").pop() || "") || "file";
    } catch {
      throw new ApiError(400, "invalid_url", "That URL's file name is not valid percent-encoding.");
    }
    if (ctx.dry) {
      bytes = new Uint8Array();
    } else {
      const fetched = await fetchFile(ctx, url);
      bytes = fetched.bytes;
      type ??= fetched.type;
    }
  }
  const headers = defined<Row>({
    "content-type": type || mimeFor(name),
    "x-file-name": asciiHeader(name),
    "x-kind": links.kind,
    "x-reservation-id": links.reservation_id ?? undefined,
    "x-expense-id": links.expense_id ?? undefined,
    "x-place-id": links.place_id ?? undefined,
    "x-note": links.note ? encodeNote(links.note) : undefined,
  }) as Record<string, string>;
  const path = `${ctx.base(b)}/attachments`;
  if (ctx.dry) {
    ctx.plan.push({ method: "POST", path, headers, body: `(${bytes.byteLength || "?"} bytes)` });
    return { id: "(dry-run)", name };
  }
  return ctx.request("POST", path, { raw: bytes, headers });
}

export async function uploadAll(ctx: Ctx, b: Bundle, list: Row[] | undefined, links: FileLinks): Promise<Row[]> {
  const out: Row[] = [];
  for (const file of list ?? []) out.push(await uploadFile(ctx, b, file, links));
  return out;
}
