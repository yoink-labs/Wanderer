/**
 * Flight status through AeroDataBox's RapidAPI marketplace listing.
 *
 * The free plan is small (400 API units and 1,600 requests per month), so this
 * module is built around a shared cache rather than per-user calls:
 *
 * - one cache row per flight number + date serves every member who tracks it;
 * - a refresh is only attempted when the cached copy has expired;
 * - a monthly budget guard refuses upstream calls before they are made and
 *   serves the last known status instead;
 * - completed flights are cached for the seven days the terms allow and never
 *   refreshed;
 * - a failed lookup is remembered too (12 h for an unknown flight, 30 min for
 *   an upstream error), so nothing retries it on every read.
 *
 * Attribution is required by AeroDataBox's terms; every payload carries
 * `attribution` and the app renders it beside the status.
 */

import { bookingZones } from "../shared/bookingZones";
import { toLocal } from "./time";
import { ApiError, isRecord } from "./http";
import { recordFlightEvents } from "./flightEvents";

export const FLIGHT_ATTRIBUTION = "Flight data by AeroDataBox";

/** Free-plan limits from the RapidAPI Basic plan. Overridable for tests. */
const MONTHLY_UNIT_CAP = 380;
const MONTHLY_REQUEST_CAP = 1_500;
/** Flight-status lookups are a Tier 2 endpoint on the Basic plan. */
const REQUEST_UNITS = 2;
/** Never let one page load fan out into a burst of paid calls. */
const MAX_REFRESHES_PER_REQUEST = 3;
/** How long a failed lookup reads as "no data" before it may be tried again. */
const NOT_FOUND_SECONDS = 12 * 3600;
const FAILURE_SECONDS = 30 * 60;
/** Upstream failures worth remembering (a missing key or a bad request is not). */
const REMEMBERED_FAILURES = new Set([
  "flight_not_found", "flight_rate_limited", "flight_lookup_failed", "flight_lookup_timeout", "flight_lookup_rejected",
]);

export interface FlightEnv {
  DB: D1Database;
  RAPIDAPI_KEY?: string;
  RAPIDAPI_HOST?: string;
  FLIGHT_MONTHLY_UNIT_CAP?: string;
  FLIGHT_MONTHLY_REQUEST_CAP?: string;
}

export interface NormalizedFlight {
  flight_number: string;
  date: string;
  status: string;
  status_label: string;
  airline: { name: string | null; iata: string | null } | null;
  aircraft: string | null;
  departure: FlightEnd;
  arrival: FlightEnd;
  great_circle_km: number | null;
  updated_at: string;
  source: "AeroDataBox";
  attribution: string;
}

export interface FlightEnd {
  airport: string | null;
  airport_name: string | null;
  city: string | null;
  terminal: string | null;
  gate: string | null;
  scheduled: string | null;
  estimated: string | null;
  actual: string | null;
  delay_minutes: number | null;
}

export interface FlightLookup {
  flight: NormalizedFlight | null;
  cached: boolean;
  stale: boolean;
  fetched_at: string | null;
  attribution: string;
  /** True when the cache was empty and the free-plan budget said no. */
  budget_exhausted: boolean;
}

export interface CacheRow {
  cache_key: string;
  payload: string;
  fetched_at: string;
  expires_at: string;
  /** Last upstream attempt, successful or not (null on rows from before it was kept). */
  attempted_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function monthKey(date = new Date()): string {
  return date.toISOString().slice(0, 7);
}

export function normalizeFlightNumber(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]/g, "").slice(0, 10);
}

export function isFlightDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const time = Date.parse(`${raw}T00:00:00Z`);
  return Number.isFinite(time);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function pickString(source: Record<string, unknown> | null, ...keys: string[]): string | null {
  if (!source) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (typeof value === "number") return String(value);
  }
  return null;
}

function timeValue(source: Record<string, unknown> | null, key: string): string | null {
  const time = asRecord(source?.[key]);
  return pickString(time, "utc", "local");
}

function delayMinutes(end: FlightEnd): number | null {
  if (!end.scheduled) return null;
  const revised = end.actual ?? end.estimated;
  if (!revised) return null;
  const scheduled = Date.parse(end.scheduled);
  const actual = Date.parse(revised);
  if (!Number.isFinite(scheduled) || !Number.isFinite(actual)) return null;
  return Math.round((actual - scheduled) / 60_000);
}

