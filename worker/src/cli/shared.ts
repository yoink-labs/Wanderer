import { bookingZones } from "../../shared/bookingZones";
/**
 * What the tool handlers share: the trip bundle type, small value helpers,
 * name resolution for each kind of thing, and the compact views tools return.
 */
import { ApiError, sha256Hex } from "../http";
import { parseMetadata } from "../reservationImport";
import { fromLocal, toLocal, validTimeZone } from "../time";
import { pick, pickDay, pickMember, type Row } from "./resolve";
import type { Ctx } from "./operations";

export type { Row };
export type Handler = (ctx: Ctx, a: Row) => Promise<unknown>;

/** GET /v1/trips/:id/bundle. */
export interface Bundle {
  trip: Row;
  days: Row[];
  places: Row[];
  suggestions: Row[];
  lists: Row[];
  reservations: Row[];
  expenses: Row[];
  expense_splits: Row[];
  settlements: Row[];
  checklist: Row[];
  members: Row[];
  guests: Row[];
  personal: { overrides: Row[]; private_places: Row[]; private_reservations: Row[] };
  attachments: Row[];
}

// Values ---------------------------------------------------------------------

export const tz = (b: Bundle) => validTimeZone(b.trip.timezone);
export const clear = (value: unknown) => (value === "" ? null : value);

export function defined<T extends Row>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) as T;
}

/** A local or ISO time in the trip timezone -> ISO. "" clears. */
export function when(value: string | undefined, b: Bundle, field: string, zone = tz(b)): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === "") return null;
  const parsed = fromLocal(value, zone);
  if (!parsed) throw new ApiError(400, "invalid_time", `"${field}" must look like 2026-12-20T14:30 or an ISO time.`);
  return parsed;
}

export function assertTimeZone(value: string | undefined): string | undefined {
  if (value && validTimeZone(value) !== value) throw new ApiError(400, "invalid_timezone", "Use an IANA timezone such as Europe/Lisbon.");
  return value;
}

export function meta(row: Row): Row {
  return parseMetadata(row.metadata);
}

/** Destructive tools: preview with a revision, then apply only when yes + the same revision come back. */
export async function destructive(ctx: Ctx, action: string, before: unknown, apply: () => Promise<unknown>) {
  const revision = (await sha256Hex(JSON.stringify([ctx.name, before]))).slice(0, 32);
  if (!ctx.a.yes || ctx.dry) {
    return { preview: true, action, before, revision, next: "Show this to the person, then resend with yes: true and this revision." };
  }
  if (ctx.a.revision !== revision) {
    throw new ApiError(409, "stale_preview", "The item changed or no revision was sent. Ask for a fresh preview and confirm that.");
  }
  await apply();
  return { applied: true, action };
}

/** Live flight status for a trip's bookings; empty when it cannot be read. */
export const tripFlights = (ctx: Ctx, b: Bundle) => ctx.get(`${ctx.base(b)}/flights`).catch(() => ({ flights: {} }));

// Resolution ------------------------------------------------------------------

export const day = (b: Bundle, ref: string) => pickDay(b.days, ref);
/** 1-based day number of a day row. */
export const dayNo = (d: Row) => Number(d.day_index) + 1;
export const dayNumber = (b: Bundle, id: string | null | undefined) => {
  const found = b.days.find((d) => d.id === id);
  return found ? dayNo(found) : null;
};

export function allPlaces(b: Bundle): Row[] {
  return [...b.places, ...b.personal.private_places.map((p) => ({ ...p, _private: true }))];
}
export function allReservations(b: Bundle): Row[] {
  return [...b.reservations, ...b.personal.private_reservations.map((r) => ({ ...r, _private: true }))];
}
export const placeRef = (b: Bundle, ref: string) => pick(allPlaces(b), ref, { what: "stop", names: (r) => [r.name] });
export const reservationRef = (b: Bundle, ref: string) =>
  pick(allReservations(b), ref, {
    what: "booking",
    names: (r) => [r.title, r.confirmation_code, meta(r).flight_number],
    label: (r) => `${r.title}${r.start_at ? ` (${toLocal(r.start_at, bookingZones(r, tz(b)).departure)})` : ""}`,
  });
/** Shared (not private) stops and bookings: what expenses, files and the personal layer can point at. */
export const sharedPlaceRef = (b: Bundle, ref: string) => pick(b.places, ref, { what: "shared stop", names: (r) => [r.name] });
export const sharedReservationRef = (b: Bundle, ref: string) =>
  pick(b.reservations, ref, { what: "shared booking", names: (r) => [r.title, r.confirmation_code] });
export const expenseRef = (b: Bundle, ref: string) =>
  pick(b.expenses, ref, { what: "expense", names: (r) => [r.title], label: (r) => `${r.title} ${r.amount} ${r.currency}` });
