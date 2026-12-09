import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diffFlights, watchFlights } from "../src/flightWatch";
import { normalizeFlight } from "../src/flights";
import { addMember, call, createTrip, json, seedProfile, token } from "./helpers";

let calls: string[] = [];
let gate = "A10";
let revised = "09:25";

function payload(number: string, date: string) {
  return [{
    number, status: "Expected", airline: { name: "Synthetic Air", iata: "SY" },
    departure: { airport: { iata: "LHR" }, scheduledTime: { utc: `${date} 09:00Z` }, revisedTime: { utc: `${date} ${revised}Z` }, terminal: "5", gate },
    arrival: { airport: { iata: "LIS" }, scheduledTime: { utc: `${date} 11:35Z` } },
  }];
}

const soon = () => new Date(Date.now() + 6 * 3600_000);
const dateOf = (d: Date) => d.toISOString().slice(0, 10);

beforeEach(async () => {
  await env.DB.exec("DELETE FROM flight_cache; DELETE FROM flight_usage; DELETE FROM flight_events;");
  calls = [];
  gate = "A10";
  revised = "09:25";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const match = String(input).match(/Number\/(\w+)\/([\d-]+)/)!;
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
    await flightTrip("watch_owner", "SY1", when);
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(1);
    // Nothing to compare with yet: no event.
    expect((await env.DB.prepare("SELECT count(*) AS n FROM flight_events").first<{ n: number }>())!.n).toBe(0);

    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z'");
    gate = "C3";
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(2);
    const event = await env.DB.prepare("SELECT kind, summary FROM flight_events").first<{ kind: string; summary: string }>();
    expect(event).toMatchObject({ kind: "gate" });
    expect(event!.summary).toContain("gate C3");

    // Budget spent: no call, no event.
    await env.DB.prepare("UPDATE flight_usage SET units = 1000").run();
    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z'");
    gate = "D4";
    await watchFlights(env, Date.now());
    expect(calls).toHaveLength(2);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM flight_events").first<{ n: number }>())!.n).toBe(1);
  });

  it("/v1/updates shows events only for flights the caller can see, never another user's private flight", async () => {
    const when = soon();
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
    await env.DB.exec("UPDATE flight_cache SET expires_at = '2000-01-01T00:00:00.000Z'");
    revised = "10:30";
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
});
