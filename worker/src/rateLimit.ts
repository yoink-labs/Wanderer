/**
 * Fixed-window counters in D1 (`rate_limits`). `window_start` is the window's
 * start in epoch seconds, so buckets with different window lengths (up to a
 * day) share the cleanup. Rows expire by age.
 */
import { ApiError, sha256Hex } from "./http";

export async function enforceRateLimit(
  env: { DB: D1Database },
  bucket: string,
  max: number,
  windowSeconds: number,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowSeconds);
  if (Math.random() < 0.02) {
    await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?")
      .bind(now - 86_400)
      .run()
      .catch(() => undefined);
  }
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT (bucket, window_start) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(bucket, windowStart)
    .first<{ count: number }>();
  if ((row?.count ?? 0) > max) {
    throw new ApiError(429, "rate_limited", "Too many requests. Try again shortly.");
  }
}

/** Rate-limit bucket for anonymous pages: a short hash, never the raw IP. */
export async function clientBucket(request: Request): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  return (await sha256Hex(`wanderer-public:${ip}`)).slice(0, 16);
}
