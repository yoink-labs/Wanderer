import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, createTrip, json, login, token } from "./helpers";

async function upload(tripId: string, sub: string, name: string, type: string, headers: Record<string, string> = {}) {
  return call("POST", `/v1/trips/${tripId}/attachments`, {
    token: token(sub),
    rawBody: new TextEncoder().encode("<html><script>alert(1)</script></html>"),
    headers: { "content-type": type, "x-file-name": name, ...headers },
  });
}

async function download(tripId: string, sub: string, attachmentId: string): Promise<Response> {
  const { url } = await json(await call("GET", `/v1/trips/${tripId}/attachments/${attachmentId}/url`, { token: token(sub) }));
  const signed = new URL(url);
  return call("GET", signed.pathname + signed.search, { token: null });
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM cli_requests; DELETE FROM cli_tokens; DELETE FROM rate_limits;");
});
afterEach(() => vi.unstubAllGlobals());

/** A body with no Content-Length: only the streaming cap can stop it. */
function endless(bytes: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= bytes) return controller.close();
      const chunk = new Uint8Array(Math.min(65_536, bytes - sent)).fill(32);
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
}

describe("token scope cannot be bypassed by the path's spelling", () => {
  it("refuses account deletion and token management on every path form", async () => {
    const wnd = await login("path_owner");
    for (const path of ["/v1/me/", "//v1/me", "/v1//me", "/v1/me//"]) {
      const response = await call("DELETE", path, { token: wnd, body: { confirm: "delete" } });
      expect(response.status, path).toBe(403);
    }
    expect(await env.DB.prepare("SELECT profile_id FROM identities WHERE clerk_sub = 'path_owner'").first()).not.toBeNull();
    for (const path of ["//v1/device/tokens", "/v1/device/tokens/", "/v1//device/tokens"]) {
      expect((await call("POST", path, { token: wnd, body: { name: "sneaky" } })).status, path).toBe(403);
      expect((await call("GET", path, { token: wnd })).status, path).toBe(403);
    }
    expect((await env.DB.prepare("SELECT count(*) AS n FROM cli_tokens WHERE kind = 'bot'").first<{ n: number }>())!.n).toBe(0);
  });

  it("keeps a read token read-only on trailing-slash and doubled-slash paths", async () => {
    const trip = await createTrip("path_reader");
    const read = await login("path_reader", "read");
    for (const path of [`/v1/trips/${trip.id}/`, `//v1/trips/${trip.id}`]) {
      const response = await call("PATCH", path, { token: read, body: { title: "changed" } });
      expect(response.status, path).toBe(403);
      expect((await json(response)).error.code).toBe("read_only_token");
    }
    expect((await call("GET", `/v1/trips/${trip.id}/`, { token: read })).status).toBe(200);
    const stored = await env.DB.prepare("SELECT title FROM trips WHERE id = ?").bind(trip.id).first<{ title: string }>();
    expect(stored!.title).toBe("Lisbon in November");
  });
});

