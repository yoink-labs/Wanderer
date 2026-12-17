import { bookingZones } from "../shared/bookingZones";
/**
 * Cross-trip feeds for people and bots: `/v1/updates` (what changed) and
 * `/v1/agenda` (what is coming up). Both only ever read rows the caller can
 * see: shared rows on trips they own or belong to, and their own private
 * bookings and stops. Hidden items in their personal layer are left out.
 */
import { flightReference, parseCached, readCaches } from "./flights";
import { parseMetadata } from "./reservationImport";
import { ApiError, normalizeId } from "./http";
import { toLocal, validTimeZone, localDate, fromLocal } from "./time";

interface FeedEnv {
  DB: D1Database;
}

interface VisibleReservation {
  id: string;
  trip_id: string;
  trip_title: string;
  timezone: string;
  arrivalZone: string;
  type: string;
  title: string;
  start_at: string | null;
  end_at: string | null;
  start_location: string | null;
  end_location: string | null;
  metadata: string | null;
  created_at: string;
  private: number;
}

const MEMBER = `(t.owner_id = ?1 OR EXISTS (SELECT 1 FROM trip_members m WHERE m.trip_id = t.id AND m.user_id = ?1))`;

async function tripFilter(env: FeedEnv, userId: string, raw: string | null): Promise<string | null> {
  if (!raw) return null;
  const id = normalizeId(raw);
  const row = await env.DB.prepare(`SELECT t.id FROM trips t WHERE t.id = ?2 AND ${MEMBER}`).bind(userId, id).first();
  if (!row) throw new ApiError(404, "trip_not_found", "That trip was not found.");
  return id;
}

async function hiddenItems(env: FeedEnv, userId: string): Promise<Set<string>> {
  const rows = await env.DB.prepare("SELECT item_type, item_id FROM personal_overrides WHERE user_id = ? AND hidden = 1")
    .bind(userId)
    .all<{ item_type: string; item_id: string }>();
  return new Set((rows.results ?? []).map((row) => `${row.item_type}:${row.item_id}`));
}

async function visibleReservations(env: FeedEnv, userId: string, trip: string | null, extra = ""): Promise<VisibleReservation[]> {
  const tripClause = " AND (?2 = '' OR t.id = ?2)";
  const columns = "r.id, r.trip_id, t.title AS trip_title, t.timezone, r.type, r.title, r.start_at, r.end_at, r.start_location, r.end_location, r.metadata, r.created_at";
  const rows = await env.DB.prepare(
    `SELECT ${columns}, 0 AS private FROM reservations r JOIN trips t ON t.id = r.trip_id
      WHERE ${MEMBER}${tripClause}${extra}
     UNION ALL
     SELECT ${columns}, 1 AS private FROM private_reservations r JOIN trips t ON t.id = r.trip_id
      WHERE r.user_id = ?1 AND ${MEMBER}${tripClause}${extra}`,
  )
    .bind(userId, trip ?? "")
    .all<VisibleReservation>();
  const hidden = await hiddenItems(env, userId);
  return (rows.results ?? []).filter(row => row.private || !hidden.has(`reservation:${row.id}`)).map(row => {
    const zones = bookingZones({ ...row, metadata: parseMetadata(row.metadata) }, row.timezone);
    return { ...row, timezone: zones.departure, arrivalZone: zones.arrival };
  });
}

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  const number = Number(value ?? fallback);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback;
}

export interface Update {
  id: string;
  type: string;
  kind?: string;
  trip_id: string | null;
  trip_title: string | null;
  reservation_id: string | null;
  title: string;
  summary: string | null;
  changes: { field: string; from: unknown; to: unknown }[] | null;
  created_at: string;
}

/** A cursor is `created_at|id` of the last update returned; a plain ISO time also works. */
function parseSince(raw: string | null, fallback: number): { time: string; id: string | null } {
  const [timePart, id] = (raw ?? "").split("|");
  const time = raw ? Date.parse(timePart) : fallback;
  if (!Number.isFinite(time)) throw new ApiError(400, "invalid_since", '"since" must be the cursor from the last call or an ISO time.');
  return { time: new Date(time).toISOString(), id: raw && id !== undefined ? id : null };
}

const byTime = (a: Update, b: Update) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

/**
 * Without `since`: the newest `limit` updates of the last 7 days, newest
 * first, `has_more: false`; `cursor` is the newest one returned (or the
 * current time when there are none), so a poller continues from now and
 * never replays the week.
 *
 * With `since`: the oldest `limit` updates after it, returned newest first.
 * `cursor` is the newest one returned, so passing it back as `since` resumes
 * exactly after it, and `has_more` says another page is already waiting.
 */
