/**
 * Device-code login and wnd_ tokens for the CLI, MCP clients and bots.
 *
 * Mirrors Split's flow: a computer starts a request and shows a short code;
 * the person approves it while signed in with Clerk (web /ai or iOS);
 * the computer polls once and receives a token that is shown only to it.
 * Only SHA-256 hashes of device secrets, codes and tokens are stored.
 */
import { ApiError, canonicalPath, isRecord, json, readJson, sha256Hex } from "../http";
import { enforceRateLimit } from "../rateLimit";
import type { User } from "../index";

type TokenScope = "read" | "write";
export interface DeviceAuth {
  id: string;
  name: string;
  kind: "device" | "bot";
  scope: TokenScope;
}

interface DeviceEnv {
  DB: D1Database;
}

/** Where a person approves a computer. */
const CONNECT_PAGE_URL = "https://wanderer.yoinklabs.dev/ai";
const LIFETIME_SECONDS = 600;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PENDING_PER_SOURCE = 15;
/** Pending requests kept in total; past it the oldest unapproved ones make room. */
const MAX_PENDING = 10_000;
const MAX_ACTIVE_BOTS = 10;
/** Code reviews and approvals per signed-in person per minute (guessing codes is pointless, but cheap to stop). */
const MAX_REVIEWS_PER_MINUTE = 20;

const digest = sha256Hex;
const secret = () => crypto.randomUUID() + crypto.randomUUID();
const newToken = () => "wnd_" + secret();

async function body(request: Request): Promise<Record<string, unknown>> {
  const value = await readJson<unknown>(request, { limit: 4096, optional: true });
  return isRecord(value) ? value : {};
}

/**
 * Who is asking, for the per-source cap: the IPv4 address, or the /64 of an
 * IPv6 address (one host usually holds a whole /64).
 */
function sourceOf(ip: string): string {
  const address = ip.trim().toLowerCase().replace(/%.*$/, "");
  if (!address.includes(":")) return address;
  if (address.includes(".")) return address.slice(address.lastIndexOf(":") + 1); // IPv4-mapped
  const [head, tail] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return groups.slice(0, 4).map((group) => (parseInt(group, 16) || 0).toString(16)).join(":") + "::/64";
}

function tokenName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80) {
    throw new ApiError(400, "invalid_name", "Enter a name (1–80 characters).");
  }
  return value.trim();
}

