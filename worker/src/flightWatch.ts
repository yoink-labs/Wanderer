/**
 * The flight cron: "keep me up to date" inside the free AeroDataBox budget.
 *
 * Every 30 minutes it refreshes, through `fetchFlightStatus` (so the cache
 * TTL tiers, the negative cache and the monthly budget still apply), at most
 * five tracked flights that are due, soonest departure first. Changes are
 * recorded by `fetchFlightStatus` (see flightEvents.ts).
 *
 * Its own, conservative policy:
 * - only flights departing between 6 h ago and 24 h from now;
 * - per flight, at most one upstream attempt every 6 h while departure is more
 *   than 6 h away, and every 2 h from then on (failed attempts count);
 * - the cron stops at 60% of the monthly unit and request caps, leaving the
 *   rest for lookups people ask for.
 *
 * Worst case per tracked flight: attempts at departure -24, -18, -12, -6, -4,
 * -2, 0, +2, +4 and +6 h = 10 lookups = 20 units (2 units each). A landed,
 * cancelled or diverted flight is cached for 7 days and stops there; an
 * unknown flight number is remembered for 12 h, so at most 3 lookups (6 units).
 * With 60% of the 380-unit cap (228 units) the cron can watch about 11 flights
 * a month end to end before it stands down.
 */
import { budgetLeft, fetchFlightStatus, flightReference, parseCached, readCaches, type FlightEnv } from "./flights";

const MAX_CRON_REFRESHES = 5;
const EVENT_RETENTION_DAYS = 30;
const CRON_BUDGET_SHARE = 0.6;
const HOUR = 3600_000;
const WINDOW_BEFORE = 6 * HOUR;
const WINDOW_AFTER = 24 * HOUR;
const FAR_INTERVAL = 6 * HOUR;
const NEAR_INTERVAL = 2 * HOUR;
const NEAR = 6 * HOUR;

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

  const from = new Date(scheduledTime - WINDOW_BEFORE);
  const to = new Date(scheduledTime + WINDOW_AFTER);
  const fromDay = from.toISOString().slice(0, 10);
  const toDay = to.toISOString().slice(0, 10);
  // CASE keeps json_extract away from metadata that is not JSON, so one bad
  // row cannot fail the query for everyone.
  const where = `type = 'flight' AND (
      (start_at IS NOT NULL AND start_at >= ? AND start_at <= ?)
      OR (start_at IS NULL AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.flight_date') END BETWEEN ? AND ?))`;
  const rows = await env.DB.prepare(
    `SELECT type, title, start_at, start_location, metadata FROM reservations WHERE ${where}
     UNION ALL
     SELECT type, title, start_at, start_location, metadata FROM private_reservations WHERE ${where}`,
  )
    .bind(from.toISOString(), to.toISOString(), fromDay, toDay, from.toISOString(), to.toISOString(), fromDay, toDay)
    .all<FlightRow>();

  const references = new Map<string, { number: string; date: string; startAt: number }>();
  for (const row of rows.results ?? []) {
    const reference = flightReference({ id: "", ...row });
    if (!reference) continue;
    const key = `${reference.number}:${reference.date}`;
    const startAt = row.start_at ? Date.parse(row.start_at) : Date.parse(`${reference.date}T12:00:00Z`);
    const known = references.get(key);
    if (!known || startAt < known.startAt) references.set(key, { ...reference, startAt });
  }
  if (references.size === 0) return { candidates: 0, refreshed: 0 };

  const cache = await readCaches(env, [...references.keys()]);
  const due: { number: string; date: string; departure: number }[] = [];
  for (const [key, reference] of references) {
    const row = cache.get(key);
    const scheduled = row ? parseCached(row)?.departure.scheduled : null;
    const departure = (scheduled && Date.parse(scheduled)) || reference.startAt;
    if (!Number.isFinite(departure) || departure < scheduledTime - WINDOW_BEFORE || departure > scheduledTime + WINDOW_AFTER) continue;
    if (row) {
      if (Date.parse(row.expires_at) > scheduledTime) continue;
      const last = Date.parse(row.attempted_at ?? row.fetched_at);
      const interval = departure - scheduledTime > NEAR ? FAR_INTERVAL : NEAR_INTERVAL;
      if (Number.isFinite(last) && scheduledTime - last < interval) continue;
    }
    due.push({ number: reference.number, date: reference.date, departure });
  }
  due.sort((a, b) => a.departure - b.departure);

  let refreshed = 0;
  for (const reference of due.slice(0, MAX_CRON_REFRESHES)) {
    // Past the cron's share of the budget: do nothing, write nothing.
    if (!(await budgetLeft(env, CRON_BUDGET_SHARE))) break;
    try {
      const result = await fetchFlightStatus(env, reference.number, reference.date, { allowRefresh: true });
      if (result.budget_exhausted) break;
      if (!result.cached) refreshed += 1;
    } catch {
      // One unknown flight must not stop the others; the failure is remembered.
    }
  }
  return { candidates: due.length, refreshed };
}