export async function updatesFor(
  env: FeedEnv,
  userId: string,
  url: URL,
): Promise<{ updates: Update[]; cursor: string | null; has_more: boolean }> {
  const sinceRaw = url.searchParams.get("since");
  const latest = !sinceRaw;
  const since = parseSince(sinceRaw, Date.now() - 7 * 86_400_000);
  const after = (update: Update) =>
    update.created_at > since.time || (since.id !== null && update.created_at === since.time && update.id > since.id);
  const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
  const trip = await tripFilter(env, userId, url.searchParams.get("trip"));
  const now = Date.now();
  const reservations = await visibleReservations(env, userId, trip);
  const updates: Update[] = [];
  let truncated = false;

  // Flight changes recorded by the cron or an on-demand refresh.
  const byFlight = new Map<string, VisibleReservation[]>();
  for (const row of reservations) {
    const reference = flightReference(row);
    if (!reference) continue;
    const key = `${reference.number}:${reference.date}`;
    byFlight.set(key, [...(byFlight.get(key) ?? []), row]);
  }
  const keys = [...byFlight.keys()];
  // Without `since` the newest events matter; with it, the oldest after it.
  const order = latest ? "DESC" : "ASC";
  for (let index = 0; index < keys.length; index += 80) {
    const chunk = keys.slice(index, index + 80);
    const events = await env.DB.prepare(
      `SELECT id, cache_key, kind, summary, changes, created_at FROM flight_events
        WHERE cache_key IN (${chunk.map(() => "?").join(", ")}) AND created_at >= ?
        ORDER BY created_at ${order}, id ${order} LIMIT ?`,
    )
      .bind(...chunk, since.time, limit + 1)
      .all<{ id: string; cache_key: string; kind: string; summary: string; changes: string; created_at: string }>();
    if ((events.results ?? []).length > limit) truncated = true;
    for (const event of events.results ?? []) {
      for (const row of byFlight.get(event.cache_key) ?? []) {
        let changes: Update["changes"] = null;
        try {
          changes = JSON.parse(event.changes);
        } catch {
          changes = null;
        }
        updates.push({
          id: `flight:${event.id}:${row.id}`,
          type: "flight",
          kind: event.kind,
          trip_id: row.trip_id,
          trip_title: row.trip_title,
          reservation_id: row.id,
          title: row.title,
          summary: event.summary,
          changes,
          created_at: event.created_at,
        });
      }
    }
  }

  // Cheap derived reminders: bookings starting within a day, check-outs today.
  for (const row of reservations) {
    const start = row.start_at ? Date.parse(row.start_at) : NaN;
    if (Number.isFinite(start) && start > now && start - now <= 86_400_000) {
      updates.push({
        id: `starts:${row.id}:${row.start_at}`,
        type: "starts_soon",
        trip_id: row.trip_id,
        trip_title: row.trip_title,
        reservation_id: row.id,
        title: row.title,
        summary: `${row.title} starts ${toLocal(row.start_at, row.timezone)?.replace("T", " ")} (${validTimeZone(row.timezone)})`,
        changes: null,
        created_at: new Date(Math.max(start - 86_400_000, Date.parse(row.created_at) || 0)).toISOString(),
      });
    }
    if (row.type === "lodging" && row.end_at) {
      const zone = validTimeZone(row.arrivalZone);
      const today = localDate(now, zone);
      if (toLocal(row.end_at, zone)?.slice(0, 10) === today && Date.parse(row.end_at) > now) {
        const dayStart = fromLocal(`${today}T00:00`, zone) ?? new Date(now).toISOString();
        updates.push({
          id: `checkout:${row.id}:${today}`,
          type: "checkout",
          trip_id: row.trip_id,
          trip_title: row.trip_title,
          reservation_id: row.id,
          title: row.title,
          summary: `Check out of ${row.title} today by ${toLocal(row.end_at, zone)?.slice(11, 16)}`,
          changes: null,
          created_at: new Date(Math.max(Date.parse(dayStart), Date.parse(row.created_at) || 0)).toISOString(),
        });
      }
    }
  }

  const pending = updates.filter(after).sort(byTime);
  if (latest) {
    const page = pending.slice(-limit).reverse();
    return {
      updates: page,
      cursor: page[0] ? `${page[0].created_at}|${page[0].id}` : new Date(now).toISOString(),
      has_more: false,
    };
  }
  const page = pending.slice(0, limit);
  const last = page.at(-1);
  return {
    updates: page.reverse(),
    cursor: last ? `${last.created_at}|${last.id}` : sinceRaw,
    has_more: page.length > 0 && (pending.length > limit || truncated),
  };
}

