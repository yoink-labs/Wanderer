/**
 * "Keep me up to date" for flights, inside the free AeroDataBox budget.
 *
 * - `diffFlights` compares two normalized payloads and describes what moved.
 * - `recordFlightEvents` stores that as one `flight_events` row. It runs
 *   whenever the shared cache is refreshed: the on-demand routes and the cron.
 * - `watchFlights` is the cron: it refreshes at most a few flights departing
 *   soon whose cache has expired, always through `fetchFlightStatus`, so the
 *   cache TTL tiers and the monthly budget still apply.
 */
import { budgetLeft, fetchFlightStatus, flightReference, type FlightEnv, type FlightEnd, type NormalizedFlight } from "./flights";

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

const MAX_CRON_REFRESHES = 5;
const MOVE_MINUTES = 10;
const EVENT_RETENTION_DAYS = 30;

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

export async function recordFlightEvents(
  env: FlightEnv,
  key: string,
  number: string,
  date: string,
  previous: NormalizedFlight | null,
  next: NormalizedFlight,
): Promise<FlightDiff | null> {
  if (!previous) return null;
  const diff = diffFlights(previous, next);
  if (!diff) return null;
  await env.DB.prepare(
    "INSERT INTO flight_events (id, cache_key, flight_number, flight_date, kind, summary, changes) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), key, number, date, diff.kind, diff.summary, JSON.stringify(diff.changes))
    .run();
  return diff;
}

interface FlightRow {
  type: string;
  title: string | null;
  start_at: string | null;
  metadata: string | null;
}

/** Cron entry point. Returns counts for logs and tests. */
export async function watchFlights(env: FlightEnv, scheduledTime = Date.now()): Promise<{ candidates: number; refreshed: number }> {
  const cutoff = new Date(scheduledTime - EVENT_RETENTION_DAYS * 86_400_000).toISOString();
  await env.DB.prepare("DELETE FROM flight_events WHERE created_at < ?").bind(cutoff).run();
  if (!env.RAPIDAPI_KEY) return { candidates: 0, refreshed: 0 };

  const from = new Date(scheduledTime - 6 * 3600_000);
  const to = new Date(scheduledTime + 48 * 3600_000);
  const fromDay = from.toISOString().slice(0, 10);
  const toDay = to.toISOString().slice(0, 10);
  const where = `type = 'flight' AND (
      (start_at IS NOT NULL AND start_at >= ? AND start_at <= ?)
      OR (start_at IS NULL AND json_extract(metadata, '$.flight_date') BETWEEN ? AND ?))`;
  const rows = await env.DB.prepare(
    `SELECT type, title, start_at, metadata FROM reservations WHERE ${where}
     UNION ALL
     SELECT type, title, start_at, metadata FROM private_reservations WHERE ${where}`,
  )
    .bind(from.toISOString(), to.toISOString(), fromDay, toDay, from.toISOString(), to.toISOString(), fromDay, toDay)
    .all<FlightRow>();

  const references = new Map<string, { number: string; date: string }>();
  for (const row of rows.results ?? []) {
    const reference = flightReference({ id: "", ...row });
    if (reference) references.set(`${reference.number}:${reference.date}`, reference);
  }
  if (references.size === 0) return { candidates: 0, refreshed: 0 };

  const now = new Date(scheduledTime).toISOString();
  const stale: { number: string; date: string }[] = [];
  for (const [key, reference] of references) {
    const cached = await env.DB.prepare("SELECT expires_at FROM flight_cache WHERE cache_key = ?")
      .bind(key)
      .first<{ expires_at: string }>();
    if (!cached || cached.expires_at <= now) stale.push(reference);
  }

  let refreshed = 0;
  for (const reference of stale.slice(0, MAX_CRON_REFRESHES)) {
    // No budget left: do nothing, write nothing.
    if (!(await budgetLeft(env))) break;
    try {
      const result = await fetchFlightStatus(env, reference.number, reference.date, { allowRefresh: true });
      if (result.budget_exhausted) break;
      if (!result.cached) refreshed += 1;
    } catch {
      // One unknown flight must not stop the others.
    }
  }
  return { candidates: stale.length, refreshed };
}