function tokenScope(value: unknown): TokenScope {
  if (value === undefined || value === null) return "write";
  if (value !== "read" && value !== "write") {
    throw new ApiError(400, "invalid_scope", 'Scope must be "read" or "write".');
  }
  return value;
}

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect a computer · Wanderer</title><main style="font:18px system-ui;max-width:32em;margin:10vh auto;padding:1em;line-height:1.5"><h1>Connect a computer</h1><p>Enter the code shown by <code>wanderer login</code> on your own computer in one of these places, check its name and approve it:</p><ul><li>On the web: <a href="${CONNECT_PAGE_URL}">wanderer.yoinklabs.dev/ai → Connect AI &amp; CLI</a></li><li>On iPhone: <strong>Wanderer → Profile → Connected computers &amp; AI</strong></li></ul><p>Approval lets that computer, and the assistants you run on it, read and change your Wanderer trips. A read-only request can only read. You can revoke access from the same screen at any time.</p><p>Never enter a code someone else sent you.</p></main></html>`;

/** Routes that work without signing in: the help page, start and poll. */
export async function publicDeviceRoute(request: Request, env: DeviceEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const path = canonicalPath(url.pathname);
  if (path === "/device" && request.method === "GET") {
    return new Response(PAGE, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      },
    });
  }
  if (request.method !== "POST") return null;
  const now = Date.now();

  if (path === "/v1/device/start") {
    const input = await body(request);
    const name = tokenName(input.name);
    const scope = tokenScope(input.scope);
    const device = secret();
    const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => ALPHABET[n % 32]).join("");
    const source = await digest("wanderer-device:" + sourceOf(request.headers.get("cf-connecting-ip") ?? "local"));
    const [, , insert] = await env.DB.batch([
      env.DB.prepare("DELETE FROM cli_requests WHERE expires_at <= ?").bind(now),
      // A full table makes room by dropping the oldest unapproved requests
      // instead of refusing everyone.
      env.DB.prepare(
        `DELETE FROM cli_requests WHERE device_hash IN (
           SELECT device_hash FROM cli_requests WHERE approved_by IS NULL ORDER BY expires_at
            LIMIT max(0, (SELECT count(*) FROM cli_requests) - ?))`,
      ).bind(MAX_PENDING - 1),
      env.DB.prepare(
        `INSERT INTO cli_requests (device_hash, code_hash, source_hash, name, expires_at, scope)
         SELECT ?, ?, ?, ?, ?, ?
          WHERE (SELECT count(*) FROM cli_requests WHERE source_hash = ?) < ?`,
      ).bind(await digest(device), await digest(code), source, name, now + LIFETIME_SECONDS * 1000, scope, source, MAX_PENDING_PER_SOURCE),
    ]);
    if (!insert.meta.changes) {
      throw new ApiError(429, "rate_limited", "Too many login requests. Try again in ten minutes.");
    }
    return json(
      {
        device,
        code: code.slice(0, 4) + "-" + code.slice(4),
        verification_uri: url.origin + "/device",
        expires_in: LIFETIME_SECONDS,
        interval: 5,
      },
      201,
    );
  }

  if (path === "/v1/device/poll") {
    const input = await body(request);
    const device = input.device;
    if (typeof device !== "string" || device.length !== 72) {
      throw new ApiError(400, "invalid_device", "Invalid device request.");
    }
    const key = await digest(device);
    const row = await env.DB.prepare("SELECT approved_by FROM cli_requests WHERE device_hash = ? AND expires_at > ?")
      .bind(key, now)
      .first<{ approved_by: string | null }>();
    if (!row) throw new ApiError(410, "device_expired", "Code expired or already used. Run wanderer login again.");
    if (!row.approved_by) return json({ status: "pending" }, 202);
    const token = newToken();
    const [insert] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO cli_tokens (id, token_hash, user_id, name, kind, scope, created_at)
         SELECT ?, ?, approved_by, name, 'device', scope, ? FROM cli_requests
          WHERE device_hash = ? AND approved_by IS NOT NULL AND expires_at > ?`,
      ).bind(crypto.randomUUID(), await digest(token), now, key, now),
      env.DB.prepare("DELETE FROM cli_requests WHERE device_hash = ?").bind(key),
    ]);
    if (!insert.meta.changes) throw new ApiError(410, "device_expired", "Code already used.");
    return json({ token });
  }
  return null;
}