export interface AgendaItem {
  kind: string;
  at: string;
  local: string | null;
  timezone: string;
  trip_id: string;
  trip_title: string;
  reservation_id?: string;
  place_id?: string;
  type?: string;
  title: string;
  location: string | null;
  private: boolean;
  flight?: { number: string; date: string; status: string | null; status_label: string | null; departure_gate: string | null; departure_terminal: string | null; delay_minutes: number | null; fetched_at: string | null } | null;
}

export async function agendaFor(env: FeedEnv, userId: string, url: URL): Promise<{ from: string; to: string; items: AgendaItem[] }> {
  const days = clampInt(url.searchParams.get("days"), 14, 1, 90);
  const trip = await tripFilter(env, userId, url.searchParams.get("trip"));
  const now = Date.now();
  const from = new Date(now).toISOString();
  const to = new Date(now + days * 86_400_000).toISOString();
  const inWindow = (value: string | null) => {
    const time = value ? Date.parse(value) : NaN;
    return Number.isFinite(time) && time >= now && time <= now + days * 86_400_000;
  };
  const items: AgendaItem[] = [];
  const reservations = await visibleReservations(env, userId, trip);
  const cache = await readCaches(
    env,
    reservations.flatMap((row) => {
      const reference = row.type === "flight" ? flightReference(row) : null;
      return reference ? [`${reference.number}:${reference.date}`] : [];
    }),
  );
  const base = (row: VisibleReservation) => ({
    trip_id: row.trip_id,
    trip_title: row.trip_title,
    reservation_id: row.id,
    type: row.type,
    timezone: validTimeZone(row.timezone),
    private: row.private === 1,
  });

  for (const row of reservations) {
    if (row.type === "flight") {
      const reference = flightReference(row);
      const at = row.start_at ?? (reference ? `${reference.date}T00:00:00.000Z` : null);
      if (!inWindow(at)) continue;
      let flight: AgendaItem["flight"] = null;
      if (reference) {
        const cached = cache.get(`${reference.number}:${reference.date}`);
        const status = cached ? parseCached(cached) : null;
        flight = {
          number: reference.number,
          date: reference.date,
          status: status?.status ?? null,
          status_label: status?.status_label ?? null,
          departure_gate: status?.departure.gate ?? null,
          departure_terminal: status?.departure.terminal ?? null,
          delay_minutes: status?.departure.delay_minutes ?? null,
          fetched_at: status ? cached!.fetched_at : null,
        };
      }
      items.push({ ...base(row), kind: "flight", at: at!, local: toLocal(at, row.timezone), title: row.title, location: row.start_location, flight });
      continue;
    }
    const [startKind, endKind] =
      row.type === "lodging" ? ["check_in", "check_out"] : row.type === "car" ? ["pick_up", "drop_off"] : ["reservation", null];
    if (inWindow(row.start_at)) {
      items.push({ ...base(row), kind: startKind, at: row.start_at!, local: toLocal(row.start_at, row.timezone), title: row.title, location: row.start_location });
    }
    if (endKind && inWindow(row.end_at)) {
      items.push({ ...base(row), timezone: row.arrivalZone, kind: endKind, at: row.end_at!, local: toLocal(row.end_at, row.arrivalZone), title: row.title, location: row.end_location ?? row.start_location });
    }
  }

  // Timed stops (shared and private).
  const tripClause = " AND (?2 = '' OR t.id = ?2)";
  const stops = await env.DB.prepare(
    `SELECT p.id, p.trip_id, t.title AS trip_title, t.timezone, p.name, p.address, p.start_time, 0 AS private
       FROM places p JOIN trips t ON t.id = p.trip_id
      WHERE p.status = 'planned' AND ${MEMBER}${tripClause} AND p.start_time >= ?3 AND p.start_time <= ?4
     UNION ALL
     SELECT p.id, p.trip_id, t.title, t.timezone, p.name, p.address, p.start_time, 1
       FROM private_places p JOIN trips t ON t.id = p.trip_id
      WHERE p.user_id = ?1 AND ${MEMBER}${tripClause} AND p.start_time >= ?3 AND p.start_time <= ?4`,
  )
    .bind(userId, trip ?? "", from, to)
    .all<{ id: string; trip_id: string; trip_title: string; timezone: string; name: string; address: string | null; start_time: string; private: number }>();
  const hidden = await hiddenItems(env, userId);
  for (const stop of stops.results ?? []) {
    if (!stop.private && hidden.has(`place:${stop.id}`)) continue;
    if (!inWindow(stop.start_time)) continue;
    items.push({
      kind: "stop",
      at: stop.start_time,
      local: toLocal(stop.start_time, stop.timezone),
      timezone: validTimeZone(stop.timezone),
      trip_id: stop.trip_id,
      trip_title: stop.trip_title,
      place_id: stop.id,
      title: stop.name,
      location: stop.address,
      private: stop.private === 1,
    });
  }

  items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { from, to, items };
}