function normalizeEnd(raw: Record<string, unknown> | null): FlightEnd {
  const airport = asRecord(raw?.airport);
  const end: FlightEnd = {
    airport: pickString(airport, "iata", "icao"),
    airport_name: pickString(airport, "shortName", "name"),
    city: pickString(airport, "municipalityName"),
    terminal: pickString(raw, "terminal"),
    gate: pickString(raw, "gate"),
    scheduled: timeValue(raw, "scheduledTime"),
    // AeroDataBox has one "revised" time (actual or estimated) plus the
    // runway time, which is actual once the aircraft has moved.
    estimated: timeValue(raw, "revisedTime"),
    actual: timeValue(raw, "runwayTime"),
    delay_minutes: null,
  };
  end.delay_minutes = delayMinutes(end);
  return end;
}

/** Statuses AeroDataBox uses; a stable label keeps the UI copy consistent. */
const STATUS_LABELS: Record<string, string> = {
  Unknown: "Unknown",
  Expected: "On time",
  CheckIn: "Check-in",
  Boarding: "Boarding",
  GateClosed: "Gate closed",
  Departed: "In the air",
  EnRoute: "In the air",
  Approaching: "Landing soon",
  Arrived: "Landed",
  Delayed: "Delayed",
  Diverted: "Diverted",
  Canceled: "Cancelled",
  CanceledUncertain: "Possibly cancelled",
};

const TERMINAL_STATUSES = new Set(["Arrived", "Canceled", "Diverted"]);

export function normalizeFlight(raw: Record<string, unknown>, fallbackNumber: string, fallbackDate: string): NormalizedFlight {
  const status = pickString(raw, "status") ?? "Unknown";
  const airline = asRecord(raw.airline);
  const aircraft = asRecord(raw.aircraft);
  const departure = normalizeEnd(asRecord(raw.departure));
  const arrival = normalizeEnd(asRecord(raw.arrival));
  const distance = asRecord(raw.greatCircleDistance);
  const number = pickString(raw, "number", "callSign") ?? fallbackNumber;

  return {
    flight_number: number,
    date: fallbackDate,
    status,
    status_label: STATUS_LABELS[status] ?? status,
    airline: airline
      ? { name: pickString(airline, "name"), iata: pickString(airline, "iata") }
      : null,
    aircraft: pickString(aircraft, "model", "reg"),
    departure,
    arrival,
    great_circle_km: distance && typeof distance.km === "number" ? distance.km : null,
    updated_at: pickString(raw, "lastUpdatedUtc") ?? nowIso(),
    source: "AeroDataBox",
    attribution: FLIGHT_ATTRIBUTION,
  };
}

/**
 * How long a cached status stays fresh. Near departure the status changes
 * often; far out, a schedule is stable. Completed flights never refresh.
 */
export function cacheSeconds(flight: NormalizedFlight, now = Date.now()): number {
  if (TERMINAL_STATUSES.has(flight.status)) return 7 * 24 * 3600;
  const departure = Date.parse(flight.departure.scheduled ?? `${flight.date}T00:00:00Z`);
  if (!Number.isFinite(departure)) return 12 * 3600;
  const away = departure - now;
  if (away < 0) return 30 * 60; // should have left; check again in half an hour
  if (away < 12 * 3600 * 1000) return 20 * 60;
  if (away < 72 * 3600 * 1000) return 2 * 3600;
  return 12 * 3600;
}