/** Resolves a wnd_ token. Revocation is checked on every request. */
export async function deviceIdentity(env: DeviceEnv, token: string): Promise<{ user_id: string; device: DeviceAuth }> {
  const row = await env.DB.prepare(
    "SELECT id, user_id, name, kind, scope, last_used FROM cli_tokens WHERE token_hash = ? AND revoked_at IS NULL",
  )
    .bind(await digest(token))
    .first<{ id: string; user_id: string; name: string; kind: "device" | "bot"; scope: TokenScope; last_used: number | null }>();
  if (!row) {
    throw new ApiError(401, "token_revoked", "This Wanderer token expired or was revoked. Run wanderer login.");
  }
  if (Date.now() - (row.last_used ?? 0) > 60_000) {
    await env.DB.prepare("UPDATE cli_tokens SET last_used = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(Date.now(), row.id)
      .run();
  }
  return { user_id: row.user_id, device: { id: row.id, name: row.name, kind: row.kind, scope: row.scope } };
}

/**
 * What a wnd_ token may never do, whatever its scope: approve other computers,
 * list/create/revoke tokens, or delete the account. Read tokens may only GET
 * (plus the tool endpoints, which check each tool's readOnlyHint).
 */
export function enforceDeviceScope(device: DeviceAuth, method: string, rawPath: string): void {
  // The router ignores empty segments, so these rules must too ("/v1/me/", "//v1/me").
  const path = canonicalPath(rawPath);
  if (path.startsWith("/v1/device/") && path !== "/v1/device/status" && path !== "/v1/device/logout") {
    throw new ApiError(403, "clerk_required", "Sign in to Wanderer on the web or iPhone to manage computers and tokens.");
  }
  if (method === "DELETE" && path === "/v1/me") {
    throw new ApiError(403, "clerk_required", "Delete your account from the Wanderer app, not with a token.");
  }
  if (device.scope === "read" && method !== "GET" && method !== "HEAD" &&
      path !== "/v1/cli" && path !== "/mcp" && path !== "/v1/device/logout") {
    throw new ApiError(403, "read_only_token", "This token is read-only.");
  }
}

/** Signed-in device routes. Clerk-only actions reject tokens in enforceDeviceScope. */
export async function manageDevices(request: Request, env: DeviceEnv, user: User): Promise<Response> {
  const path = canonicalPath(new URL(request.url).pathname);
  const now = Date.now();

  if (path === "/v1/device/status") {
    return json({
      user_id: user.id,
      email: user.email,
      device_id: user.device?.id ?? null,
      name: user.device?.name ?? null,
      kind: user.device?.kind ?? null,
      scope: user.device?.scope ?? "write",
    });
  }
  if (path === "/v1/device/logout") {
    if (!user.device) throw new ApiError(400, "token_required", "Sign out of the app instead; this route revokes a token.");
    await env.DB.prepare("UPDATE cli_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(now, user.device.id, user.id)
      .run();
    return json({ revoked: true });
  }
  // Defence in depth: everything below needs a Clerk session.
  if (user.device) throw new ApiError(403, "clerk_required", "Sign in to Wanderer to manage computers and tokens.");

  if (path === "/v1/device/tokens" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, name, kind, scope, created_at, last_used FROM cli_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC",
    )
      .bind(user.id)
      .all();
    return json(rows.results ?? []);
  }
  if (path === "/v1/device/tokens" && request.method === "POST") {
    const input = await body(request);
    const name = tokenName(input.name);
    const scope = tokenScope(input.scope);
    const token = newToken();
    const id = crypto.randomUUID();
    const inserted = await env.DB.prepare(
      `INSERT INTO cli_tokens (id, token_hash, user_id, name, kind, scope, created_at)
       SELECT ?, ?, ?, ?, 'bot', ?, ?
        WHERE (SELECT count(*) FROM cli_tokens WHERE user_id = ? AND kind = 'bot' AND revoked_at IS NULL) < ?`,
    )
      .bind(id, await digest(token), user.id, name, scope, now, user.id, MAX_ACTIVE_BOTS)
      .run();
    if (!inserted.meta.changes) {
      throw new ApiError(409, "too_many_tokens", `You can keep up to ${MAX_ACTIVE_BOTS} bot tokens. Revoke one first.`);
    }
    return json({ id, name, kind: "bot", scope, token, created_at: now }, 201);
  }
  if (path === "/v1/device/revoke" && request.method === "POST") {
    const { id } = await body(request);
    if (typeof id !== "string") throw new ApiError(400, "invalid_id", "Choose a computer or token.");
    const result = await env.DB.prepare(
      "UPDATE cli_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    )
      .bind(now, id, user.id)
      .run();
    if (!result.meta.changes) throw new ApiError(404, "not_found", "That computer or token was not found.");
    return json({ revoked: true });
  }
  if (request.method === "POST" && (path === "/v1/device/review" || path === "/v1/device/approve")) {
    await enforceRateLimit(env, `device-review:${user.id}`, MAX_REVIEWS_PER_MINUTE, 60);
    const { code } = await body(request);
    const normalized = typeof code === "string" ? code.replace(/[-\s]/g, "").toUpperCase() : "";
    if (normalized.length !== 8) throw new ApiError(400, "invalid_code", "Enter the eight-character code from your terminal.");
    const key = await digest(normalized);
    const where = "WHERE code_hash = ? AND expires_at > ? AND approved_by IS NULL";
    const row = path.endsWith("/review")
      ? await env.DB.prepare(`SELECT name, scope FROM cli_requests ${where}`).bind(key, now).first()
      : await env.DB.prepare(`UPDATE cli_requests SET approved_by = ? ${where} RETURNING name, scope`)
          .bind(user.id, key, now)
          .first();
    if (!row) throw new ApiError(404, "code_not_found", "Code expired or already used.");
    return json(row);
  }
  throw new ApiError(404, "not_found", "No such route.");
}
