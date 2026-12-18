import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverTools } from "../../cli/lib/catalog.mjs";
import { missingHandlers } from "../src/cli/operations";
import { addMember, call, createTrip, json, login, seedProfile, token } from "./helpers";

function tool(bearer: string, name: string, args: object = {}, headers: Record<string, string> = {}) {
  return call("POST", "/v1/cli", { token: bearer, body: { name, arguments: args }, headers });
}
async function run(bearer: string, name: string, args: object = {}) {
  const response = await tool(bearer, name, args);
  const body = await json(response);
  if (!response.ok) throw new Error(`${name} -> ${response.status} ${JSON.stringify(body)}`);
  return body;
}
async function upload(tripId: string, sub: string, name: string, headers: Record<string, string> = {}) {
  return call("POST", `/v1/trips/${tripId}/attachments`, {
    token: token(sub),
    rawBody: new TextEncoder().encode("synthetic file"),
    headers: { "content-type": "application/pdf", "x-file-name": name, ...headers },
  });
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM cli_requests; DELETE FROM cli_tokens;");
});

describe("device login and tokens", () => {
  it("approves with a session, hashes secrets, exchanges once, and revokes immediately", async () => {
    const pending = await json(await call("POST", "/v1/device/start", { token: null, body: { name: "Test laptop" } }));
    expect(pending.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(pending.verification_uri).toBe("https://api.test/device");
    const poll = () => call("POST", "/v1/device/poll", { token: null, body: { device: pending.device } });
    expect((await poll()).status).toBe(202);
    expect((await call("POST", "/v1/device/approve", { token: null, body: { code: pending.code } })).status).toBe(401);
    const stored = JSON.stringify(await env.DB.prepare("SELECT * FROM cli_requests").first());
    expect(stored).not.toContain(pending.device);
    expect(stored).not.toContain(pending.code.replace("-", ""));

    expect(await json(await call("POST", "/v1/device/review", { token: token("dev_owner"), body: { code: pending.code.toLowerCase() } }))).toEqual({ name: "Test laptop", scope: "write" });
    expect((await call("POST", "/v1/device/approve", { token: token("dev_owner"), body: { code: pending.code } })).status).toBe(200);
    expect((await call("POST", "/v1/device/approve", { token: token("someone_else"), body: { code: pending.code } })).status).toBe(404);

    const [first, second] = await Promise.all([poll(), poll()]);
    expect([first.status, second.status].sort()).toEqual([200, 410]);
    const { token: wnd } = await json(first.ok ? first : second);
    expect(wnd).toMatch(/^wnd_/);
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM cli_tokens").first())).not.toContain(wnd);

    const status = await json(await call("GET", "/v1/device/status", { token: wnd }));
    expect(status).toMatchObject({ name: "Test laptop", scope: "write", kind: "device" });
    // The token works on REST routes like a session.
    expect((await call("GET", "/v1/trips", { token: wnd })).status).toBe(200);

    const tokens = await json(await call("GET", "/v1/device/tokens", { token: token("dev_owner") }));
    expect(tokens).toHaveLength(1);
    expect((await call("POST", "/v1/device/revoke", { token: token("someone_else"), body: { id: tokens[0].id } })).status).toBe(404);
    expect((await call("POST", "/v1/device/revoke", { token: token("dev_owner"), body: { id: tokens[0].id } })).status).toBe(200);
    expect((await call("GET", "/v1/trips", { token: wnd })).status).toBe(401);
  });

  it("limits pending logins per source and expires codes", async () => {
    const pending = await json(await call("POST", "/v1/device/start", { token: null, body: { name: "x" } }));
    await env.DB.exec("UPDATE cli_requests SET expires_at = 0");
    expect((await call("POST", "/v1/device/poll", { token: null, body: { device: pending.device } })).status).toBe(410);
    for (let i = 0; i < 15; i += 1) expect((await call("POST", "/v1/device/start", { token: null, body: { name: "x" } })).status).toBe(201);
    expect((await call("POST", "/v1/device/start", { token: null, body: { name: "x" } })).status).toBe(429);
  });

  it("mints bot tokens shown once, capped, and never lets a token manage tokens or delete the account", async () => {
    const created = await json(await call("POST", "/v1/device/tokens", { token: token("bot_owner"), body: { name: "Grok bot", scope: "read" } }));
    expect(created).toMatchObject({ name: "Grok bot", kind: "bot", scope: "read" });
    expect(created.token).toMatch(/^wnd_/);
    const listed = await json(await call("GET", "/v1/device/tokens", { token: token("bot_owner") }));
    expect(JSON.stringify(listed)).not.toContain(created.token);

    const device = await login("bot_owner");
    for (const bearer of [created.token, device]) {
      expect((await call("GET", "/v1/device/tokens", { token: bearer })).status).toBe(403);
      expect((await call("POST", "/v1/device/tokens", { token: bearer, body: { name: "x" } })).status).toBe(403);
      expect((await call("POST", "/v1/device/approve", { token: bearer, body: { code: "ABCD-EFGH" } })).status).toBe(403);
      expect((await call("POST", "/v1/device/revoke", { token: bearer, body: { id: "x" } })).status).toBe(403);
      expect((await call("DELETE", "/v1/me", { token: bearer, body: { confirm: "delete" } })).status).toBe(403);
      expect((await tool(bearer, "whoami")).status).toBe(200);
    }
    for (let i = 1; i < 10; i += 1) {
      expect((await call("POST", "/v1/device/tokens", { token: token("bot_owner"), body: { name: `bot ${i}` } })).status).toBe(201);
    }
    expect((await call("POST", "/v1/device/tokens", { token: token("bot_owner"), body: { name: "one too many" } })).status).toBe(409);
  });

  it("read tokens only read, on REST and through tools", async () => {
    const trip = await createTrip("scoped_owner");
    const read = await login("scoped_owner", "read");
    expect((await call("GET", `/v1/trips/${trip.id}`, { token: read })).status).toBe(200);
    expect((await call("PATCH", `/v1/trips/${trip.id}`, { token: read, body: { title: "x" } })).status).toBe(403);
    expect((await tool(read, "trips_show", { trip: trip.id })).status).toBe(200);
    const place = await json(await call("POST", `/v1/trips/${trip.id}/places`, {
      token: token("scoped_owner"), body: { name: "Park", status: "maybe" },
    }));
    const ref = { trip: trip.id, place: place.id };
    expect(await run(read, "suggestions_comments_list", ref)).toEqual([]);
    expect((await tool(read, "suggestions_vote", { ...ref, vote: "up" })).status).toBe(403);
    expect((await call("POST", `/v1/trips/${trip.id}/places/${place.id}/comments`, {
      token: read, body: { body: "No" },
    })).status).toBe(403);
    const write = await tool(read, "checklist_add", { trip: trip.id, titles: ["Passport"] });
    expect(write.status).toBe(403);
    expect((await json(write)).error.code).toBe("read_only_token");
    // A batch cannot smuggle a write past the scope either.
    const batch = await json(await tool(read, "apply", { steps: [{ tool: "trips_list" }, { tool: "checklist_add", arguments: { trip: trip.id, titles: ["x"] } }] }));
    expect(batch.steps[1].error.code).toBe("read_only_token");
    expect(batch.failed_step).toBe(2);
  });
});

describe("tools", () => {
  it("has a handler for every server tool", () => {
    expect(missingHandlers).toEqual([]);
  });

  it("refuses every trip tool for a non-member", async () => {
    const trip = await createTrip("private_owner");
    const outsider = await login("outsider");
    for (const t of serverTools.filter((x) => "trip" in x.inputSchema.properties)) {
      const args: Record<string, unknown> = { trip: trip.id };
      for (const key of t.inputSchema.required) {
        if (key === "trip") continue;
        const spec = (t.inputSchema.properties as Record<string, { type: string; pattern?: string; enum?: string[] }>)[key];
        args[key] = spec.type === "number" ? 1 : spec.type === "array" ? (key === "suggestions" ? [{ name: "x" }] : key === "items" ? [{ title: "x" }] : key === "files" ? [{ attachment_id: "x" }] : ["x"])
          : spec.type === "object" ? (key === "file" ? { attachment_id: "x" } : { notes: "x" }) : key === "date" ? "2026-11-12" : key === "number" ? "BA123" : key === "email" ? "a@example.test" : spec.enum?.[0] ?? "x";
      }
      const response = await tool(outsider, t.name, args);
      expect([403, 404], `${t.name} -> ${response.status}`).toContain(response.status);
    }
    // The trip is untouched.
    const bundle = await json(await call("GET", `/v1/trips/${trip.id}/bundle`, { token: token("private_owner") }));
    expect(bundle.places).toHaveLength(0);
    expect(bundle.trip.title).toBe("Lisbon in November");
  });

  it("resolves names, days and members, and lists candidates when ambiguous", async () => {
    const wnd = await login("names_owner");
    const created = await run(wnd, "trips_create", { title: "Japan", start: "2026-12-01", end: "2026-12-03", timezone: "Asia/Tokyo", currency: "JPY" });
    await run(wnd, "trips_create", { title: "Japan again" });
    await run(wnd, "places_add", { trip: "japan", name: "Senso-ji", day: "2", time: "09:30" });
    await run(wnd, "places_add", { trip: created.id.slice(0, 8), name: "Senso-ji gift shop", day: "2026-12-03" });
    const stops = await run(wnd, "places_list", { trip: "Japan", day: "day 2" });
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ name: "Senso-ji", day: 2, time_local: "2026-12-02T09:30" });
    expect(stops[0].start_time).toBe("2026-12-02T00:30:00.000Z");

    const ambiguous = await tool(wnd, "places_update", { trip: "Japan", place: "senso", notes: "x" });
    expect(ambiguous.status).toBe(409);
    const body = await json(ambiguous);
    expect(body.error.code).toBe("ambiguous");
    expect(body.error.candidates.map((c: { title: string }) => c.title).sort()).toEqual(["Senso-ji", "Senso-ji gift shop"]);
    expect((await tool(wnd, "trips_show", { trip: "jap" })).status).toBe(409);
    expect((await tool(wnd, "trips_show", { trip: "Atlantis" })).status).toBe(404);

    const expense = await run(wnd, "expenses_add", { trip: "Japan", title: "Ramen", amount: 30, payer: "me", with: ["me"] });
    expect(expense.shares).toEqual([expect.objectContaining({ amount: 30, name: "you" })]);
  });

  it("previews destructive changes and applies only with the matching revision", async () => {
    const wnd = await login("destroy_owner");
    const trip = await run(wnd, "trips_create", { title: "Porto", start: "2026-10-01", end: "2026-10-02" });
    await run(wnd, "places_add", { trip: "Porto", name: "Livraria Lello", day: "1" });
    const preview = await run(wnd, "places_remove", { trip: "Porto", place: "Lello" });
    expect(preview).toMatchObject({ preview: true });
    expect((await tool(wnd, "places_remove", { trip: "Porto", place: "Lello", yes: true })).status).toBe(409);
    expect((await tool(wnd, "places_remove", { trip: "Porto", place: "Lello", yes: true, revision: "0".repeat(32) })).status).toBe(409);
    expect(await run(wnd, "places_remove", { trip: "Porto", place: "Lello", yes: true, revision: preview.revision })).toMatchObject({ applied: true });
    expect(await run(wnd, "places_list", { trip: trip.id })).toHaveLength(0);

    // dry_run never writes.
    const dry = await run(wnd, "checklist_add", { trip: "Porto", titles: ["Sunscreen"], dry_run: true });
    expect(dry.dry_run).toBe(true);
    expect(dry.requests[0]).toMatchObject({ method: "POST" });
    expect(await run(wnd, "checklist_list", { trip: "Porto" })).toHaveLength(0);
  });

  it("runs a batch with step references and stops at the first error", async () => {
    const wnd = await login("batch_owner");
    const result = await run(wnd, "apply", {
      steps: [
        { tool: "trips_create", arguments: { title: "Rome", start: "2026-09-01", end: "2026-09-02", timezone: "Europe/Rome" } },
        { tool: "places_add", arguments: { trip: "$1.id", name: "Colosseum", day: "1", time: "10:00" } },
        { tool: "checklist_add", arguments: { trip: "$1.id", titles: ["Tickets"] } },
        { tool: "places_add", arguments: { trip: "$1.id", name: "Nowhere", day: "9" } },
        { tool: "checklist_add", arguments: { trip: "$1.id", titles: ["Never"] } },
      ],
    });
    expect(result.completed).toBe(3);
    expect(result.failed_step).toBe(4);
    expect(result.steps[3].error.code).toBe("not_found");
    expect(await run(wnd, "checklist_list", { trip: "Rome" })).toEqual([expect.objectContaining({ title: "Tickets" })]);
  });

  it("sees a file uploaded earlier in the same batch", async () => {
    const trip = await createTrip("batch_upload_owner");
    const wnd = await login("batch_upload_owner");
    const result = await run(wnd, "apply", {
      steps: [
        { tool: "files_list", arguments: { trip: trip.id } },
        { tool: "files_add", arguments: { trip: trip.id, file: { content_base64: btoa("%PDF-1.4 synthetic"), name: "plan.pdf" } } },
        { tool: "files_list", arguments: { trip: trip.id } },
        { tool: "files_update", arguments: { trip: trip.id, file: "$2.id", name: "renamed.pdf" } },
      ],
    });
    expect(result.failed_step).toBeUndefined();
    expect(result.steps[2].result).toEqual([expect.objectContaining({ name: "plan.pdf" })]);
    expect(await run(wnd, "files_list", { trip: trip.id })).toEqual([expect.objectContaining({ name: "renamed.pdf" })]);
  });

  it("imports bookings with dedupe and links the confirmation file", async () => {
    const trip = await createTrip("import_owner");
    const wnd = await login("import_owner");
    const items = [
      { type: "flight", title: "TP 1350 LHR → LIS", confirmation: "ZZTEST", start: "2026-11-12T09:00", metadata: { flight_number: "TP1350", flight_date: "2026-11-12" } },
      { type: "lodging", title: "Hotel Synthetic", start: "2026-11-12T15:00", end: "2026-11-16T11:00" },
    ];
    const preview = await run(wnd, "reservations_import", { trip: trip.id, items });
    expect(preview.preview).toBe(true);
    expect(preview.would_create).toHaveLength(2);
    expect(preview.would_create[0].start_at).toBe("2026-11-12T09:00:00.000Z"); // Europe/Lisbon is UTC+0 in November
    expect(await run(wnd, "reservations_list", { trip: trip.id })).toHaveLength(0);

    const pdf = btoa("%PDF-1.4 synthetic");
    const done = await run(wnd, "reservations_import", { trip: trip.id, items, yes: true, file: { content_base64: pdf, name: "booking.pdf" } });
    expect(done.created).toHaveLength(2);
    expect(done.file.name).toBe("booking.pdf");
    const again = await run(wnd, "reservations_import", { trip: trip.id, items: [{ ...items[0], title: "renamed" }, items[1]], yes: true });
    expect(again.created).toHaveLength(0);
    expect(again.skipped.map((s: { reason: string }) => s.reason)).toEqual(["duplicate", "duplicate"]);

    const files = await run(wnd, "files_list", { trip: trip.id, reservation: "TP 1350" });
    expect(files).toEqual([expect.objectContaining({ name: "booking.pdf", kind: "confirmation" })]);
    expect((await tool(wnd, "files_add", { trip: trip.id, file: { path: "/tmp/x.pdf" } })).status).toBe(400);
    expect((await tool(wnd, "files_add", { trip: trip.id, file: { url: "https://127.0.0.1/x.pdf" } })).status).toBe(400);
  });

  it("publishes an independent cover from an upload, a trip file or a public URL", async () => {
    const { id: trip } = await createTrip("cover_owner");
    const wnd = await login("cover_owner");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    const image = { content_base64: png, name: "Terranea.png" };
    const mcp = await json(await call("POST", "/mcp", {
      token: wnd, headers: { accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "trips_update", arguments: { trip, cover: image, title: "Terranea" } } },
    }));
    const updated = mcp.result.structuredContent;
    expect(updated.title).toBe("Terranea");
    expect(updated.cover_url).toContain(`/media/public/covers/${trip}/`);
    expect(await run(wnd, "files_list", { trip })).toHaveLength(0);

    const file = await run(wnd, "files_add", { trip, file: image });
    const copy = await run(wnd, "trips_update", { trip, cover: { attachment_id: file.id } });
    expect(copy.cover_url).not.toBe(updated.cover_url);
    expect((await call("DELETE", `/v1/trips/${trip}/attachments/${file.id}`, { token: wnd })).ok).toBe(true);
    const publicImage = await call("GET", new URL(copy.cover_url).pathname, { token: null });
    expect(publicImage.headers.get("content-type")).toBe("image/png");
    expect(btoa(String.fromCharCode(...new Uint8Array(await publicImage.arrayBuffer())))).toBe(png);

    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const fetchImage = vi.fn(async () => new Response(bytes, { headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetchImage);
    try {
      const cover = { url: "https://images.example/terranea.png" };
      const dry = await run(wnd, "trips_update", { trip, cover, dry_run: true });
      expect(dry.requests).toHaveLength(1);
      expect(fetchImage).not.toHaveBeenCalled();
      expect((await run(wnd, "trips_show", { trip })).cover_url).toBe(copy.cover_url);
      const remote = await run(wnd, "trips_update", { trip, cover });
      expect(fetchImage).toHaveBeenCalledOnce();
      expect(remote.cover_url).toContain(`/media/public/covers/${trip}/`);
      expect(remote.cover_url).not.toBe(copy.cover_url);
      expect((await run(wnd, "trips_show", { trip })).cover_url).toBe(remote.cover_url);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects unsafe covers before publishing or applying accompanying edits", async () => {
    const { id: trip, title } = await createTrip("cover_checks");
    const wnd = await login("cover_checks");
    const other = await createTrip("cover_checks");
    const file = await json(await upload(other.id, "cover_checks", "private.png", { "content-type": "image/png" }));
    const cover = { url: "https://images.example/photo.jpg" };
    await addMember(trip, await seedProfile("cover_viewer"), "viewer");
    const fetchImage = vi.fn(async () => new Response("bad", { headers: { "content-type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetchImage);
    try {
      const update = (source: object, bearer = wnd) => tool(bearer, "trips_update", { trip, title: "Changed", cover: source });
      expect((await update(cover, token("cover_viewer"))).status).toBe(403);
      expect((await update(cover, await login("cover_checks", "read"))).status).toBe(403);
      expect((await update({ attachment_id: file.id })).status).toBe(404);
      expect((await update({ ...cover, attachment_id: file.id })).status).toBe(400);
      expect((await update({ url: "https://127.0.0.1/private" })).status).toBe(400);
      expect((await update({ content_base64: btoa("a PDF"), mime_type: "image/jpeg" })).status).toBe(415);
      expect(fetchImage).not.toHaveBeenCalled();
      expect((await update(cover)).status).toBe(415);
      expect(await run(wnd, "trips_show", { trip })).toMatchObject({ title, cover_url: null });
      expect((await env.MEDIA.list({ prefix: `public/covers/${trip}/` })).objects).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("links attachments to bookings, expenses and stops on REST, filters them, and rejects foreign links", async () => {
    const trip = await createTrip("files_owner");
    const other = await createTrip("files_owner");
    const expense = await json(await call("POST", `/v1/trips/${trip.id}/expenses`, { token: token("files_owner"), body: { title: "Dinner", amount: 40, spent_at: "2026-11-13T20:00:00Z" } }));
    const foreign = await json(await call("POST", `/v1/trips/${other.id}/expenses`, { token: token("files_owner"), body: { title: "Other", amount: 1, spent_at: "2026-11-13T20:00:00Z" } }));

    const receipt = await json(await upload(trip.id, "files_owner", "receipt.pdf", { "x-expense-id": expense.id, "x-kind": "receipt", "x-note": "card" }));
    expect(receipt).toMatchObject({ expense_id: expense.id, kind: "receipt", note: "card" });
    expect((await upload(trip.id, "files_owner", "bad.pdf", { "x-expense-id": foreign.id })).status).toBe(400);
    expect((await upload(trip.id, "files_owner", "bad.pdf", { "x-kind": "selfie" })).status).toBe(400);
    const plain = await json(await upload(trip.id, "files_owner", "plain.pdf"));
    expect(plain.kind).toBe("document");

    const filtered = await json(await call("GET", `/v1/trips/${trip.id}/attachments?expense_id=${expense.id}`, { token: token("files_owner") }));
    expect(filtered.map((f: { id: string }) => f.id)).toEqual([receipt.id]);
    expect((await json(await call("GET", `/v1/trips/${trip.id}/attachments?kind=receipt`, { token: token("files_owner") }))).length).toBe(1);

    const patched = await json(await call("PATCH", `/v1/trips/${trip.id}/attachments/${plain.id}`, { token: token("files_owner"), body: { expense_id: expense.id, kind: "receipt", name: "renamed.pdf" } }));
    expect(patched).toMatchObject({ expense_id: expense.id, kind: "receipt", name: "renamed.pdf" });
    expect((await call("PATCH", `/v1/trips/${trip.id}/attachments/${plain.id}`, { token: token("files_owner"), body: { expense_id: foreign.id } })).status).toBe(400);
    const cleared = await json(await call("PATCH", `/v1/trips/${trip.id}/attachments/${plain.id}`, { token: token("files_owner"), body: { expense_id: null } }));
    expect(cleared.expense_id).toBeNull();

    const bundle = await json(await call("GET", `/v1/trips/${trip.id}/bundle`, { token: token("files_owner") }));
    expect(bundle.attachments).toHaveLength(2);
  });

  it("speaks MCP: initialize with instructions, list tools, call a tool, and refuse foreign origins", async () => {
    const wnd = await login("mcp_owner");
    const headers = { accept: "application/json, text/event-stream" };
    const init = await json(await call("POST", "/mcp", {
      token: wnd, headers,
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    }));
    expect(init.result.serverInfo.name).toBe("wanderer");
    expect(init.result.instructions).toContain("trips_context");
    expect(init.result.instructions.length).toBeLessThan(1300);
    const list = await json(await call("POST", "/mcp", { token: wnd, headers, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } }));
    const names = list.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("reservations_import");
    expect(names).not.toContain("documents_read");
    const called = await json(await call("POST", "/mcp", { token: wnd, headers, body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "trips_show", arguments: { trip: "nowhere" } } } }));
    expect(called.result.isError).toBe(true);
    expect(called.result.content[0].text).toContain("No trip matches");
    const ok = await json(await call("POST", "/mcp", { token: wnd, headers, body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "whoami", arguments: {} } } }));
    expect(ok.result.structuredContent.token.scope).toBe("write");
    expect((await call("POST", "/mcp", { token: wnd, headers: { ...headers, origin: "https://evil.example" }, body: { jsonrpc: "2.0", id: 5, method: "tools/list" } })).status).toBe(403);
  });

  it("replays a retried tool write once with the same Idempotency-Key", async () => {
    const trip = await createTrip("retry_owner");
    const wnd = await login("retry_owner");
    const headers = { "idempotency-key": "retry-test-1" };
    await tool(wnd, "checklist_add", { trip: trip.id, titles: ["Adapter"] }, headers);
    const replay = await tool(wnd, "checklist_add", { trip: trip.id, titles: ["Adapter"] }, headers);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(await run(wnd, "checklist_list", { trip: trip.id })).toHaveLength(1);
  });
});

describe("D1 query budget (Workers Free: 50 per invocation)", () => {
  it("runs a 10-step apply and shifts a 20-day trip well inside the budget", async () => {
    const wnd = await login("budget_owner");
    await run(wnd, "trips_create", { title: "Long trip", start: "2026-06-01", end: "2026-06-20", timezone: "Europe/Lisbon" });

    const queries = { count: 0 };
    const response = await call("POST", "/v1/cli", {
      token: wnd,
      queries,
      body: {
        name: "apply",
        arguments: {
          steps: [
            { tool: "places_add", arguments: { trip: "Long trip", name: "Belém Tower", day: "1", time: "09:00" } },
            { tool: "places_add", arguments: { trip: "Long trip", name: "Pastéis", day: "1" } },
            { tool: "places_add", arguments: { trip: "Long trip", name: "Alfama walk", day: "2" } },
            { tool: "places_move", arguments: { trip: "Long trip", place: "Pastéis", position: 1 } },
            { tool: "checklist_add", arguments: { trip: "Long trip", titles: ["Passport", "Adapter"] } },
            { tool: "checklist_check", arguments: { trip: "Long trip", item: "passport" } },
            { tool: "days_update", arguments: { trip: "Long trip", day: "1", title: "Arrival" } },
            { tool: "notes_set", arguments: { trip: "Long trip", text: "Bring cash" } },
            { tool: "reservations_add", arguments: { trip: "Long trip", type: "lodging", title: "Hotel Synthetic", start: "2026-06-01T15:00" } },
            { tool: "places_list", arguments: { trip: "Long trip", day: "Arrival" } },
          ],
        },
      },
    });
    const result = await json(response);
    expect(result.completed, JSON.stringify(result.steps.at(-1))).toBe(10);
    expect(result.steps[9].result.map((p: { name: string }) => p.name)).toEqual(["Pastéis", "Belém Tower"]);
    expect(queries.count).toBeLessThanOrEqual(40); // 33 when written

    queries.count = 0;
    const added = await json(await call("POST", "/v1/cli", { token: wnd, queries, body: { name: "days_add", arguments: { trip: "Long trip", after: "1", title: "Sintra" } } }));
    expect(added.day).toBe(2);
    expect(queries.count).toBeLessThanOrEqual(10); // 7: auth, trips, bundle, the insert route
    const days = await run(wnd, "days_list", { trip: "Long trip" });
    expect(days).toHaveLength(21);
    expect(days[1]).toMatchObject({ day: 2, date: "2026-06-02", title: "Sintra" });
    expect(days[2]).toMatchObject({ day: 3, date: "2026-06-03", stops: 1 });
    expect(days.at(-1).date).toBe("2026-06-21");
    expect((await run(wnd, "trips_show", { trip: "Long trip" })).end_date).toBe("2026-06-21");

    queries.count = 0;
    const preview = await run(wnd, "days_remove", { trip: "Long trip", day: "1" });
    await call("POST", "/v1/cli", { token: wnd, queries, body: { name: "days_remove", arguments: { trip: "Long trip", day: "1", yes: true, revision: preview.revision } } });
    expect(queries.count).toBeLessThanOrEqual(10);
    const after = await run(wnd, "days_list", { trip: "Long trip" });
    expect(after.map((d: { date: string }) => d.date)).toEqual(days.slice(0, 20).map((d: { date: string }) => d.date));
    expect(after[0]).toMatchObject({ title: "Sintra", day: 1 });
    expect((await run(wnd, "places_list", { trip: "Long trip", unscheduled: true })).map((p: { name: string }) => p.name).sort()).toEqual(["Belém Tower", "Pastéis"]);
  });
});

describe("a whole trip through tools", () => {
  it("plans days, stops, bookings, money, files, notes, people and exports", async () => {
    const wnd = await login("tour_owner");
    const friend = await login("tour_friend");
    await call("PATCH", "/v1/me", { token: token("tour_friend"), body: { display_name: "Maya", email: "maya@example.test" } });
    const trip = await run(wnd, "trips_create", { title: "Kyoto", destination: "Kyoto, Japan", start: "2026-12-01", end: "2026-12-03", timezone: "Asia/Tokyo", currency: "JPY" });
    const friendId = (await run(friend, "whoami")).user_id;
    await env.DB.prepare("INSERT INTO trip_members (trip_id, user_id, role) VALUES (?, ?, 'editor')").bind(trip.id, friendId).run();

    // Days
    const added = await run(wnd, "days_add", { trip: "Kyoto", after: "1", title: "Nara day trip" });
    expect(added.day).toBe(2);
    let days = await run(wnd, "days_list", { trip: "Kyoto" });
    expect(days.map((d: { date: string }) => d.date)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
    expect((await run(wnd, "trips_show", { trip: "Kyoto" })).end_date).toBe("2026-12-04");
    await run(wnd, "places_add", { trip: "Kyoto", name: "Fushimi Inari", day: "3", time: "07:00" });
    await run(wnd, "places_add", { trip: "Kyoto", name: "Deer park", day: "Nara day trip" });
    await run(wnd, "places_add", { trip: "Kyoto", name: "Secret bar", day: "3", private: true });
    const removePreview = await run(wnd, "days_remove", { trip: "Kyoto", day: "2" });
    await run(wnd, "days_remove", { trip: "Kyoto", day: "2", yes: true, revision: removePreview.revision });
    days = await run(wnd, "days_list", { trip: "Kyoto" });
    expect(days).toHaveLength(3);
    expect(days[1]).toMatchObject({ day: 2, date: "2026-12-02", stops: 2 });
    expect((await run(wnd, "places_list", { trip: "Kyoto", unscheduled: true })).map((p: { name: string }) => p.name)).toEqual(["Deer park"]);
    await run(wnd, "days_update", { trip: "Kyoto", day: "2026-12-02", title: "Shrines" });

    // Stops: move, visit with cost
    await run(wnd, "places_move", { trip: "Kyoto", place: "Deer park", day: "2", position: 1 });
    const day2 = await run(wnd, "places_list", { trip: "Kyoto", day: "Shrines" });
    expect(day2.map((p: { name: string }) => p.name)).toEqual(["Deer park", "Fushimi Inari", "Secret bar"]);
    const visit = await run(wnd, "places_visit", { trip: "Kyoto", place: "Fushimi", cost: 500 });
    expect(visit.visited_at).toBeTruthy();
    expect(visit.expense.place_id).toBeTruthy();

    // Lists and guides
    await run(wnd, "lists_create", { trip: "Kyoto", title: "Maybe" });
    expect(await run(wnd, "lists_list", { trip: "Kyoto" })).toEqual([expect.objectContaining({ title: "Maybe", stops: 0 })]);
    await env.DB.prepare("INSERT INTO guides (id, title, is_published) VALUES ('guide-kyoto-1', 'Kyoto basics', 1)").run();
    await env.DB.prepare("INSERT INTO guide_places (id, guide_id, name, position) VALUES ('gp-1', 'guide-kyoto-1', 'Kinkaku-ji', 0)").run();
    expect(await run(wnd, "guides_copy", { trip: "Kyoto", guide: "Kyoto basics" })).toMatchObject({ copied: 1, list: "Kyoto basics" });

    // Bookings and flights (lookup unavailable here: saved with number + date)
    vi.stubGlobal("fetch", async () => new Response("down", { status: 500 }));
    const tracked = await run(wnd, "flights_track", { trip: "Kyoto", number: "jl 123", date: "2026-12-01" });
    vi.unstubAllGlobals();
    expect(tracked).toMatchObject({ type: "flight", title: "JL123" });
    expect(tracked.warning).toBeTruthy();
    const hotel = await run(wnd, "reservations_add", { trip: "Kyoto", type: "lodging", title: "Ryokan Synthetic", start: "2026-12-01T15:00", end: "2026-12-04T10:00", cost: 90000, files: [{ content_base64: btoa("synthetic pdf"), name: "ryokan.pdf" }] });
    expect(hotel.start_local).toBe("2026-12-01T15:00");
    expect(hotel.start_at).toBe("2026-12-01T06:00:00.000Z");
    await run(wnd, "reservations_update", { trip: "Kyoto", reservation: "Ryokan", metadata: { phone: "+81 0000" } });
    const shown = await run(wnd, "reservations_show", { trip: "Kyoto", reservation: "ryokan" });
    expect(shown.metadata.phone).toBe("+81 0000");
    expect(shown.files).toHaveLength(1);

    // Money
    const dinner = await run(wnd, "expenses_add", { trip: "Kyoto", title: "Kaiseki", amount: 30000, payer: "me", split: "shares", with: ["me", "Maya"], values: [2, 1], files: [{ content_base64: btoa("synthetic receipt"), name: "receipt.jpg" }] });
    expect(dinner.shares.map((s: { amount: number }) => s.amount)).toEqual([20000, 10000]);
    await run(wnd, "expenses_update", { trip: "Kyoto", expense: "Kaiseki", amount: 33000 });
    const shownDinner = await run(wnd, "expenses_show", { trip: "Kyoto", expense: "Kaiseki" });
    expect(shownDinner.shares.map((s: { amount: number }) => s.amount)).toEqual([22000, 11000]);
    expect(shownDinner.receipts).toHaveLength(1);
    const balances = await run(wnd, "balances", { trip: "Kyoto" });
    expect(balances.payments).toEqual([expect.objectContaining({ from: friendId, amount: 11000 + 250 })]);
    await run(friend, "settle_up", { trip: "Kyoto", from: "me", to: "Traveler", amount: 11250 });
    expect((await run(wnd, "balances", { trip: "Kyoto" })).payments).toEqual([]);
    await run(wnd, "budget_set", { trip: "Kyoto", amount: 100000 });
    const budget = await run(wnd, "budget_show", { trip: "Kyoto" });
    expect(budget).toMatchObject({ budget: 100000, spent: 33500, left: 66500 });
    expect((await run(wnd, "spend_summary", { trip: "Kyoto", by: "person" })).total).toBe(33500);
    expect(await run(wnd, "receipts_list", { trip: "Kyoto", expense: "Kaiseki" })).toHaveLength(1);

    // Files
    const files = await run(wnd, "files_list", { trip: "Kyoto" });
    expect(files).toHaveLength(2);
    await run(wnd, "files_update", { trip: "Kyoto", file: "receipt.jpg", expense: "none", kind: "document" });
    expect((await run(wnd, "files_list", { trip: "Kyoto", kind: "receipt" }))).toHaveLength(0);
    const got = await run(wnd, "files_get", { trip: "Kyoto", file: "receipt" });
    expect(got.url).toContain("/media/trips/");
    expect(got.data_base64).toBe(btoa("synthetic receipt"));

    // Checklist, notes, people, only-you, history, export
    await run(wnd, "checklist_add", { trip: "Kyoto", titles: ["JR pass", "Yen"] });
    await run(wnd, "checklist_check", { trip: "Kyoto", item: "jr pass" });
    expect((await run(wnd, "checklist_list", { trip: "Kyoto" })).filter((c: { done: boolean }) => c.done)).toHaveLength(1);
    await run(wnd, "notes_set", { trip: "Kyoto", text: "Bring cash" });
    await run(wnd, "notes_set", { trip: "Kyoto", text: "Shoes off indoors", append: true });
    expect((await run(wnd, "notes_show", { trip: "Kyoto" })).notes).toBe("Bring cash\nShoes off indoors");
    expect((await run(wnd, "members_list", { trip: "Kyoto" }))).toHaveLength(2);
    const invite = await run(wnd, "invites_create", { trip: "Kyoto", email: "alex@example.test", role: "viewer" });
    expect(invite.link).toContain("/invite/");
    const revoke = await run(wnd, "invites_revoke", { trip: "Kyoto", invite: "alex@example.test" });
    await run(wnd, "invites_revoke", { trip: "Kyoto", invite: "alex@example.test", yes: true, revision: revoke.revision });
    expect(await run(wnd, "invites_list", { trip: "Kyoto" })).toHaveLength(0);
    expect((await run(wnd, "share_link", { trip: "Kyoto" })).url).toContain("/s/");
    await run(friend, "personal_hide", { trip: "Kyoto", reservation: "Ryokan" });
    await run(friend, "personal_override", { trip: "Kyoto", place: "Fushimi Inari", fields: { notes: "go at dawn" } });
    const personal = await run(friend, "personal_list", { trip: "Kyoto" });
    expect(personal.hidden).toEqual([expect.objectContaining({ title: "Ryokan Synthetic" })]);
    expect(personal.overrides[0].fields).toEqual({ notes: "go at dawn" });
    await run(friend, "personal_restore", { trip: "Kyoto", reservation: "Ryokan" });
    expect((await run(friend, "personal_list", { trip: "Kyoto" })).hidden).toHaveLength(0);
    await run(wnd, "visited_add", { country: "jp", city: "Kyoto", year: 2026 });
    const removeVisit = await run(wnd, "visited_remove", { visited: "JP" });
    await run(wnd, "visited_remove", { visited: "JP", yes: true, revision: removeVisit.revision });
    expect(await run(wnd, "visited_list")).toHaveLength(0);

    const context = await run(wnd, "trips_context", { trip: "Kyoto" });
    expect(context.days[1].stops.map((s: { name: string }) => s.name)).toContain("Secret bar");
    expect(context.money.spent).toBe(33500);
    expect((await run(friend, "trips_context", { trip: "Kyoto" })).days[1].stops.map((s: { name: string }) => s.name)).not.toContain("Secret bar");
    const markdown = await run(wnd, "trips_export", { trip: "Kyoto" });
    expect(markdown.content).toContain("## Day 2 — 2026-12-02: Shrines");
    const ics = await run(wnd, "trips_export", { trip: "Kyoto", format: "ics" });
    expect(ics.content).toContain("SUMMARY:Ryokan Synthetic");
    expect((await run(wnd, "trips_list", { when: "all" })).some((t: { title: string }) => t.title === "Kyoto")).toBe(true);
    expect((await run(wnd, "agenda", { trip: "Kyoto" })).items).toBeDefined();
    expect((await run(wnd, "updates", { trip: "Kyoto" })).updates).toBeDefined();
  });
});

describe("bearer forms", () => {
  it("accepts a wnd_ token without the Bearer prefix, and nothing else that way", async () => {
    const wnd = await login("bare_owner");
    expect((await call("GET", "/v1/trips", { token: null, headers: { authorization: wnd } })).status).toBe(200);
    expect((await call("GET", "/v1/trips", { token: null, headers: { authorization: "test:bare_owner" } })).status).toBe(401);
  });
});

it("tracks sponsored tickets and exchange cash once, in each airport's local time", async () => {
  const wnd = await login("ticket_owner");
  const trip = "ledgerly:LD-93";
  await run(wnd, "trips_create", { title: "West coast", timezone: "America/Los_Angeles", ledgerly_id: "LD-93", travelers: ["Sam"] });
  const westCoast = await run(wnd, "trips_show", { trip });
  expect(westCoast.travelers).toEqual(["Sam"]);
  const flight = { trip, type: "flight", title: "RDU to LAX", cost: 500, start: "2026-12-15T19:07", end: "2026-12-15T22:12",
    from: "RDU", to: "LAX", confirmation: "ABC", metadata: { flight_number: "AA123" }, notes: "Long internal details", important_note: "Seat 14C" };
  const booking = await run(wnd, "reservations_add", flight);
  const [listed] = await run(wnd, "reservations_list", { trip });
  expect(listed.important_note).toBe("Seat 14C");
  expect(listed.notes).toBeUndefined();
  expect((await run(wnd, "reservations_show", { trip, reservation: booking.id })).notes).toBe(flight.notes);
  expect(booking).toMatchObject({ start_local: flight.start, end_local: flight.end, start_at: "2026-12-16T00:07:00.000Z" });
  expect((await tool(wnd, "reservations_add", flight)).status).toBe(409);
  expect((await tool(wnd, "flights_track", { trip, number: "AA123", date: "2026-12-15" })).status).toBe(409);
  const changed = await run(wnd, "reservations_update", { trip, reservation: booking.id, departure_timezone: "America/Chicago" });
  expect(changed.start_local).toBe("2026-12-15T18:07");
  expect(await run(wnd, "budget_show", { trip })).toMatchObject({ trip_total: 500, spent: 0 });
  const original = await run(wnd, "expenses_add", { trip, title: "Ticket", amount: 500, category: "flights", reservation: booking.id });
  await run(wnd, "expenses_update", { trip, expense: original.id, external_payer: "Work", passenger: "Sam", ticket_number: "001" });
  expect(await run(wnd, "expenses_show", { trip, expense: original.id })).toMatchObject({
    paid_by: null, payer: "Work", category: "flights", shares: [], ticket_number: "001", passenger: "Sam",
  });
  expect(await run(wnd, "expenses_list", { trip, external_payer: "work" })).toMatchObject([{ id: original.id }]);
  const change = { trip, title: "Change", amount: 61.19, reservation: booking.id, category: "flights", passenger: "Sam",
    exchanged_ticket_number: "001", ticket_number: "002", credit_applied: 500, card_label: "Visa 1234", reimbursement: "pending" };
  await run(wnd, "expenses_add", change);
  expect(await run(wnd, "spend_summary", { trip, by: "payer" })).toMatchObject({
    trip_total: 561.19, actual: 561.19, paid_by_you: 61.19, reimbursement_pending: 61.19, paid_by_others: 500,
    groups: [{ key: "Work", amount: 500 }, { key: "you", amount: 61.19 }],
  });
  await call("PATCH", `/v1/trips/${westCoast.id}/expenses/${original.id}`, {
    token: wnd, body: { spent_at: "2026-01-02" },
  });
  expect((await run(wnd, "spend_summary", { trip, by: "day" })).groups).toContainEqual({ key: "2026-01-02", amount: 500 });
  await run(wnd, "expenses_update", { trip, expense: "Change", reimbursement: "reimbursed" });
  expect(await run(wnd, "budget_show", { trip })).toMatchObject({ out_of_pocket: 0, reimbursed: 61.19 });
  expect((await run(wnd, "balances", { trip })).balances).toEqual([expect.objectContaining({ net: 0 })]);
  await run(wnd, "expenses_update", { trip, expense: "Change", reimbursement: "none" });
  expect((await run(wnd, "balances", { trip })).balances).toEqual([expect.objectContaining({ net: 0 })]);
  expect((await tool(wnd, "expenses_add", { ...change, card_label: "1234 5678 9012 3456" })).status).toBe(400);
  const other = await createTrip("ticket_owner");
  expect((await call("POST", `/v1/trips/${other.id}/expenses`, { token: wnd, body: {
    title: "Cross-trip", amount: 1, reservation_id: booking.id,
  } })).status).toBe(400);
});

it("separates multiple contributions from the shares members owe", async () => {
  const wnd = await login("mixed");
  const { id: trip } = await createTrip("mixed");
  const mate = await seedProfile("Maya");
  await addMember(trip, mate);
  const payers = [{ payer: "me", amount: 80 }, { payer: "Maya", amount: 26.6 }, { external_payer: "Club", amount: 200 }];
  const fare = await run(wnd, "expenses_add", { trip, title: "Fare", amount: 306.6, subcategory: "flights", payers });
  expect(fare.category).toBe("flights");
  expect(fare.shares.map((s: any) => s.amount)).toEqual([53.3, 53.3]);
  expect(await run(wnd, "balances", { trip })).toMatchObject({ payments: [{ from: mate, amount: 26.7 }] });
  expect(await run(wnd, "spend_summary", { trip, by: "payer" })).toMatchObject({
    paid_by_you: 80, paid_by_others: 226.6, trip_total: 306.6,
    groups: [{ key: "Club", amount: 200 }, { key: "you", amount: 80 }, { key: "Maya", amount: 26.6 }],
  });
  expect((await run(wnd, "spend_summary", { trip, by: "person" })).groups.map((g: any) => g.amount)).toEqual([200, 53.3, 53.3]);
  expect(await run(wnd, "expenses_list", { trip, payer: "Maya", external_payer: "club" })).toMatchObject([{ id: fare.id }]);
  const update = { trip, expense: fare.id };
  for (const change of [{ amount: 307 }, { payers: payers.slice(1) }, { payers: [...payers.slice(0, 2), { payer: "me", amount: 200 }] },
    { split: "exact", with: ["Maya"], values: [306.6] }]) {
    expect((await tool(wnd, "expenses_update", { ...update, ...change })).status).toBe(400);
  }
  const foreign = await seedProfile("outside_team");
  const edit = (body: object) => call("PATCH", '/v1/trips/' + trip + '/expenses/' + fare.id, { token: wnd, body });
  for (const body of [
    { payers: [{ user_id: foreign, amount: 306.6 }] },
    { paid_by: null, amount: 307 },
    { paid_by: "" },
    { split_with: [mate, mate.toUpperCase()] },
    { split_with: [], splits: [{ user_id: mate, amount: 106.6 }] },
    { paid_by: mate, splits: [{ user_id: mate, amount: 106.6 }] },
  ]) {
    expect((await edit(body)).status, JSON.stringify(body)).toBe(400);
  }
  // Older clients echo the two empty single-payer fields on edits.
  expect(await json(await edit({ paid_by: null, external_payer: null, notes: "Receipt attached" })))
    .toMatchObject({ payers: fare.payers, notes: "Receipt attached" });
  expect(await json(await edit({ splits: [{ user_id: mate, amount: 106.6 }] }))).toMatchObject({ split_with: [mate] });
  expect((await run(wnd, "balances", { trip })).payments).toMatchObject([{ from: mate, amount: 80 }]);
  await run(wnd, "expenses_update", { ...update, notes: "Shared taxi", subcategory: "none" });
  expect(await run(wnd, "expenses_show", update)).toMatchObject({ category: "transport", amount: 306.6, payers: [
    { amount: 80 }, { amount: 26.6 }, { amount: 200 },
  ] });
  await run(wnd, "expenses_update", { ...update, split: "as_paid" });
  await run(wnd, "expenses_update", { ...update, payers: [
    { payer: "me", amount: 100 }, { payer: "Maya", amount: 6.6 }, { external_payer: "Club", amount: 200 },
  ] });
  expect((await run(wnd, "balances", { trip })).payments).toEqual([]);
  expect(await run(wnd, "expenses_list", { trip })).toMatchObject([{ id: fare.id, split: "as_paid" }]);
  await run(wnd, "expenses_update", { ...update, external_payer: "Club", external_payer_amount: 250, with: ["me"] });
  expect(await run(wnd, "budget_show", { trip })).toMatchObject({ paid_by_you: 56.6, paid_by_others: 250, spent: 306.6 });
  expect((await run(wnd, "balances", { trip })).payments).toEqual([]);
  await run(wnd, "expenses_update", { ...update, external_payer_amount: 200 });
  expect(await run(wnd, "expenses_show", update)).toMatchObject({
    payers: [{ amount: 106.6 }, { external_payer: "Club", amount: 200 }], shares: [{ amount: 106.6 }],
  });
  expect(await json(await call("PATCH", `/v1/trips/${trip}/expenses/${fare.id}`, {
    token: wnd, body: { external_payer_amount: 250 },
  }))).toMatchObject({ payers: [{ amount: 56.6 }, { external_payer: "Club", amount: 250 }] });
  await run(wnd, "expenses_update", { ...update, reimbursement: "reimbursed" });
  expect(await run(wnd, "budget_show", { trip })).toMatchObject({ out_of_pocket: 0, reimbursed: 56.6 });
});

it("keeps one fare on both legs and one receipt on multiple expenses, even after unlinking or deleting one", async () => {
  const wnd = await login("return_trip");
  const { id: trip } = await createTrip("return_trip");
  const base = `/v1/trips/${trip}`;
  const outbound = await run(wnd, "reservations_add", { trip, title: "Outbound", cost: 300 });
  const back = await run(wnd, "reservations_add", { trip, title: "Return", cost: 300, metadata: { seat: "3B", cabin: "main" }, important_note: "Board early" });
  const fare = await run(wnd, "expenses_add", { trip, title: "Fare", amount: 306.6, reservation: outbound.id });
  const bag = await run(wnd, "expenses_add", { trip, title: "Bag", amount: 25, reservation_ids: [outbound.id, back.id] });
  const updated = await run(wnd, "reservations_update", { trip, reservation: back.id, expense_ids: [fare.id, bag.id],
    metadata: { seat: null }, important_note: "" });
  expect(updated.expense_ids.sort()).toEqual([fare.id, bag.id].sort());
  expect(updated.metadata).toEqual({ cabin: "main" });
  for (const reservation of [outbound.id, back.id]) {
    const booking = await run(wnd, "reservations_show", { trip, reservation });
    expect(booking.expense_ids).toHaveLength(2);
    expect(booking.expenses).toContainEqual(expect.objectContaining({ id: fare.id, title: "Fare", amount: 306.6 }));
  }
  expect((await run(wnd, "expenses_show", { trip, expense: fare.id })).reservation_ids).toEqual([outbound.id, back.id]);
  expect(await run(wnd, "budget_show", { trip })).toMatchObject({ spent: 331.6, trip_total: 331.6, unlinked_bookings: 0 });

  const { attached: [file] } = await run(wnd, "receipts_add", { trip, expense_ids: [fare.id, bag.id],
    files: [{ name: "both.pdf", content_base64: btoa("synthetic receipt") }] });
  expect((await json(await call("GET", `${base}/attachments?expense_id=${bag.id}`, { token: wnd }))))
    .toMatchObject([{ id: file.id, expense_ids: [fare.id, bag.id] }]);
  await run(wnd, "files_update", { trip, file: file.id, expense_ids: [bag.id] });
  await run(wnd, "receipts_add", { trip, expense: fare.id, files: [{ attachment_id: file.id }] });
  expect((await run(wnd, "receipts_list", { trip }))).toMatchObject([{ id: file.id, expense_ids: [bag.id, fare.id] }]);
  const other = await createTrip("return_trip");
  const foreign = await run(wnd, "expenses_add", { trip: other.id, title: "Other", amount: 2 });
  for (const path of [`attachments/${file.id}`, `reservations/${back.id}`]) {
    expect((await call("PATCH", `${base}/${path}`, { token: wnd, body: { expense_ids: [fare.id, foreign.id] } })).status).toBe(400);
  }
  await run(wnd, "reservations_update", { trip, reservation: outbound.id, expense_ids: [] });
  await call("DELETE", `${base}/expenses/${bag.id}`, { token: wnd });
  expect(await run(wnd, "expenses_show", { trip, expense: fare.id })).toMatchObject({
    reservation_id: back.id, reservation_ids: [back.id], receipts: [{ id: file.id, expense_ids: [fare.id] }],
  });
  expect((await run(wnd, "reservations_show", { trip, reservation: back.id })).expense_ids).toEqual([fare.id]);
  expect((await run(wnd, "budget_show", { trip })).trip_total).toBe(606.6);
});

it("keeps payment methods with each contribution and shows the split without double counting", async () => {
  const wnd = await login("paycheck");
  const { id: trip, currency } = await createTrip("paycheck");
  const payers = [
    { payer: "me", amount: 56.6, payment_method: "Paycheck deduction" },
    { external_payer: "Work", amount: 250, payment_method: "Corporate card" },
  ];
  const args = { trip, title: "Fare", amount: 306.6, payers };
  const { id: expense } = await run(wnd, "expenses_add", args);
  expect(await run(wnd, "expenses_list", { trip })).toMatchObject([{
    payer: `you (56.60 ${currency}) + Work (250.00 ${currency})`,
    payers: [{ payment_method: "Paycheck deduction" }, payers[1]],
  }]);
  expect(await run(wnd, "spend_summary", { trip, by: "payer" })).toMatchObject({
    total: 306.6, groups: [{ key: "Work", amount: 250 }, { key: "you", amount: 56.6 }],
  });
  await run(wnd, "expenses_update", { trip, expense, external_payer_amount: 200 });
  expect((await run(wnd, "expenses_show", { trip, expense })).payers).toMatchObject([
    { amount: 106.6, payment_method: "Paycheck deduction" }, { amount: 200, payment_method: "Corporate card" },
  ]);
  const edited = await run(wnd, "expenses_update", { trip, expense, payers: [
    { external_payer: "Work", amount: 250 }, { payer: "me", amount: 56.6, payment_method: "" },
  ] });
  expect(edited.payers[0].payment_method).toBe("Corporate card");
  expect(edited.payers[1].payment_method).toBeUndefined();
  expect((await tool(wnd, "expenses_add", {
    ...args, payers: [{ ...payers[0], payment_method: "4111 1111 1111 1111" }, payers[1]],
  })).status).toBe(400);
});

it("tracks guest debt and settlements without creating accounts or sharing guests across trips", async () => {
  const wnd = await login("family");
  const { id: trip, owner_id } = await createTrip("family");
  await run(wnd, "trips_update", { trip, travelers: ["Mom", "Dad"] });
  const guest = await run(wnd, "guests_add", { trip, name: "Mom" });
  expect(await run(wnd, "members_list", { trip })).toContainEqual(guest);
  expect((await tool(wnd, "guests_add", { trip, name: " mom " })).status).toBe(409);
  expect(await env.DB.prepare("SELECT 1 FROM trip_members WHERE user_id = ?").bind(guest.user_id).first()).toBeNull();
  const fare = await run(wnd, "expenses_add", { trip, title: "Taxi", amount: 40, payer: "Mom" });
  expect(fare.shares).toHaveLength(2);
  expect((await run(wnd, "balances", { trip })).payments).toMatchObject([{ from_name: "you", to_name: "Mom", amount: 20 }]);
  await run(wnd, "settle_up", { trip, from: "me", to: guest.user_id, amount: 20 });
  expect((await run(wnd, "balances", { trip })).payments).toEqual([]);
  await run(wnd, "expenses_add", { trip, title: "Gift", amount: 5, external_payer: "Mom" });
  const summary = await run(wnd, "spend_summary", { trip, by: "payer" });
  expect(summary.groups.map((g: any) => g.amount)).toEqual([40, 5]);
  const other = await createTrip("family");
  expect((await call("POST", `/v1/trips/${other.id}/settlements`, {
    token: wnd, body: { from_user: owner_id, to_user: guest.user_id, amount: 10, settled_at: "2026-11-12" },
  })).status).toBe(400);
  await env.DB.prepare("DELETE FROM trips WHERE id = ?").bind(trip).run();
  expect(await env.DB.prepare("SELECT 1 FROM profiles WHERE id = ?").bind(guest.user_id).first()).toBeNull();
});

it("previews, deduplicates and plans suggestions via the tool catalog", async () => {
  const wnd = await login("suggestion_tools");
  const trip = (await createTrip("suggestion_tools")).id;
  const place = "Courtyard";
  await run(wnd, "lists_create", { trip, title: "Games" });
  await env.DB.prepare("INSERT INTO place_search_cache(query,payload,expires_at) VALUES (?,?,?)")
    .bind("courtyard, lisbon, portugal", JSON.stringify([{ display_name: "Courtyard, Lisbon", lat: "38.72", lon: "-9.15" }]), Date.now() + 60000).run();
  const batch = { trip, list: "Games", lookup: true, suggestions: [{ name: place, tags: [" Chess "] }, { name: "COURTYARD" }] };
  const preview = await run(wnd, "suggestions_add", { ...batch, dry_run: true });
  expect(preview.requests).toHaveLength(1);
  expect(preview.requests[0].body).toMatchObject([{ status: "suggested", tags: ["chess"] }]);
  expect(preview.requests[0].body[0].lat).toBeUndefined();
  expect(preview.result.lookup_skipped).toBeTruthy();
  expect(await run(wnd, "places_list", { trip, status: "all" })).toEqual([]);
  expect(await run(wnd, "suggestions_add", batch)).toMatchObject({ added: 1, skipped: ["COURTYARD"] });
  async function mcp(name: string, args: object) {
    const reply = await json(await call("POST", "/mcp", {
      token: wnd, headers: { accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    }));
    expect(reply.result.isError).not.toBe(true);
    return JSON.parse(reply.result.content[0].text);
  }
  const ref = { trip, place };
  const discussion = () => mcp("suggestions_comments_list", ref);
  const commentArgs = { ...ref, body: "Open late" };
  expect(await mcp("suggestions_vote", { ...ref, vote: "down", dry_run: true }))
    .toMatchObject({ requests: [{ method: "PUT", body: { value: -1 } }] });
  await mcp("suggestions_comment_add", { ...commentArgs, dry_run: true });
  expect(await discussion()).toEqual([]);
  const comment = await mcp("suggestions_comment_add", commentArgs);
  const deletion = { ...ref, comment: comment.id.slice(0, 8) };
  const deletePreview = await mcp("suggestions_comment_delete", deletion);
  expect(deletePreview).toMatchObject({ preview: true, before: comment });
  const confirm = { ...deletion, yes: true, revision: deletePreview.revision };
  expect(await mcp("suggestions_comment_delete", { ...confirm, dry_run: true }))
    .toMatchObject({ dry_run: true, requests: [], result: { preview: true } });
  expect((await tool(wnd, "suggestions_comment_delete", { ...confirm, revision: "0".repeat(32) })).status).toBe(409);
  expect(await discussion()).toEqual([comment]);
  expect(await run(wnd, "places_list", { trip, status: "suggested" }))
    .toMatchObject([{ my_vote: 0, upvotes: 0, downvotes: 0, score: 0, comment_count: 1 }]);
  for (const [vote, value] of Object.entries({ up: 1, down: -1, clear: 0 })) {
    expect(await mcp("suggestions_vote", { ...ref, vote })).toMatchObject({ my_vote: value, score: value });
  }
  expect(await mcp("suggestions_comment_delete", confirm)).toMatchObject({ applied: true });
  expect(await discussion()).toEqual([]);
  expect(await run(wnd, "places_list", { trip })).toEqual([]);
  expect(await run(wnd, "lists_list", { trip })).toMatchObject([{ stops: 0, suggestions: 1 }]);
  expect(await run(wnd, "places_list", { trip, status: "suggested", list: "Games" }))
    .toMatchObject([{ name: place, lat: 38.72, lng: -9.15, address: "Courtyard, Lisbon" }]);
  expect((await run(wnd, "trips_export", { trip, format: "json" })).content).not.toContain(place);
  await run(wnd, "places_update", { trip, place, add_tags: ["coffee"], remove_tags: ["Chess"] });
  expect(await run(wnd, "tags_list", { trip, status: "suggested" })).toEqual([{ tag: "coffee", count: 1 }]);
  await run(wnd, "suggestions_dismiss", { trip, place });
  expect(await run(wnd, "lists_list", { trip })).toMatchObject([{ stops: 0, suggestions: 0 }]);
  expect(await run(wnd, "suggestions_add", batch)).toMatchObject({ added: 0 });
  await run(wnd, "suggestions_dismiss", { trip, place, restore: true });
  expect(await run(wnd, "places_list", { trip, status: "suggested", tags: ["coffee"] })).toHaveLength(1);
  expect(await run(wnd, "suggestions_promote", { trip, place, time: "2026-11-12T12:00:00Z" }))
    .toMatchObject({ day_id: null, start_time: null, end_time: null });
  const exported = JSON.parse((await run(wnd, "trips_export", { trip, format: "json" })).content);
  expect(exported.places[0]).not.toHaveProperty("my_vote");
  expect(await run(wnd, "places_list", { trip, unscheduled: true })).toMatchObject([{ name: place, status: "planned", day_id: null }]);
  expect(await run(wnd, "lists_list", { trip })).toMatchObject([{ stops: 1, suggestions: 0 }]);
  await run(wnd, "places_add", { trip, name: "Lunch", day: "1" });
  await run(wnd, "places_add", { trip, name: "Bakery", status: "suggested" });
  await run(wnd, "suggestions_promote", { trip, place: "Bakery", day: "1", time: "15:00" });
  expect(await run(wnd, "places_list", { trip, day: "1" })).toMatchObject([
    { name: "Lunch", position: 0 }, { name: "Bakery", position: 1, time_local: "2026-11-12T15:00" },
  ]);
  expect(await run(wnd, "places_update", { trip, place: "Bakery", status: "dismissed" }))
    .toMatchObject({ day_id: null, start_time: null, end_time: null });
  const removal = await run(wnd, "places_remove", { trip, place: "Bakery" });
  expect(removal).toMatchObject({ preview: true, before: { status: "dismissed" } });
  expect(await run(wnd, "places_remove", { trip, place: "Bakery", yes: true, revision: removal.revision }))
    .toMatchObject({ applied: true });
  expect(await run(wnd, "places_list", { trip, status: "dismissed" })).toEqual([]);
  await run(wnd, "places_add", { trip, name: "Garden", private: true });
  expect(await run(wnd, "suggestions_add", { trip, suggestions: [{ name: "Garden" }] })).toMatchObject({ added: 1 });
});

describe("trip place lookup", () => {
  afterEach(() => vi.unstubAllGlobals());

  const address = "1436 2nd St, Santa Monica, CA 90401";
  const local = { display_name: "Santa Monica, California", lat: "34.0143194", lon: "-118.4965074" };
  const far = { display_name: "California Pizza Kitchen, Stamford, Connecticut", lat: "41.3", lon: "-72.9" };

  const sanDiego = { display_name: "San Diego, California", lat: "32.72", lon: "-117.17" };

  async function setup(results: Record<string, object[]>, advanceClock?: () => void) {
    const wnd = await login("lookup_owner");
    const trip = (await createTrip("lookup_owner")).id;
    await env.DB.prepare("UPDATE trips SET destination=? WHERE id=?")
      .bind("California (Los Angeles, San Diego, Terranea)", trip).run();
    await env.DB.exec("DELETE FROM place_search_cache; UPDATE place_search_gate SET requested_at=0");
    const fetcher = vi.fn(async (url: URL) => {
      advanceClock?.();
      return Response.json(results[url.searchParams.get("q")!] ?? []);
    });
    vi.stubGlobal("fetch", fetcher);
    return { wnd, trip, fetcher };
  }

  it("retries a busy gate and uses the supplied street address for a suggestion", async () => {
    const { wnd, trip, fetcher } = await setup({ [address]: [local] });
    await env.DB.prepare("UPDATE place_search_gate SET requested_at=?").bind(Date.now()).run();
    const result = await run(wnd, "suggestions_add", {
      trip, lookup: true, suggestions: [{ name: "Smalls LA Cafe", address, lat: 34 }],
    });
    expect(fetcher.mock.calls[0][0].searchParams.get("q")).toBe("Smalls LA Cafe, California");
    expect(result).toMatchObject({ unresolved: [], suggestions: [{ address, lat: 34, lng: -118.4965074 }] });
  });

  it("uses the cleaned hint for stops and selects a nearby result over a distant first hit", async () => {
    const { wnd, trip } = await setup({ "Getty Center, California": [far, sanDiego, { ...local, display_name: "Getty Center, LA" }] });
    await run(wnd, "suggestions_add", { trip, suggestions: [{ name: "Pin", lat: 34, lng: -118 }] });
    expect(await run(wnd, "places_add", { trip, name: "Getty Center", lookup: true }))
      .toMatchObject({ address: "Getty Center, LA", lat: 34.0143194, lng: -118.4965074 });
  });

  it("accepts a San Diego address despite a Santa Monica centroid", async () => {
    const address = "910 N Harbor Dr, San Diego, CA 92101";
    const { wnd, trip } = await setup({ [address]: [far, sanDiego] });
    await run(wnd, "places_add", { trip, name: "Pier", lat: 34.01, lng: -118.49 });
    expect(await run(wnd, "suggestions_add", { trip, lookup: true, suggestions: [{ name: "USS Midway", address }] }))
      .toMatchObject({ unresolved: [], suggestions: [{ address, lat: 32.72, lng: -117.17 }] });
  });

  it.each([
    ["Ocean Ave between Alta Ave and Palisades Ave, Santa Monica, CA 90401", "Ocean Ave, Santa Monica, CA 90401"],
    [address, "1436 2nd St, Santa Monica, CA"],
    [address, "1436 2nd St, Santa Monica"],
  ])("simplifies the address to %s → %s without altering the original", async (address, query) => {
    const { wnd, trip } = await setup({ [query]: [local] });
    expect(await run(wnd, "places_add", { trip, lookup: true, name: "Cafe", address }))
      .toMatchObject({ address, lat: 34.0143194, lng: -118.4965074 });
  });

  it("retries a parenthetical name with the trip hint and preserves the full name", async () => {
    const name = "In-N-Out Burger (Sepulveda near LAX)";
    const { wnd, trip } = await setup({ "In-N-Out Burger, California": [local] });
    expect(await run(wnd, "places_add", { trip, lookup: true, name }))
      .toMatchObject({ name, lat: 34.0143194, lng: -118.4965074 });
  });

  it("gives the last of 25 suggestions a search before early misses exhaust the budget", async () => {
    let now = Date.now();
    const { wnd, trip, fetcher } = await setup({ "Cafe 25, California": [local] }, () => { now += 1150; });
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const suggestions = Array.from({ length: 25 }, (_, i) => ({
        name: `Cafe ${i + 1}`, address: `${i + 1} Main St, Santa Monica, CA 90401`,
      }));
      const result = await run(wnd, "suggestions_add", { trip, lookup: true, suggestions });
      expect(result.unresolved).toEqual(suggestions.slice(0, 24).map(s => s.name));
      expect(result.suggestions[24]).toMatchObject({ name: "Cafe 25", lat: 34.0143194 });
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(44);
    } finally { clock.mockRestore(); }
  });

  it("backfills a dismissed suggestion from its existing address and skips dry runs", async () => {
    const place = "Hostel";
    const { wnd, trip, fetcher } = await setup({ "Hostel, California": [far], [address]: [local] });
    await run(wnd, "suggestions_add", { trip, suggestions: [{ name: place, address }] });
    await run(wnd, "suggestions_dismiss", { trip, place });
    const args = { trip, place, lookup: true };
    expect(await run(wnd, "places_update", { ...args, dry_run: true })).toMatchObject({ requests: [], result: { lookup_skipped: true } });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await run(wnd, "places_update", args)).toMatchObject({ status: "dismissed", address, lat: 34.0143194, lng: -118.4965074 });
  });

  it("tries the bare name for private stops and leaves distant misses unresolved", async () => {
    const place = "Griffith Observatory";
    const { wnd, trip } = await setup({ [place]: [far, local], "Unknown": [far] });
    await run(wnd, "places_add", { trip, name: place, private: true });
    expect(await run(wnd, "places_update", { trip, place, lookup: true, lng: -118 }))
      .toMatchObject({ lat: 34.0143194, lng: -118 });
    await run(wnd, "places_add", { trip, name: "Unknown" });
    expect(await run(wnd, "places_update", { trip, place: "Unknown", lookup: true })).toMatchObject({ lookup_unresolved: true });
  });
});
