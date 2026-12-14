import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diffFlights, recordFlightEvents } from "../src/flightEvents";
import { watchFlights } from "../src/flightWatch";
import { normalizeFlight } from "../src/flights";
import { addMember, call, createTrip, json, seedProfile, token } from "./helpers";

let calls: string[] = [];
let gate = "A10";
let delayMinutes = 25;

/** Departure times the fake API reports, where a test needs them to match the booking exactly. */
const departures = new Map<string, Date>();

function payload(number: string, date: string) {
  const booked = departures.get(number);
  const scheduled = booked?.toISOString() ?? `${date}T09:00:00Z`;
  const estimate = new Date(Date.parse(scheduled) + delayMinutes * 60_000).toISOString();
  return [{
    number, status: "Expected", airline: { name: "Synthetic Air", iata: "SY" },
    departure: { airport: { iata: "LHR" }, scheduledTime: { utc: scheduled }, revisedTime: { utc: estimate }, terminal: "5", gate },
    arrival: { airport: { iata: "LIS" }, scheduledTime: { utc: `${date} 11:35Z` } },
  }];
}

const soon = () => new Date(Date.now() + 6 * 3600_000);
const dateOf = (d: Date) => d.toISOString().slice(0, 10);

beforeEach(async () => {
  await env.DB.exec("DELETE FROM flight_cache; DELETE FROM flight_usage; DELETE FROM flight_events; DELETE FROM reservations; DELETE FROM private_reservations;");
  calls = [];
  departures.clear();
  gate = "A10";
  delayMinutes = 25;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const match = String(input).match(/Number\/(\w+)\/([\d-]+)/)!;
    // "XX" flights do not exist: AeroDataBox answers 204.
    if (match[1].startsWith("XX")) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(payload(match[1], match[2])), { headers: { "content-type": "application/json" } });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function flightTrip(owner: string, number: string, when: Date) {
  const trip = await createTrip(owner);
  await call("POST", `/v1/trips/${trip.id}/reservations`, {
    token: token(owner),
    body: { type: "flight", title: number, start_at: when.toISOString(), metadata: { flight_number: number, flight_date: dateOf(when) } },
  });
  return trip;
}

describe("flight change events", () => {
  it("diffs gate, delay, cancellation and landing", () => {
    const date = "2026-12-20";
    const base = normalizeFlight(payload("SY1", date)[0], "SY1", date);
    expect(diffFlights(base, base)).toBeNull();
    const moved = normalizeFlight({ ...payload("SY1", date)[0], departure: { ...payload("SY1", date)[0].departure, gate: "B12", revisedTime: { utc: `${date} 09:40Z` } } }, "SY1", date);
    const diff = diffFlights(base, moved)!;
    expect(diff.kind).toBe("delay");
    expect(diff.summary).toBe("SY1 to LIS now departs 09:40 UTC (40 min late), gate B12");
    expect(diff.changes.map((c) => c.field).sort()).toEqual(["departure_gate", "departure_time"]);
    expect(diffFlights(base, { ...base, status: "Canceled", status_label: "Cancelled" })!.kind).toBe("cancelled");
    expect(diffFlights(base, { ...base, status: "Arrived", status_label: "Landed" })!.kind).toBe("landed");
  });

  it("the cron refreshes stale flights, records events and does nothing without budget", async () => {
    const when = soon();
    departures.set("SY1", when);
    await flightTrip("watch_owner", "SY1", when);
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(1);
    // Nothing to compare with yet: no event.
    expect((await env.DB.prepare("SELECT count(*) AS n FROM flight_events").first<{ n: number }>())!.n).toBe(0);

    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z', attempted_at = '2000-01-01T00:00:00.000Z'");
    gate = "C3";
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(2);
    const event = await env.DB.prepare("SELECT kind, summary FROM flight_events").first<{ kind: string; summary: string }>();
    expect(event).toMatchObject({ kind: "gate" });
    expect(event!.summary).toContain("gate C3");

    // Budget spent: no call, no event.
    await env.DB.prepare("UPDATE flight_usage SET units = 1000").run();
    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z', attempted_at = '2000-01-01T00:00:00.000Z'");
    gate = "D4";
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(2);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM flight_events").first<{ n: number }>())!.n).toBe(1);
  });

  it("/v1/updates shows events only for flights the caller can see, never another user's private flight", async () => {
    const when = soon();
    departures.set("SY2", when);
    departures.set("SY3", when);
    const shared = await flightTrip("updates_owner", "SY2", when);
    const memberId = await seedProfile("updates_member");
    await addMember(shared.id, memberId);
    // A stranger privately tracks a different flight on their own trip.
    const stranger = await createTrip("updates_stranger");
    await call("POST", `/v1/trips/${stranger.id}/personal/reservations`, {
      token: token("updates_stranger"),
      body: { type: "flight", title: "SY3", start_at: when.toISOString(), metadata: JSON.stringify({ flight_number: "SY3", flight_date: dateOf(when) }) },
    });
    await watchFlights(env, Date.now());
    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z', attempted_at = '2000-01-01T00:00:00.000Z'");
    delayMinutes = 90;
    await watchFlights(env, Date.now());
    expect((await env.DB.prepare("SELECT count(*) AS n FROM flight_events WHERE flight_number IN ('SY2', 'SY3')").first<{ n: number }>())!.n).toBe(2);

    const member = await json(await call("GET", "/v1/updates", { token: token("updates_member") }));
    const flights = member.updates.filter((u: { type: string }) => u.type === "flight");
    expect(flights).toHaveLength(1);
    expect(flights[0]).toMatchObject({ trip_id: shared.id, kind: "delay" });
    expect(flights[0].summary).toContain("SY2");
    expect(member.updates.some((u: { type: string }) => u.type === "starts_soon")).toBe(true);
    expect(member.cursor).toBeTruthy();

    const strangerView = await json(await call("GET", "/v1/updates", { token: token("updates_stranger") }));
    expect(strangerView.updates.filter((u: { type: string }) => u.type === "flight").map((u: { summary: string }) => u.summary).join()).toContain("SY3");
    expect(JSON.stringify(strangerView)).not.toContain("SY2");
    expect(JSON.stringify(member)).not.toContain("SY3");

    const later = await json(await call("GET", `/v1/updates?since=${encodeURIComponent(member.cursor)}`, { token: token("updates_member") }));
    expect(later.updates).toHaveLength(0);

    const agenda = await json(await call("GET", "/v1/agenda?days=3", { token: token("updates_member") }));
    expect(agenda.items[0]).toMatchObject({ kind: "flight", trip_id: shared.id });
    expect(agenda.items[0].flight.number).toBe("SY2");
  });

  it("records a change once when two refreshes see it", async () => {
    const date = "2026-12-20";
    const before = normalizeFlight(payload("SY9", date)[0], "SY9", date);
    const after = { ...before, status: "Canceled", status_label: "Cancelled" };
    await Promise.all([1, 2].map(() => recordFlightEvents(env, `SY9:${date}`, "SY9", date, before, after, "2026-12-19T10:00:00.000Z")));
    expect((await env.DB.prepare("SELECT count(*) AS n FROM flight_events WHERE flight_number = 'SY9'").first<{ n: number }>())!.n).toBe(1);
  });
});

describe("the cron's budget policy", () => {
  const hours = (n: number) => new Date(Date.now() + n * 3600_000);

  it("remembers an unknown flight for 12 hours instead of asking every run", async () => {
    await flightTrip("negative_owner", "XX404", hours(3));
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(1);
    const row = await env.DB.prepare("SELECT payload, expires_at FROM flight_cache WHERE cache_key LIKE 'XX404:%'").first<{ payload: string; expires_at: string }>();
    expect(JSON.parse(row!.payload)).toEqual({ unavailable: "flight_not_found" });
    expect(Date.parse(row!.expires_at) - Date.now()).toBeGreaterThan(11 * 3600_000);
    // Even long after the last attempt, a remembered "not found" is not retried until it expires.
    await env.DB.exec("UPDATE flight_cache SET attempted_at = '2000-01-01T00:00:00.000Z'");
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(1);
    // Reads treat it as no data, without an upstream call.
    const lookup = await call("GET", `/v1/flights/XX404/${dateOf(hours(3))}`, { token: token("negative_owner") });
    expect(lookup.status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it("only watches 6 h back to 24 h ahead, spaces attempts per flight, soonest first, within 60% of the cap", async () => {
    await flightTrip("policy_owner", "SY50", hours(30)); // too far out
    await flightTrip("policy_owner", "SY51", hours(-8)); // departed too long ago
    const due = [5, 1, 4, 2, 3, 20].map((h, i) => ({ number: `SY6${i}`, at: hours(h) }));
    for (const flight of due) {
      departures.set(flight.number, flight.at);
      await flightTrip("policy_owner", flight.number, flight.at);
    }
    await watchFlights(env, Date.now());
    // Five per run, soonest departure first: the flight 20 h out waits.
    expect(calls.map((url) => url.match(/Number\/(\w+)/)![1])).toEqual(["SY61", "SY63", "SY64", "SY62", "SY60"]);

    // An expired cache alone is not enough: the last attempt must be old enough (2 h near departure).
    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z'");
    calls = [];
    await watchFlights(env, Date.now());
    expect(calls.map((url) => url.match(/Number\/(\w+)/)![1])).toEqual(["SY65"]);
    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z', attempted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours')");
    calls = [];
    await watchFlights(env, Date.now());
    // 3 h ago is old enough near departure, not for the flight 20 h out (6 h there).
    expect(calls).toHaveLength(5);
    expect(calls.some((url) => url.includes("SY65"))).toBe(false);

    // At 60% of the 380-unit cap the cron stops; a person's own lookup still works.
    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z', attempted_at = '2000-01-01T00:00:00.000Z'");
    await env.DB.prepare("UPDATE flight_usage SET units = 227").run();
    calls = [];
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(0);
    const own = await json(await call("GET", `/v1/flights/SY61/${dateOf(hours(1))}?refresh=1`, { token: token("policy_owner") }));
    expect(own.cached).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("remembers an upstream answer that is not JSON instead of retrying every run", async () => {
    await flightTrip("nonjson_owner", "SY90", hours(3));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("<html>upstream hiccup</html>", { headers: { "content-type": "text/html" } });
    });
    for (let tick = 0; tick < 6; tick += 1) await watchFlights(env, Date.now());
    expect(calls).toHaveLength(1);
    expect((await env.DB.prepare("SELECT units FROM flight_usage").first<{ units: number }>())!.units).toBe(2);
    // An on-demand read (even forced) does not spend more while the failure is remembered.
    const lookup = await call("GET", `/v1/flights/SY90/${dateOf(hours(3))}?refresh=1`, { token: token("nonjson_owner") });
    expect(lookup.status).toBe(200);
    expect((await json(lookup)).flight).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("limits forced refreshes per person and keeps them inside the monthly cap", async () => {
    const date = dateOf(hours(3));
    const owner = token("force_owner");
    for (let i = 0; i < 10; i += 1) {
      expect((await call("GET", `/v1/flights/SY91/${date}?refresh=1`, { token: owner })).status).toBe(200);
    }
    expect(calls).toHaveLength(10);
    const limited = await call("GET", `/v1/flights/SY91/${date}?refresh=1`, { token: owner });
    expect(limited.status).toBe(429);
    expect(calls).toHaveLength(10);
    // A plain read is not limited and uses the cache.
    expect((await json(await call("GET", `/v1/flights/SY91/${date}`, { token: owner }))).cached).toBe(true);

    // Budget spent: a forced refresh by someone else makes no upstream call.
    await env.DB.prepare("UPDATE flight_usage SET units = 1000").run();
    const spent = await json(await call("GET", `/v1/flights/SY91/${date}?refresh=1`, { token: token("force_other") }));
    expect(spent.budget_exhausted).toBe(true);
    expect(calls).toHaveLength(10);
  });

  it("is not stopped by a booking whose metadata is not JSON", async () => {
    const trip = await flightTrip("badmeta_owner", "SY70", hours(2));
    await env.DB.prepare("INSERT INTO reservations (id, trip_id, type, title, metadata) VALUES (?, ?, 'flight', 'broken', 'not json {')")
      .bind(crypto.randomUUID(), trip.id)
      .run();
    const result = await watchFlights(env, Date.now());
    expect(result.refreshed).toBe(1);
    expect(calls.some((url) => url.includes("SY70"))).toBe(true);
  });
});

describe("/v1/updates paging", () => {
  it("returns every update exactly once when there are more than limit", async () => {
    const when = new Date(Date.now() + 3 * 86_400_000);
    const trip = await flightTrip("paging_owner", "SY80", when);
    const key = `SY80:${dateOf(when)}`;
    // Seven changes, two sharing a timestamp.
    const stamps = ["01", "02", "03", "03", "04", "05", "06"].map((m) => `2026-12-08T10:${m}:00.000Z`);
    for (const [i, stamp] of stamps.entries()) {
      await env.DB.prepare("INSERT INTO flight_events (id, cache_key, flight_number, flight_date, kind, summary, changes, created_at) VALUES (?, ?, 'SY80', ?, 'gate', ?, '[]', ?)")
        .bind(`event-${i}`, key, dateOf(when), `change ${i}`, stamp)
        .run();
    }
    const seen: string[] = [];
    let since = "2026-12-08T00:00:00.000Z";
    for (let page = 0; page < 10; page += 1) {
      const body = await json(await call("GET", `/v1/updates?limit=3&since=${encodeURIComponent(since)}&trip=${trip.id}`, { token: token("paging_owner") }));
      const times = body.updates.map((u: { created_at: string }) => u.created_at);
      expect(times).toEqual([...times].sort().reverse()); // newest first within a page
      seen.push(...body.updates.map((u: { summary: string }) => u.summary));
      if (!body.has_more) break;
      since = body.cursor;
    }
    expect(seen.sort()).toEqual(stamps.map((_, i) => `change ${i}`).sort());
  });

  it("without since returns the newest limit updates, and its cursor never replays them", async () => {
    const when = new Date(Date.now() + 3 * 86_400_000);
    const trip = await flightTrip("latest_owner", "SY81", when);
    const key = `SY81:${dateOf(when)}`;
    // Seven changes over the last hour; plus one older than the 7-day window.
    for (let i = 0; i < 7; i += 1) {
      await env.DB.prepare("INSERT INTO flight_events (id, cache_key, flight_number, flight_date, kind, summary, changes, created_at) VALUES (?, ?, 'SY81', ?, 'gate', ?, '[]', ?)")
        .bind(`latest-${i}`, key, dateOf(when), `change ${i}`, new Date(Date.now() - (60 - i) * 60_000).toISOString())
        .run();
    }
    await env.DB.prepare("INSERT INTO flight_events (id, cache_key, flight_number, flight_date, kind, summary, changes, created_at) VALUES ('latest-old', ?, 'SY81', ?, 'gate', 'too old', '[]', ?)")
      .bind(key, dateOf(when), new Date(Date.now() - 8 * 86_400_000).toISOString())
      .run();
    const owner = token("latest_owner");
    const first = await json(await call("GET", `/v1/updates?limit=3&trip=${trip.id}`, { token: owner }));
    expect(first.updates.map((u: { summary: string }) => u.summary)).toEqual(["change 6", "change 5", "change 4"]);
    expect(first.has_more).toBe(false);
    expect(first.cursor).toBe(`${first.updates[0].created_at}|${first.updates[0].id}`);

    const next = await json(await call("GET", `/v1/updates?limit=3&trip=${trip.id}&since=${encodeURIComponent(first.cursor)}`, { token: owner }));
    expect(next.updates).toHaveLength(0);
    expect(next.has_more).toBe(false);
    expect(next.cursor).toBe(first.cursor);

    // Nothing at all: the cursor is "now", so the next poll does not replay the week.
    const empty = await createTrip("latest_owner");
    const none = await json(await call("GET", `/v1/updates?trip=${empty.id}`, { token: owner }));
    expect(none.updates).toHaveLength(0);
    expect(Math.abs(Date.parse(none.cursor) - Date.now())).toBeLessThan(60_000);
  });
});