export const listRef = (b: Bundle, ref: string) => pick(b.lists, ref, { what: "list", names: (r) => [r.title] });
export const fileRef = (b: Bundle, ref: string) => pick(b.attachments, ref, { what: "file", names: (r) => [r.name] });
export const memberRef = (ctx: Ctx, b: Bundle, ref: string) => String(pickMember([...b.members, ...b.guests], ref, ctx.user.id).user_id);

export const placePath = (ctx: Ctx, b: Bundle, p: Row) => `${ctx.base(b)}/${p._private ? "personal/places" : "places"}/${p.id}`;
export const reservationPath = (ctx: Ctx, b: Bundle, r: Row) => `${ctx.base(b)}/${r._private ? "personal/reservations" : "reservations"}/${r.id}`;

export function memberName(b: Bundle, id: string | null | undefined, me?: string): string | null {
  if (!id) return null;
  if (id === me) return "you";
  const member = b.members.find((m) => m.user_id === id) ?? b.guests.find(g => g.user_id === id);
  return member?.display_name ?? member?.email ?? "former member";
}

function hiddenSet(b: Bundle): Set<string> {
  return new Set(b.personal.overrides.filter((o) => o.hidden).map((o) => `${o.item_type}:${o.item_id}`));
}

// Views -------------------------------------------------------------------------

export function placeView(b: Bundle, p: Row): Row {
  return defined({
    id: p.id,
    name: p.name,
    status: p.status ?? "planned",
    ...(p.status && p.status !== "planned" ? {
      upvotes: p.upvotes, downvotes: p.downvotes, score: p.score,
      my_vote: p.my_vote, comment_count: p.comment_count,
    } : {}),
    tags: p.tags ?? [],
    source: p.source ?? null,
    recommended_by: p.recommended_by ?? null,
    day: dayNumber(b, p.day_id),
    day_id: p.day_id ?? null,
    position: p.position,
    category: p.category,
    time_local: toLocal(p.start_time, tz(b)),
    end_local: toLocal(p.end_time, tz(b)) ?? undefined,
    start_time: p.start_time ?? null,
    address: p.address ?? undefined,
    lat: p.lat ?? undefined,
    lng: p.lng ?? undefined,
    notes: p.notes ?? undefined,
    list: b.lists.find((l) => l.id === p.list_id)?.title,
    visited_at: p.visited_at ?? undefined,
    private: p._private ? true : undefined,
    hidden_for_you: hiddenSet(b).has(`place:${p.id}`) ? true : undefined,
  });
}

export function reservationView(b: Bundle, r: Row, compact = false): Row {
  const files = b.attachments.filter((f) => f.reservation_id === r.id);
  const zones = bookingZones(r, tz(b));
  return defined({
    id: r.id,
    type: r.type,
    title: r.title,
    provider: r.provider ?? undefined,
    confirmation_code: r.confirmation_code ?? undefined,
    start_at: r.start_at ?? null,
    start_local: toLocal(r.start_at, zones.departure),
    end_at: r.end_at ?? null,
    end_local: toLocal(r.end_at, zones.arrival),
    start_location: r.start_location ?? undefined,
    end_location: r.end_location ?? undefined,
    departure_timezone: zones.departure,
    arrival_timezone: zones.arrival,
    expense_ids: r.expense_ids ?? [],
    expenses: compact ? undefined : b.expenses.filter(e => r.expense_ids?.includes(e.id)).map(e => defined({
      id: e.id, title: e.title, amount: e.amount, currency: e.currency,
      passenger: e.passenger ?? undefined, ticket_number: e.ticket_number ?? undefined,
    })),
    cost: r.cost ?? undefined,
    currency: r.currency ?? undefined,
    important_note: meta(r).important_note ?? undefined,
    notes: compact ? undefined : r.notes ?? undefined,
    metadata: !compact && Object.keys(meta(r)).length ? meta(r) : undefined,
    files: files.length || undefined,
    private: r._private ? true : undefined,
    hidden_for_you: hiddenSet(b).has(`reservation:${r.id}`) ? true : undefined,
  });
}

export function fileView(b: Bundle, f: Row): Row {
  return defined({
    id: f.id,
    name: f.name,
    kind: f.kind ?? "document",
    mime_type: f.mime_type,
    size_bytes: f.size_bytes,
    note: f.note ?? undefined,
    reservation: f.reservation_id ? { id: f.reservation_id, title: allReservations(b).find((r) => r.id === f.reservation_id)?.title } : undefined,
    expense_ids: f.expense_ids,
    expenses: f.expense_ids?.map((id: string) => ({ id, title: b.expenses.find(e => e.id === id)?.title })),
    expense: f.expense_id ? { id: f.expense_id, title: b.expenses.find((e) => e.id === f.expense_id)?.title } : undefined,
    place: f.place_id ? { id: f.place_id, name: b.places.find((p) => p.id === f.place_id)?.name } : undefined,
    created_at: f.created_at,
  });
}
