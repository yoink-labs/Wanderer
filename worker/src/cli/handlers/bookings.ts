import { bookingZones } from "../../../shared/bookingZones";
/** Bookings (shared and private), importing them from documents, and flights. */
import { normalizeFlightNumber } from "../../flights";
import { ApiError } from "../../http";
import { importKey } from "../../reservationImport";
import { fromLocal } from "../../time";
import {
  allReservations,
  clear,
  defined,
  destructive,
  expenseRef,
  fileView,
  meta,
  reservationPath,
  reservationRef,
  reservationView,
  tripFlights,
  tz,
  when,
  type Bundle,
  type Handler,
  type Row,
} from "../shared";
import { uploadAll, uploadFile } from "../upload";

function reservationBody(b: Bundle, a: Row, existing?: Row): Row {
  const patch = defined({ ...a.metadata, ...defined({
    departure_timezone: a.departure_timezone, arrival_timezone: a.arrival_timezone, important_note: clear(a.important_note),
  }) });
  const metadata = Object.fromEntries(Object.entries({ ...(existing ? meta(existing) : {}), ...patch })
    .filter(([, value]) => value !== null));
  if ((a.private || existing?._private) && a.expense_ids) {
    throw new ApiError(400, "invalid_link", "Only shared bookings can link to expenses.");
  }
  const { departure, arrival } = bookingZones({
    type: a.type ?? existing?.type, title: a.title ?? existing?.title,
    start_location: a.from ?? existing?.start_location, end_location: a.to ?? existing?.end_location, metadata,
  }, tz(b));
  return defined({
    expense_ids: a.expense_ids?.map((ref: string) => expenseRef(b, ref).id),
    type: a.type,
    title: a.title,
    provider: clear(a.provider),
    confirmation_code: clear(a.confirmation),
    start_at: when(a.start, b, "start", departure),
    end_at: when(a.end, b, "end", arrival),
    start_location: clear(a.from),
    end_location: clear(a.to),
    cost: a.cost,
    currency: a.currency?.toUpperCase() ?? (existing ? undefined : a.cost !== undefined ? b.trip.currency : undefined),
    notes: clear(a.notes),
    metadata: Object.keys(patch).length ? metadata : undefined,
  });
}

function checkDuplicate(b: Bundle, body: Row) {
  const keys = new Set(importKey(body));
  const match = allReservations(b).find(r => importKey(r).some(key => keys.has(key)));
  if (match) throw new ApiError(409, "duplicate_booking", "Possible duplicate. Check the booking or set allow_duplicate to add another.", {
    candidates: [{ id: match.id, title: match.title }],
  });
}

function flightTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const instant = Date.parse(value) || Date.parse(value.replace(" ", "T"));
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

const flightPath = (number: unknown, date: unknown) => `/v1/flights/${encodeURIComponent(normalizeFlightNumber(String(number)))}/${date}`;