function quota(name: string | undefined, fallback: number): number {
  const value = Number(name);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * True while one more lookup fits `share` of this month's unit and request
 * caps. The cron passes a share below 1 so on-demand lookups keep the rest.
 */
export async function budgetLeft(env: FlightEnv, share = 1): Promise<boolean> {
  const row = await env.DB.prepare("SELECT units, requests FROM flight_usage WHERE month = ?")
    .bind(monthKey())
    .first<{ units: number; requests: number }>();
  if (!row) return true;
  return (
    row.units + REQUEST_UNITS <= Math.floor(quota(env.FLIGHT_MONTHLY_UNIT_CAP, MONTHLY_UNIT_CAP) * share) &&
    row.requests + 1 <= Math.floor(quota(env.FLIGHT_MONTHLY_REQUEST_CAP, MONTHLY_REQUEST_CAP) * share)
  );
}

/** Reserve units before an upstream call. Returns false when the budget is spent. */
async function reserveBudget(env: FlightEnv, units: number): Promise<boolean> {
  const month = monthKey();
  const unitCap = quota(env.FLIGHT_MONTHLY_UNIT_CAP, MONTHLY_UNIT_CAP);
  const requestCap = quota(env.FLIGHT_MONTHLY_REQUEST_CAP, MONTHLY_REQUEST_CAP);
  const stamp = nowIso();

  const updated = await env.DB.prepare(
    `UPDATE flight_usage
        SET units = units + ?, requests = requests + 1, updated_at = ?
      WHERE month = ?
        AND units + ? <= ?
        AND requests + 1 <= ?`,
  )
    .bind(units, stamp, month, units, unitCap, requestCap)
    .run();
  if (updated.meta.changes) return true;

  // No row yet: create it if the first call fits.
  const exists = await env.DB.prepare("SELECT month FROM flight_usage WHERE month = ?")
    .bind(month)
    .first<{ month: string }>();
  if (exists) return false;

  const inserted = await env.DB.prepare(
    `INSERT INTO flight_usage (month, units, requests, updated_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT (month) DO NOTHING`,
  )
    .bind(month, units, stamp)
    .run();
  return Boolean(inserted.meta.changes);
}

const CACHE_COLUMNS = "cache_key, payload, fetched_at, expires_at, attempted_at";

async function readCache(env: FlightEnv, key: string): Promise<CacheRow | null> {
  return await env.DB.prepare(`SELECT ${CACHE_COLUMNS} FROM flight_cache WHERE cache_key = ?`)
    .bind(key)
    .first<CacheRow>();
}

/** Cache rows for many flights in as few queries as D1's bind limit allows. */
export async function readCaches(env: { DB: D1Database }, keys: string[]): Promise<Map<string, CacheRow>> {
  const rows = new Map<string, CacheRow>();
  const unique = [...new Set(keys)];
  for (let index = 0; index < unique.length; index += 80) {
    const chunk = unique.slice(index, index + 80);
    const result = await env.DB.prepare(
      `SELECT ${CACHE_COLUMNS} FROM flight_cache WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`,
    )
      .bind(...chunk)
      .all<CacheRow>();
    for (const row of result.results ?? []) rows.set(row.cache_key, row);
  }
  return rows;
}

async function writeCache(env: FlightEnv, key: string, number: string, date: string, flight: NormalizedFlight): Promise<void> {
  const stamp = nowIso();
  const expires = new Date(Date.now() + cacheSeconds(flight) * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO flight_cache (cache_key, flight_number, flight_date, payload, fetched_at, expires_at, attempted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (cache_key) DO UPDATE SET
       payload = excluded.payload,
       fetched_at = excluded.fetched_at,
       expires_at = excluded.expires_at,
       attempted_at = excluded.attempted_at`,
  )
    .bind(key, number, date, JSON.stringify(flight), stamp, expires, stamp)
    .run();
}

/**
 * Remembers a failed lookup. A usable cached copy is kept (only the attempt
 * time moves); otherwise a negative row reads as "no data" until it expires.
 */
async function writeFailure(env: FlightEnv, key: string, number: string, date: string, code: string, hasCopy: boolean): Promise<void> {
  const stamp = nowIso();
  if (hasCopy) {
    await env.DB.prepare("UPDATE flight_cache SET attempted_at = ? WHERE cache_key = ?").bind(stamp, key).run();
    return;
  }
  const seconds = code === "flight_not_found" ? NOT_FOUND_SECONDS : FAILURE_SECONDS;
  await env.DB.prepare(
    `INSERT INTO flight_cache (cache_key, flight_number, flight_date, payload, fetched_at, expires_at, attempted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (cache_key) DO UPDATE SET
       payload = excluded.payload,
       fetched_at = excluded.fetched_at,
       expires_at = excluded.expires_at,
       attempted_at = excluded.attempted_at`,
  )
    .bind(key, number, date, JSON.stringify({ unavailable: code }), stamp, new Date(Date.now() + seconds * 1000).toISOString(), stamp)
    .run();
}

async function callAeroDataBox(
  env: FlightEnv,
  number: string,
  date: string,
): Promise<NormalizedFlight> {
  if (!env.RAPIDAPI_KEY) {
    throw new ApiError(503, "flights_not_configured", "Live flight status is not configured.");
  }
  const host = env.RAPIDAPI_HOST || "aerodatabox.p.rapidapi.com";
  const endpoint =
    `https://${host}/flights/Number/${encodeURIComponent(number)}/${encodeURIComponent(date)}` +
    `?dateLocalRole=Departure&withAircraftImage=false&withLocation=false`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      headers: {
        "x-rapidapi-key": env.RAPIDAPI_KEY,
        "x-rapidapi-host": host,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(9_000),
    });
  } catch {
    throw new ApiError(504, "flight_lookup_timeout", "Flight status did not respond.");
  }

  if (response.status === 204) {
    throw new ApiError(404, "flight_not_found", "No flight matched that number and date.");
  }
  if (response.status === 429) {
    throw new ApiError(429, "flight_rate_limited", "Flight lookups are busy. Try again shortly.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new ApiError(502, "flight_lookup_rejected", "Flight status could not be read.");
  }
  if (!response.ok) {
    throw new ApiError(502, "flight_lookup_failed", "Flight status could not be read.");
  }

  let body: unknown;
  try {
    body = await response.json<unknown>();
  } catch {
    throw new ApiError(502, "flight_lookup_failed", "Flight status could not be read.");
  }
  const list = Array.isArray(body) ? body : [body];
  const first = list.map(asRecord).find((entry) => entry && !entry.isCargo) ?? asRecord(list[0]);
  if (!first) {
    throw new ApiError(404, "flight_not_found", "No flight matched that number and date.");
  }
  return normalizeFlight(first, number, date);
}

/** The cached flight, or null for a negative row ({"unavailable": CODE}) or a broken payload. */
export function parseCached(row: CacheRow): NormalizedFlight | null {
  try {
    const value = JSON.parse(row.payload);
    return value && typeof value === "object" && typeof value.flight_number === "string" ? (value as NormalizedFlight) : null;
  } catch {
    return null;
  }
}

function unavailableCode(row: CacheRow): string | null {
  try {
    const value = JSON.parse(row.payload);
    return value && typeof value.unavailable === "string" ? value.unavailable : null;
  } catch {
    return null;
  }
}

/** What a read without an upstream call returns for a cache row (or none). */
function fromCache(row: CacheRow | null, now = Date.now()): FlightLookup {
  const fresh = row ? Date.parse(row.expires_at) > now : false;
  return {
    flight: row ? parseCached(row) : null,
    cached: Boolean(row),
    stale: Boolean(row) && !fresh,
    fetched_at: row?.fetched_at ?? null,
    attribution: FLIGHT_ATTRIBUTION,
    budget_exhausted: false,
  };
}

/**
 * Look up one flight, using and refreshing the shared cache.
 *
 * `allowRefresh: false` is used for background lists so a screen refresh does
 * not spend the month's units; the cached copy is returned instead.
 */
export async function fetchFlightStatus(
  env: FlightEnv,
  rawNumber: string,
  date: string,
  options: { allowRefresh?: boolean; force?: boolean } = {},
): Promise<FlightLookup> {
  const number = normalizeFlightNumber(rawNumber);
  if (!/^[A-Z0-9]{2,8}$/.test(number)) {
    throw new ApiError(400, "invalid_flight_number", "Enter a flight number like BA123.");
  }
  if (!isFlightDate(date)) {
    throw new ApiError(400, "invalid_flight_date", "Use a yyyy-MM-dd date.");
  }

  const key = `${number}:${date}`;
  const row = await readCache(env, key);
  const cached = row ? parseCached(row) : null;
  const fresh = row ? Date.parse(row.expires_at) > Date.now() : false;

  // `force` skips a fresh copy, never a fresh remembered failure.
  if (row && fresh && (!options.force || !cached)) {
    // A remembered "not found" stays an error; other remembered failures read as no data.
    if (!cached && unavailableCode(row) === "flight_not_found") {
      throw new ApiError(404, "flight_not_found", "No flight matched that number and date.");
    }
    return fromCache(row);
  }

  if (options.allowRefresh === false) {
    return { ...fromCache(row), stale: Boolean(row) };
  }

  if (!env.RAPIDAPI_KEY) {
    throw new ApiError(503, "flights_not_configured", "Live flight status is not configured.");
  }
  if (!(await reserveBudget(env, REQUEST_UNITS))) {
    return { ...fromCache(row), stale: Boolean(row), budget_exhausted: true };
  }

  // Remember the attempt before calling upstream, as a short-lived failure:
  // whatever goes wrong from here (a body that is not JSON, a failed cache
  // write, a crash), the cron and other callers wait instead of spending
  // units again. A success overwrites it; a known failure refines it below.
  await writeFailure(env, key, number, date, "flight_lookup_failed", Boolean(cached)).catch((error) => {
    console.error("flight_attempt_stamp_failed", error instanceof Error ? error.message : "unknown");
  });

  try {
    const flight = await callAeroDataBox(env, number, date);
    await writeCache(env, key, number, date, flight);
    // Every refresh (on demand or cron) records what changed for /v1/updates.
    await recordFlightEvents(env, key, number, date, cached, flight, cached ? row!.fetched_at : null).catch((error) => {
      console.error("flight_event_failed", error instanceof Error ? error.message : "unknown");
    });
    return {
      flight,
      cached: false,
      stale: false,
      fetched_at: nowIso(),
      attribution: FLIGHT_ATTRIBUTION,
      budget_exhausted: false,
    };
  } catch (error) {
    if (error instanceof ApiError && REMEMBERED_FAILURES.has(error.code)) {
      await writeFailure(env, key, number, date, error.code, Boolean(cached)).catch(() => undefined);
    }
    // A failed refresh must not throw away usable data.
    if (cached) {
      return { flight: cached, cached: true, stale: true, fetched_at: row!.fetched_at, attribution: FLIGHT_ATTRIBUTION, budget_exhausted: false };
    }
    throw error;
  }
}

interface ReservationLike {
  id: string;
  type?: string | null;
  title?: string | null;
  start_at?: string | null;
  start_location?: string | null;
  metadata?: unknown;
}

interface FlightReference {
  number: string;
  date: string;
}

/** Reads the flight reference from a reservation's metadata JSON. */
export function flightReference(reservation: ReservationLike): FlightReference | null {
  if (reservation.type && reservation.type !== "flight") return null;
  let metadata: Record<string, unknown> | null = null;
  if (typeof reservation.metadata === "string") {
    try {
      metadata = asRecord(JSON.parse(reservation.metadata));
    } catch {
      metadata = null;
    }
  } else {
    metadata = asRecord(reservation.metadata);
  }
  if (metadata?.flight_number_confirmed === false) return null;
  const rawNumber =
    pickString(metadata, "flight_number", "flightNumber") ??
    (typeof reservation.title === "string" && /^[A-Z]{2}\s?\d{1,4}$/i.test(reservation.title.trim())
      ? reservation.title.trim()
      : null);
  if (!rawNumber) return null;

  const rawDate =
    pickString(metadata, "flight_date", "flightDate") ??
    toLocal(reservation.start_at, bookingZones({ ...reservation, metadata }, "UTC").departure)?.slice(0, 10);
  if (!rawDate || !isFlightDate(rawDate)) return null;

  return { number: normalizeFlightNumber(rawNumber), date: rawDate };
}

/**
 * Statuses for a trip's flight reservations. Only flights within three days
 * of departure may trigger an upstream refresh, at most three per call, and
 * bookings of the same flight share one lookup.
 */
export async function flightsForReservations(
  env: FlightEnv,
  reservations: ReservationLike[],
): Promise<{ flights: Record<string, FlightLookup>; refreshed: number }> {
  const now = Date.now();
  const byKey = new Map<string, { reference: FlightReference; ids: string[] }>();
  for (const reservation of reservations) {
    const reference = flightReference(reservation);
    if (!reference) continue;
    const key = `${reference.number}:${reference.date}`;
    const entry = byKey.get(key) ?? { reference, ids: [] };
    entry.ids.push(reservation.id);
    byKey.set(key, entry);
  }
  const rows = await readCaches(env, [...byKey.keys()]);
  let refreshesLeft = MAX_REFRESHES_PER_REQUEST;
  const lookups = new Map<string, FlightLookup>();

  await Promise.all(
    [...byKey].map(async ([key, { reference }]) => {
      const row = rows.get(key) ?? null;
      const fresh = row ? Date.parse(row.expires_at) > now : false;
      const departure = Date.parse(`${reference.date}T00:00:00Z`);
      const soon =
        Number.isFinite(departure) &&
        departure - now < 72 * 3600 * 1000 &&
        departure - now > -24 * 3600 * 1000;
      if (fresh || !soon || refreshesLeft <= 0) {
        lookups.set(key, { ...fromCache(row, now), stale: row !== null && (!fresh || !parseCached(row)) });
        return;
      }
      refreshesLeft -= 1;
      try {
        lookups.set(key, await fetchFlightStatus(env, reference.number, reference.date));
      } catch (error) {
        // A single bad flight should not fail the whole trip view.
        lookups.set(key, {
          ...fromCache(row, now),
          stale: Boolean(row),
          budget_exhausted: error instanceof ApiError && error.code === "flight_rate_limited",
        });
      }
    }),
  );

  const flights: Record<string, FlightLookup> = {};
  for (const [key, { ids }] of byKey) for (const id of ids) flights[id] = lookups.get(key)!;
  return { flights, refreshed: MAX_REFRESHES_PER_REQUEST - refreshesLeft };
}
