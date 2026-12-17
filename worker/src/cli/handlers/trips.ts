/** Trips and what hangs directly off them: days, lists, checklist and notes. */
import { tripCosts } from "../../../shared/tripCosts";
import { shareBase } from "../../http";
import { exportTrip } from "../export";
import { nets, simplify } from "../money";
import { pick } from "../resolve";
import { prepareCover } from "../upload";
import {
  allPlaces,
  allReservations,
  assertTimeZone,
  clear,
  day,
  dayNo,
  defined,
  destructive,
  listRef,
  memberName,
  placeView,
  reservationView,
  tripFlights,
  tz,
  type Handler,
} from "../shared";

export const tripHandlers: Record<string, Handler> = {
  async trips_list(ctx, a) {
    const today = new Date().toISOString().slice(0, 10);
    const filter = a.when ?? "all";
    return (await ctx.trips())
      .filter((t) => {
        const start = t.start_date ?? "";
        const end = t.end_date ?? t.start_date ?? "";
        if (filter === "upcoming") return start > today;
        if (filter === "current") return start && start <= today && end >= today;
        if (filter === "past") return end && end < today;
        return true;
      })
      .sort((x, y) => String(x.start_date ?? "9999").localeCompare(String(y.start_date ?? "9999")))
      .map((t) => defined({
        id: t.id, ledgerly_id: t.ledgerly_id ?? undefined, title: t.title, destination: t.destination ?? undefined, start_date: t.start_date, end_date: t.end_date,
        timezone: t.timezone, currency: t.currency, stops: t.place_count, owner: t.owner_id === ctx.user.id,
      }));
  },
  async trips_show(ctx) {
    const b = await ctx.bundle();
    return {
      ...b.trip,
      guests: b.guests,
      share_url: b.trip.share_token ? `${shareBase(ctx.env)}/s/${b.trip.share_token}` : null,
      role: b.members.find((m) => m.user_id === ctx.user.id)?.role ?? (b.trip.owner_id === ctx.user.id ? "owner" : null),
      days: b.days.map((d) => ({ day: dayNo(d), id: d.id, date: d.date, title: d.title, stops: b.places.filter((p) => p.day_id === d.id).length })),
    };
  },
  async trips_context(ctx) {
    const b = await ctx.bundle();
    const flights = await tripFlights(ctx, b);
    const places = allPlaces(b);
    const net = nets(b);
    const costs = tripCosts(b.expenses, b.reservations, ctx.user.id, b.trip.currency);
    return {
      trip: defined({ id: b.trip.id, ledgerly_id: b.trip.ledgerly_id ?? undefined, travelers: b.trip.travelers, title: b.trip.title, destination: b.trip.destination, start_date: b.trip.start_date, end_date: b.trip.end_date, timezone: tz(b), currency: b.trip.currency, budget: b.trip.budget ?? undefined, notes: b.trip.notes || undefined }),
      you: { user_id: ctx.user.id, role: b.members.find((m) => m.user_id === ctx.user.id)?.role ?? "owner" },
      guests: b.guests,
      members: b.members.map((m) => ({ user_id: m.user_id, name: m.display_name ?? m.email, email: m.email, role: m.role })),
      days: b.days.map((d) => defined({
        day: dayNo(d), id: d.id, date: d.date, title: d.title ?? undefined, notes: d.notes || undefined,
        stops: places.filter((p) => p.day_id === d.id).sort((x, y) => x.position - y.position).map((p) => placeView(b, p)),
      })),
      unscheduled: places.filter((p) => !p.day_id).map((p) => placeView(b, p)),
      lists: b.lists.map((l) => ({ id: l.id, title: l.title })),
      reservations: allReservations(b).map((r) => {
        const live = flights.flights?.[r.id]?.flight;
        return defined({
          ...reservationView(b, r, true),
          files: b.attachments.filter((f) => f.reservation_id === r.id).map((f) => ({ id: f.id, name: f.name, kind: f.kind })),
          flight_status: live ? { status: live.status_label, departure: live.departure, arrival: live.arrival } : undefined,
        });
      }),
      money: {
        currency: b.trip.currency,
        ...costs,
        spent: costs.actual,
        budget: b.trip.budget ?? null,
        expenses: b.expenses.length,
        balances: net.map((n) => ({ ...n, name: memberName(b, n.user_id, ctx.user.id) })),
        settle: simplify(net).map((p) => ({ ...p, from_name: memberName(b, p.from, ctx.user.id), to_name: memberName(b, p.to, ctx.user.id) })),
      },
      checklist: b.checklist.map((c) => ({ id: c.id, title: c.title, done: c.is_checked })),
      files: b.attachments.length,
      personal: { hidden: b.personal.overrides.filter((o) => o.hidden).length, overrides: b.personal.overrides.filter((o) => !o.hidden).length },
    };
  },
  trips_create: (ctx, a) =>
    ctx.write("POST", "/v1/trips", defined({
      ledgerly_id: clear(a.ledgerly_id), travelers: a.travelers,
      title: a.title, destination: a.destination, start_date: a.start, end_date: a.end, currency: a.currency?.toUpperCase(),
      timezone: assertTimeZone(a.timezone), notes: a.notes, budget: a.budget,
    })),
  async trips_update(ctx, a) {
    const b = await ctx.bundle();
    const body = defined({
      ledgerly_id: clear(a.ledgerly_id), travelers: a.travelers,
      title: a.title, destination: clear(a.destination), currency: a.currency?.toUpperCase(), timezone: assertTimeZone(a.timezone), notes: clear(a.notes),
      budget: a.budget === undefined ? undefined : a.budget === 0 ? null : a.budget,
      // Days follow the dates only when both are sent.
      start_date: a.start ?? (a.end ? b.trip.start_date : undefined),
      end_date: a.end ?? (a.start ? b.trip.end_date : undefined),
    });
    if (!a.cover) return ctx.write("PATCH", ctx.base(b), body);
    const loadCover = prepareCover(ctx, b, a.cover);
    if (ctx.dry) return ctx.write("PATCH", ctx.base(b), { ...body, cover: "(public image)" });
    return ctx.request("PATCH", ctx.base(b), { body, loadCover });
  },
  async trips_delete(ctx) {
    const b = await ctx.bundle();
    return destructive(ctx, `Delete the trip "${b.trip.title}" and everything in it`, {
      id: b.trip.id, title: b.trip.title, days: b.days.length, stops: b.places.length, bookings: b.reservations.length, expenses: b.expenses.length, files: b.attachments.length,
    }, () => ctx.write("DELETE", ctx.base(b)));
  },
  async trips_export(ctx, a) {
    return exportTrip(await ctx.bundle(), a.format ?? "markdown");
  },

  // Days: inserting or removing one shifts the later days in a single REST call (one D1 batch).
  async days_list(ctx) {
    const b = await ctx.bundle();
    return b.days.map((d) => defined({ day: dayNo(d), id: d.id, date: d.date, title: d.title ?? undefined, notes: d.notes || undefined, stops: allPlaces(b).filter((p) => p.day_id === d.id).length }));
  },
  async days_add(ctx, a) {
    const b = await ctx.bundle();
    const sorted = [...b.days].sort((x, y) => x.day_index - y.day_index);
    const after = a.after ? day(b, a.after) : sorted.at(-1);
    const index = after ? dayNo(after) : 0;
    const created = await ctx.write("POST", `${ctx.base(b)}/days/insert`, defined({ index, title: a.title, notes: a.notes }));
    return { ...created, day: index + 1 };
  },
  async days_update(ctx, a) {
    const b = await ctx.bundle();
    const d = day(b, a.day);
    return ctx.write("PATCH", `${ctx.base(b)}/days/${d.id}`, defined({ title: clear(a.title), notes: clear(a.notes) }));
  },
  async days_remove(ctx, a) {
    const b = await ctx.bundle();
    const d = day(b, a.day);
    const stops = allPlaces(b).filter((p) => p.day_id === d.id);
    return destructive(ctx, `Remove day ${dayNo(d)}${d.date ? ` (${d.date})` : ""}; its ${stops.length} stop(s) become unscheduled`, {
      id: d.id, day: dayNo(d), date: d.date, title: d.title, stops: stops.map((p) => p.name),
    }, () => ctx.write("POST", `${ctx.base(b)}/days/${d.id}/remove`));
  },

  // Lists
  async lists_list(ctx) {
    const b = await ctx.bundle();
    return b.lists.map((l) => ({ id: l.id, title: l.title, suggestions: b.suggestions.filter(p => p.list_id === l.id && p.status !== "dismissed").length, stops: allPlaces(b).filter((p) => p.list_id === l.id).length }));
  },
  async lists_create(ctx, a) {
    const b = await ctx.bundle();
    return ctx.write("POST", `${ctx.base(b)}/lists`, { title: a.title, position: b.lists.length });
  },
  async lists_delete(ctx, a) {
    const b = await ctx.bundle();
    const l = listRef(b, a.list);
    return destructive(ctx, `Delete the list "${l.title}" (its stops stay on the trip)`, { id: l.id, title: l.title, stops: b.places.filter((p) => p.list_id === l.id).map((p) => p.name) },
      () => ctx.write("DELETE", `${ctx.base(b)}/lists/${l.id}`));
  },

  // Checklist
  async checklist_list(ctx) {
    const b = await ctx.bundle();
    return b.checklist.map((c) => ({ id: c.id, title: c.title, done: c.is_checked }));
  },
  async checklist_add(ctx, a) {
    const b = await ctx.bundle();
    const start = b.checklist.reduce((max, c) => Math.max(max, Number(c.position ?? 0)), -1) + 1;
    const rows = await ctx.write("POST", `${ctx.base(b)}/checklist`, (a.titles as string[]).map((title, i) => ({ title, position: start + i })));
    return Array.isArray(rows) ? rows.map((c) => ({ id: c.id, title: c.title, done: c.is_checked })) : rows;
  },
  async checklist_check(ctx, a) {
    const b = await ctx.bundle();
    const c = pick(b.checklist, a.item, { what: "checklist item", names: (r) => [r.title] });
    const row = await ctx.write("PATCH", `${ctx.base(b)}/checklist/${c.id}`, { is_checked: a.done !== false });
    return { id: c.id, title: c.title, done: row.is_checked ?? a.done !== false };
  },
  async checklist_remove(ctx, a) {
    const b = await ctx.bundle();
    const c = pick(b.checklist, a.item, { what: "checklist item", names: (r) => [r.title] });
    return destructive(ctx, `Delete the checklist item "${c.title}"`, { id: c.id, title: c.title }, () => ctx.write("DELETE", `${ctx.base(b)}/checklist/${c.id}`));
  },

  // Notes
  async notes_show(ctx, a) {
    const b = await ctx.bundle();
    if (a.day) {
      const d = day(b, a.day);
      return { day: dayNo(d), date: d.date, notes: d.notes ?? "" };
    }
    return { trip: b.trip.title, notes: b.trip.notes ?? "" };
  },
  async notes_set(ctx, a) {
    const b = await ctx.bundle();
    const target = a.day ? day(b, a.day) : null;
    const current = String((target ? target.notes : b.trip.notes) ?? "");
    const notes = a.append && current ? `${current}\n${a.text}` : String(a.text);
    const path = target ? `${ctx.base(b)}/days/${target.id}` : ctx.base(b);
    await ctx.write("PATCH", path, { notes: notes || null });
    return { ...(target ? { day: dayNo(target) } : { trip: b.trip.title }), notes };
  },
};