export const bookingHandlers: Record<string, Handler> = {
  async reservations_list(ctx, a) {
    const b = await ctx.bundle();
    return allReservations(b)
      .filter((r) => !a.type || r.type === a.type)
      .sort((x, y) => String(x.start_at ?? "9999").localeCompare(String(y.start_at ?? "9999")))
      .map((r) => reservationView(b, r, true));
  },
  async reservations_show(ctx, a) {
    const b = await ctx.bundle();
    const r = reservationRef(b, a.reservation);
    const flight = r.type === "flight" && !r._private ? (await tripFlights(ctx, b)).flights?.[r.id] : undefined;
    return defined({ ...reservationView(b, r), files: b.attachments.filter((f) => f.reservation_id === r.id).map((f) => fileView(b, f)), flight });
  },
  async reservations_add(ctx, a) {
    const b = await ctx.bundle();
    const body = reservationBody(b, a);
    body.type ??= "other";
    if (!a.allow_duplicate) checkDuplicate(b, body);
    if (a.private && a.files) throw new ApiError(400, "invalid_files", "Files can be attached to shared bookings only.");
    const row = await ctx.write("POST", `${ctx.base(b)}/${a.private ? "personal/reservations" : "reservations"}`, body);
    const files = await uploadAll(ctx, b, a.files, { kind: "confirmation", reservation_id: row.id === "(dry-run)" ? undefined : row.id });
    return defined({ ...reservationView(b, { ...row, _private: a.private }), files: files.length ? files.map((f) => ({ id: f.id, name: f.name })) : undefined });
  },
  async reservations_update(ctx, a) {
    const b = await ctx.bundle();
    const r = reservationRef(b, a.reservation);
    const row = await ctx.write("PATCH", reservationPath(ctx, b, r), reservationBody(b, a, r));
    return reservationView(b, { ...r, ...row });
  },
  async reservations_remove(ctx, a) {
    const b = await ctx.bundle();
    const r = reservationRef(b, a.reservation);
    return destructive(ctx, `Delete the booking "${r.title}"`, reservationView(b, r), () => ctx.write("DELETE", reservationPath(ctx, b, r)));
  },
  async reservations_import(ctx, a) {
    const b = await ctx.bundle();
    const items = (a.items as Row[]).map((item) => {
      const body = reservationBody(b, item);
      body.type ??= "other";
      return body;
    });
    const path = `${ctx.base(b)}/reservations/import`;
    if (!a.yes || ctx.dry) {
      // Preview: the server runs the same dedupe without writing.
      const preview = await ctx.request("POST", path, { body: { items, dry_run: true } });
      return {
        preview: true,
        would_create: preview.created.map((r: Row) => reservationView(b, r)),
        duplicates: preview.skipped,
        file: a.file ? (a.file.path ?? a.file.url ?? a.file.name ?? "attached file") : undefined,
        next: "Check these with the person, then resend with yes: true to create them.",
      };
    }
    let attachment: Row | undefined;
    if (a.file) attachment = await uploadFile(ctx, b, a.file, { kind: a.kind ?? "confirmation" });
    const result = await ctx.write("POST", path, defined({ items, attachment_id: attachment?.id }));
    return {
      created: result.created.map((r: Row) => reservationView(b, r)),
      skipped: result.skipped,
      file: attachment ? { id: attachment.id, name: attachment.name } : undefined,
    };
  },

  // Flights
  flights_status: (ctx, a) => ctx.get(flightPath(a.number, a.date)),
  async flights_list(ctx) {
    const b = await ctx.bundle();
    const result = await tripFlights(ctx, b);
    return {
      ...result,
      flights: Object.entries(result.flights ?? {}).map(([id, lookup]) => ({ reservation_id: id, title: b.reservations.find((r) => r.id === id)?.title, ...(lookup as Row) })),
    };
  },
  async flights_track(ctx, a) {
    const b = await ctx.bundle();
    const number = normalizeFlightNumber(String(a.number));
    const reference = { flight_number: number, flight_date: a.date };
    if (!a.allow_duplicate) checkDuplicate(b, { type: "flight", confirmation_code: a.confirmation, metadata: reference });
    let lookup: Row | null = null;
    let warning: string | undefined;
    try {
      lookup = (await ctx.get(flightPath(number, a.date))).flight;
      if (!lookup) warning = "Flight status is not available right now (budget or cache); saved the number and date only.";
    } catch (error) {
      warning = `Could not look the flight up (${error instanceof Error ? error.message : "unknown"}); saved the number and date only.`;
    }
    const dep = lookup?.departure ?? {};
    const arr = lookup?.arrival ?? {};
    const route = dep.airport && arr.airport ? ` ${dep.airport} → ${arr.airport}` : "";
    const body = defined({
      type: "flight",
      title: `${number}${route}`,
      provider: lookup?.airline?.name ?? undefined,
      confirmation_code: clear(a.confirmation),
      start_at: flightTime(dep.scheduled) ?? fromLocal(`${a.date}T12:00`, tz(b)),
      end_at: flightTime(arr.scheduled) ?? undefined,
      start_location: dep.airport ? `${dep.airport_name ?? dep.airport} (${dep.airport})` : undefined,
      end_location: arr.airport ? `${arr.airport_name ?? arr.airport} (${arr.airport})` : undefined,
      metadata: defined({ ...reference, airline: lookup?.airline?.name ?? undefined, terminal: dep.terminal ?? undefined, gate: dep.gate ?? undefined, seat: a.seat, source: "flights_track" }),
    });
    const row = await ctx.write("POST", `${ctx.base(b)}/${a.private ? "personal/reservations" : "reservations"}`, body);
    return defined({ ...reservationView(b, { ...row, _private: a.private }), status: lookup?.status_label, warning });
  },
};
