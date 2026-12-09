/**
 * What changed on a flight between two refreshes of the shared cache.
 *
 * - `diffFlights` compares two normalized payloads and describes what moved.
 * - `recordFlightEvents` stores that as one `flight_events` row. Every
 *   refresh (on demand or cron) calls it through `fetchFlightStatus`.
 */
import type { FlightEnd, NormalizedFlight } from "./flights";

export interface FlightChange {
  field: string;
  from: unknown;
  to: unknown;
}
export interface FlightDiff {
  kind: string;
  summary: string;
  changes: FlightChange[];
}

/** A departure or arrival estimate must move at least this much to count. */
const MOVE_MINUTES = 10;

const effective = (end: FlightEnd) => end.actual ?? end.estimated ?? end.scheduled;

function clock(value: string | null): string {
  const instant = value ? Date.parse(value) : NaN;
  return Number.isFinite(instant) ? new Date(instant).toISOString().slice(11, 16) + " UTC" : "unknown time";
}

function minutesBetween(a: string | null, b: string | null): number | null {
  const x = a ? Date.parse(a) : NaN;
  const y = b ? Date.parse(b) : NaN;
  return Number.isFinite(x) && Number.isFinite(y) ? Math.round((y - x) / 60_000) : null;
}

/** Null when nothing a traveller cares about changed. */
export function diffFlights(previous: NormalizedFlight, next: NormalizedFlight): FlightDiff | null {
  const changes: FlightChange[] = [];
  const kinds = new Set<string>();
  if (previous.status !== next.status) {
    changes.push({ field: "status", from: previous.status_label, to: next.status_label });
    if (next.status === "Canceled" || next.status === "CanceledUncertain") kinds.add("cancelled");
    else if (next.status === "Diverted") kinds.add("diverted");
    else if (next.status === "Arrived") kinds.add("landed");
    else kinds.add("status");
  }
  for (const side of ["departure", "arrival"] as const) {
    const before = previous[side];
    const after = next[side];
    const moved = minutesBetween(effective(before), effective(after));
    if (moved !== null && Math.abs(moved) >= MOVE_MINUTES) {
      changes.push({ field: `${side}_time`, from: effective(before), to: effective(after) });
      kinds.add((after.delay_minutes ?? 0) >= MOVE_MINUTES ? "delay" : "time");
    }
    for (const field of ["gate", "terminal"] as const) {
      if ((before[field] ?? null) !== (after[field] ?? null) && after[field]) {
        changes.push({ field: `${side}_${field}`, from: before[field] ?? null, to: after[field] });
        kinds.add(field);
      }
    }
  }
  if (changes.length === 0) return null;
  const kind = ["cancelled", "diverted", "landed", "delay", "time", "gate", "terminal", "status"].find((k) => kinds.has(k))!;
  const destination = next.arrival.airport ? ` to ${next.arrival.airport}` : "";
  const name = `${next.flight_number}${destination}`;
  let summary: string;
  if (kind === "cancelled") summary = `${name} is ${next.status_label.toLowerCase()}`;
  else if (kind === "diverted") summary = `${name} was diverted`;
  else if (kind === "landed") summary = `${next.flight_number} landed${next.arrival.airport ? ` in ${next.arrival.airport}` : ""} at ${clock(effective(next.arrival))}`;
  else {
    const parts: string[] = [];
    if (changes.some((c) => c.field === "departure_time")) {
      const late = next.departure.delay_minutes ?? 0;
      parts.push(`now departs ${clock(effective(next.departure))}${late >= 1 ? ` (${late} min late)` : late <= -1 ? ` (${-late} min early)` : ""}`);
    }
    if (changes.some((c) => c.field === "arrival_time")) parts.push(`arrives ${clock(effective(next.arrival))}`);
    if (changes.some((c) => c.field === "departure_gate")) parts.push(`gate ${next.departure.gate}`);
    if (changes.some((c) => c.field === "departure_terminal")) parts.push(`terminal ${next.departure.terminal}`);
    if (changes.some((c) => c.field === "arrival_gate")) parts.push(`arrival gate ${next.arrival.gate}`);
    if (changes.some((c) => c.field === "arrival_terminal")) parts.push(`arrival terminal ${next.arrival.terminal}`);
    if (changes.some((c) => c.field === "status")) parts.push(next.status_label.toLowerCase());
    summary = `${name} ${parts.join(", ")}`;
  }
  return { kind, summary, changes };
}

/**
 * Stores what changed as one `flight_events` row. `previousFetchedAt` is when
 * the compared copy was fetched: two refreshes that started from the same copy
 * and saw the same change share a dedupe key, so the change is recorded once.
 */
export async function recordFlightEvents(
  env: { DB: D1Database },
  key: string,
  number: string,
  date: string,
  previous: NormalizedFlight | null,
  next: NormalizedFlight,
  previousFetchedAt: string | null,
): Promise<FlightDiff | null> {
  if (!previous) return null;
  const diff = diffFlights(previous, next);
  if (!diff) return null;
  await env.DB.prepare(
    `INSERT INTO flight_events (id, cache_key, flight_number, flight_date, kind, summary, changes, dedupe_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (dedupe_key) DO NOTHING`,
  )
    .bind(crypto.randomUUID(), key, number, date, diff.kind, diff.summary, JSON.stringify(diff.changes), `${key}|${previousFetchedAt ?? ""}|${diff.summary}`)
    .run();
  return diff;
}