describe("device routes and secrets", () => {
  it("never stores or replays a minted token under an Idempotency-Key", async () => {
    const headers = { "idempotency-key": "mint-1" };
    const first = await call("POST", "/v1/device/tokens", { token: token("idem_owner"), headers, body: { name: "bot" } });
    const second = await call("POST", "/v1/device/tokens", { token: token("idem_owner"), headers, body: { name: "bot 2" } });
    expect(first.status).toBe(201);
    expect(second.headers.get("idempotent-replay")).toBeNull();
    const [a, b] = [await json(first), await json(second)];
    expect(a.token).not.toBe(b.token);
    const stored = await env.DB.prepare("SELECT body FROM idempotency_keys WHERE key = 'mint-1'").all<{ body: string }>();
    expect(stored.results).toHaveLength(0);
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM idempotency_keys").all())).not.toContain("wnd_");
  });

  it("caps pending logins per IPv6 /64 and makes room at the global cap", async () => {
    const start = (ip: string) => call("POST", "/v1/device/start", { token: null, headers: { "cf-connecting-ip": ip }, body: { name: "x" } });
    for (let i = 1; i <= 15; i += 1) expect((await start(`2001:db8:1:2::${i.toString(16)}`)).status).toBe(201);
    expect((await start("2001:db8:1:2:ffff:ffff:ffff:ffff")).status).toBe(429);
    expect((await start("2001:0db8:0001:0002::abcd")).status).toBe(429);
    expect((await start("2001:db8:1:3::1")).status).toBe(201);

    // A full table: the oldest unapproved requests make room.
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
      INSERT INTO cli_requests (device_hash, code_hash, source_hash, name, expires_at)
      SELECT 'd' || i, 'c' || i, 's' || i, 'flood', 9999999999999 - 20000 + i FROM n`).run();
    expect((await start("198.51.100.7")).status).toBe(201);
    const left = await env.DB.prepare("SELECT count(*) AS n, min(expires_at) AS oldest FROM cli_requests WHERE name = 'flood'").first<{ n: number }>();
    expect(left!.n).toBeLessThan(10000);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM cli_requests").first<{ n: number }>())!.n).toBeLessThanOrEqual(10000);
  });

  it("rate-limits code reviews and approvals per person", async () => {
    let last = 0;
    for (let i = 0; i < 21; i += 1) {
      last = (await call("POST", "/v1/device/review", { token: token("review_owner"), body: { code: "ABCD-EFGH" } })).status;
    }
    expect(last).toBe(429);
    expect((await call("POST", "/v1/device/approve", { token: token("review_owner"), body: { code: "ABCD-EFGH" } })).status).toBe(429);
    expect((await call("POST", "/v1/device/review", { token: token("review_other"), body: { code: "ABCD-EFGH" } })).status).toBe(404);
  });
});

describe("profile email and invites", () => {
  it("ignores email on profile update, so nobody can claim someone else's invites", async () => {
    const trip = await createTrip("victim_host");
    await call("POST", `/v1/trips/${trip.id}/invites`, { token: token("victim_host"), body: { email: "victim@example.com" } });
    const invite = await env.DB.prepare("SELECT token FROM trip_invites WHERE trip_id = ?").bind(trip.id).first<{ token: string }>();

    const updated = await json(await call("PATCH", "/v1/me", { token: token("attacker"), body: { email: "victim@example.com", display_name: "Eve" } }));
    expect(updated).toMatchObject({ display_name: "Eve", email: null });
    const emailOnly = await call("PATCH", "/v1/me", { token: token("attacker"), body: { email: "victim@example.com" } });
    expect(emailOnly.status).toBe(200);
    expect((await json(emailOnly)).email).toBeNull();
    expect(await json(await call("POST", "/v1/invites/claim", { token: token("attacker") }))).toEqual({ claimed: [] });
    expect((await call("POST", `/v1/invites/${invite!.token}/accept`, { token: token("attacker") })).status).toBe(409);

    // A profile email planted directly still does not count: only the Clerk-verified identity does.
    await env.DB.prepare("UPDATE profiles SET email = 'victim@example.com' WHERE id = (SELECT profile_id FROM identities WHERE clerk_sub = 'attacker')").run();
    expect(await json(await call("POST", "/v1/invites/claim", { token: token("attacker") }))).toEqual({ claimed: [] });
    const wnd = await login("attacker");
    expect((await call("POST", `/v1/invites/${invite!.token}/accept`, { token: wnd })).status).toBe(409);

    expect(await json(await call("POST", "/v1/invites/claim", { token: token("victim|victim@example.com") }))).toEqual({ claimed: [trip.id] });
  });
});

describe("uploaded files", () => {
  it("serves HTML and SVG as sandboxed downloads and keeps images and PDFs inline", async () => {
    const trip = await createTrip("media_owner");
    const page = await json(await upload(trip.id, "media_owner", "page.html", "text/html"));
    const html = await download(trip.id, "media_owner", page.id);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-disposition")).toMatch(/^attachment; filename="page.html"/);
    expect(html.headers.get("content-security-policy")).toBe("sandbox");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");

    const svg = await download(trip.id, "media_owner", (await json(await upload(trip.id, "media_owner", "logo.svg", "image/svg+xml"))).id);
    expect(svg.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(svg.headers.get("content-security-policy")).toBe("sandbox");

    for (const [name, type] of [["photo.png", "image/png"], ["ticket.pdf", "application/pdf"], ["receipt.jpg", "image/jpeg; charset=binary"]]) {
      const inline = await download(trip.id, "media_owner", (await json(await upload(trip.id, "media_owner", name, type))).id);
      expect(inline.headers.get("content-disposition"), name).toBeNull();
      expect(inline.headers.get("content-security-policy"), name).toBeNull();
      expect(inline.headers.get("content-type"), name).toBe(type.split(";")[0]);
      expect(inline.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("keeps a name with '..' downloadable and carries a UTF-8 note", async () => {
    const trip = await createTrip("names_owner");
    const note = "Café ✈ 東京 — 100% paid";
    const row = await json(await upload(trip.id, "names_owner", "my..trip...pdf", "application/pdf", { "x-note": encodeURIComponent(note) }));
    expect(row.name).toBe("my..trip...pdf");
    expect(row.note).toBe(note);
    expect(row.storage_path).not.toContain("..");
    expect((await download(trip.id, "names_owner", row.id)).status).toBe(200);
    // An older client's plain ASCII note (not valid percent-encoding) is kept as sent.
    const plain = await json(await upload(trip.id, "names_owner", "b.pdf", "application/pdf", { "x-note": "100% sure" }));
    expect(plain.note).toBe("100% sure");
    expect((await call("GET", "/media/trips/x/../secret", { token: null })).status).not.toBe(200);
  });
});

describe("reservation metadata", () => {
  it("must be a JSON object on create, update, import and private bookings", async () => {
    const trip = await createTrip("meta_owner");
    const base = `/v1/trips/${trip.id}`;
    const as = { token: token("meta_owner") };
    for (const metadata of ["not json", [1, 2], 5, "[1]", null]) {
      expect((await call("POST", `${base}/reservations`, { ...as, body: { title: "x", metadata } })).status, JSON.stringify(metadata)).toBe(400);
      expect((await call("POST", `${base}/personal/reservations`, { ...as, body: { title: "x", metadata } })).status, JSON.stringify(metadata)).toBe(400);
      expect((await call("POST", `${base}/reservations/import`, { ...as, body: { items: [{ title: "x", metadata }] } })).status, JSON.stringify(metadata)).toBe(400);
    }
    const ok = await json(await call("POST", `${base}/reservations`, { ...as, body: { title: "x", metadata: JSON.stringify({ seat: "3A" }) } }));
    expect(ok.metadata).toEqual({ seat: "3A" });
    expect((await call("PATCH", `${base}/reservations/${ok.id}`, { ...as, body: { metadata: "oops" } })).status).toBe(400);
    expect((await call("PATCH", `${base}/reservations/${ok.id}`, { ...as, body: { metadata: { seat: "4B" } } })).status).toBe(200);
  });
});

describe("tool request limits", () => {
  it("caps inline files at 1 MiB and lets the web app's origins use /mcp", async () => {
    const trip = await createTrip("inline_owner");
    const wnd = await login("inline_owner");
    // 1,398,104 base64 characters pass the length pre-check but decode to 1 MiB + 2 bytes.
    const big = "A".repeat(1_398_104);
    const response = await call("POST", "/v1/cli", { token: wnd, body: { name: "files_add", arguments: { trip: trip.id, file: { content_base64: big, name: "big.bin" } } } });
    expect(response.status).toBe(413);
    const fits = btoa("x".repeat(1000));
    expect((await call("POST", "/v1/cli", { token: wnd, body: { name: "files_add", arguments: { trip: trip.id, file: { content_base64: fits, name: "ok.txt" } } } })).status).toBe(200);

    const headers = { accept: "application/json, text/event-stream", origin: "https://www.wanderer.yoinklabs.dev" };
    const listed = await call("POST", "/mcp", { token: wnd, headers, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    expect(listed.status).toBe(200);
  });
});

describe("bounded bodies", () => {
  it("refuses an oversized device or tool request by Content-Length and while streaming", async () => {
    const tooBig = JSON.stringify({ name: "x".repeat(5000) });
    expect((await call("POST", "/v1/device/start", { token: null, rawBody: tooBig, headers: { "content-type": "application/json" } })).status).toBe(413);
    const wnd = await login("stream_owner");
    const streamed = await call("POST", "/v1/cli", { token: wnd, rawBody: endless(3 * 1024 * 1024), headers: { "content-type": "application/json" } });
    expect(streamed.status).toBe(413);
    const declared = await call("POST", "/v1/cli", { token: wnd, rawBody: "{}", headers: { "content-type": "application/json", "content-length": String(5 * 1024 * 1024) } });
    expect(declared.status).toBe(413);
  });

  it("rate-limits URL fetches before fetching and caps them while streaming", async () => {
    const trip = await createTrip("fetch_owner");
    const wnd = await login("fetch_owner");
    let fetched = 0;
    let huge = false;
    vi.stubGlobal("fetch", async () => {
      fetched += 1;
      return new Response(huge ? endless(11_000_000) : "%PDF-1.4 synthetic", { headers: { "content-type": "application/pdf" } });
    });
    const add = () => call("POST", "/v1/cli", { token: wnd, body: { name: "files_add", arguments: { trip: trip.id, file: { url: "https://files.example.com/booking.pdf" } } } });
    huge = true;
    expect((await add()).status).toBe(413);
    huge = false;
    let status = 0;
    for (let i = 0; i < 30 && status !== 429; i += 1) status = (await add()).status;
    expect(status).toBe(429);
    expect(fetched).toBe(30);
  });

  it("returns images over 1 MiB from files_get as a link only", async () => {
    const trip = await createTrip("inline_get_owner");
    const wnd = await login("inline_get_owner");
    for (const [name, size] of [["small.png", 1000], ["large.png", 1024 * 1024 + 1]] as const) {
      await call("POST", `/v1/trips/${trip.id}/attachments`, {
        token: token("inline_get_owner"),
        rawBody: new Uint8Array(size).fill(7),
        headers: { "content-type": "image/png", "x-file-name": name },
      });
    }
    const small = await json(await call("POST", "/v1/cli", { token: wnd, body: { name: "files_get", arguments: { trip: trip.id, file: "small.png" } } }));
    expect(small.data_base64).toHaveLength(Math.ceil(1000 / 3) * 4);
    const large = await json(await call("POST", "/v1/cli", { token: wnd, body: { name: "files_get", arguments: { trip: trip.id, file: "large.png" } } }));
    expect(large.data_base64).toBeUndefined();
    expect(large.url).toContain("/media/trips/");
  });
});

describe("edge cases in plain REST calls", () => {
  it("answers 404, not 500, to malformed percent-encoding in a path", async () => {
    const trip = await call("GET", "/v1/trips/%ZZ", { token: token("bad_path_owner") });
    expect(trip.status).toBe(404);
    const media = await call("GET", "/media/trips/%ZZ", { token: null });
    expect(media.status).toBe(404);
  });

  it("dates an expense sent without spent_at now", async () => {
    const trip = await createTrip("no_date_owner");
    const response = await call("POST", `/v1/trips/${trip.id}/expenses`, { token: token("no_date_owner"), body: { title: "Coffee", amount: 3 } });
    expect(response.status).toBe(201);
    expect(Math.abs(Date.parse((await json(response)).spent_at) - Date.now())).toBeLessThan(60_000);
  });

  it("loads the trip's members once for a whole list of expenses with splits", async () => {
    const trip = await createTrip("splits_batch_owner");
    const me = await json(await call("GET", "/v1/me", { token: token("splits_batch_owner") }));
    const expense = (n: number) => ({ title: `Item ${n}`, amount: 10, spent_at: "2026-11-12", splits: [{ user_id: me.id, amount: 10 }] });
    const one = { count: 0 };
    const many = { count: 0 };
    expect((await call("POST", `/v1/trips/${trip.id}/expenses`, { token: token("splits_batch_owner"), body: [expense(0)], queries: one })).status).toBe(201);
    expect((await call("POST", `/v1/trips/${trip.id}/expenses`, { token: token("splits_batch_owner"), body: [1, 2, 3, 4, 5].map(expense), queries: many })).status).toBe(201);
    expect(many.count).toBe(one.count);
  });

  it("keeps the end date on or after the start when the only day is removed", async () => {
    const owner = token("one_day_owner");
    const trip = await json(await call("POST", "/v1/trips", { token: owner, body: { title: "Day trip", start_date: "2026-11-12", end_date: "2026-11-12" } }));
    const [day] = await json(await call("GET", `/v1/trips/${trip.id}/days`, { token: owner }));
    expect((await call("POST", `/v1/trips/${trip.id}/days/${day.id}/remove`, { token: owner })).status).toBe(200);
    const after = await json(await call("GET", `/v1/trips/${trip.id}`, { token: owner }));
    expect(after.end_date >= after.start_date).toBe(true);
  });

  it("refuses to insert a day into a trip that already has 366", async () => {
    const owner = token("long_trip_owner");
    const trip = await json(await call("POST", "/v1/trips", { token: owner, body: { title: "Year away", start_date: "2026-01-01", end_date: "2027-01-01" } }));
    expect((await json(await call("GET", `/v1/trips/${trip.id}/days`, { token: owner }))).length).toBe(366);
    const insert = await call("POST", `/v1/trips/${trip.id}/days/insert`, { token: owner, body: { index: 0 } });
    expect(insert.status).toBe(400);
    expect((await json(insert)).error.code).toBe("too_many_days");
  });
});
