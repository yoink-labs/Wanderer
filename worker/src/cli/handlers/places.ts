/** Stops (shared and private), place search, and copying guides into a trip. */
import { normalizeTags } from "../../placeSuggestions";
import { ApiError } from "../../http";
import { toLocal } from "../../time";
import { lookupPlaces, search } from "../placeLookup";
import type { Ctx } from "../operations";
import { pick } from "../resolve";
import {
  allPlaces,
  clear,
  day,
  dayNo,
  dayNumber,
  defined,
  destructive,
  listRef,
  placePath,
  placeRef,
  placeView,
  tz,
  when,
  type Bundle,
  type Handler,
  type Row,
} from "../shared";
import { moneyHandlers } from "./money";

function placeTime(b: Bundle, value: string | undefined, dayId: string | null | undefined, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === "") return null;
  if (/^\d{1,2}:\d{2}$/.test(value)) {
    const date = b.days.find((d) => d.id === dayId)?.date;
    if (!date) throw new ApiError(400, "invalid_time", `"${field}" as HH:MM needs a stop on a dated day. Give a full time instead.`);
    return when(`${date}T${value.padStart(5, "0")}`, b, field);
  }
  return when(value, b, field);
}

async function suggestionPath(ctx: Ctx, ref: string) {
  const b = await ctx.bundle();
  const place = pick(b.suggestions, ref, { what: "suggestion", names: r => [r.name] });
  return placePath(ctx, b, place);
}

function editablePlace(b: Bundle, ref: string) {
  return pick([...allPlaces(b), ...b.suggestions], ref, { what: "place", names: r => [r.name] });
}

function placeBody(b: Bundle, a: Row, existing?: Row): Row {
  const dayId = a.day !== undefined ? (a.day === "none" ? null : day(b, a.day).id) : existing?.day_id;
  if ((existing?._private || a.private) && [a.status, a.tags, a.add_tags, a.remove_tags, a.source, a.recommended_by].some(x => x !== undefined)) {
    throw new ApiError(400, "private_place", "Suggestion fields require a shared place.");
  }
  const unplanned = (a.status ?? existing?.status ?? "planned") !== "planned";
  if (unplanned && a.day !== undefined && dayId) {
    throw new ApiError(400, "invalid_day", "Only planned places can have a day.");
  }
  const clearSchedule = unplanned && a.status !== undefined;
  const clearTimes = clearSchedule || (a.status === "planned" && existing && !dayId);
  if (unplanned && !clearSchedule && (a.time || a.end_time)) {
    throw new ApiError(400, "invalid_time", "Only planned places can have times.");
  }
  let tags: string[] | undefined;
  if (a.tags || a.add_tags || a.remove_tags) {
    const set = new Set(normalizeTags(a.tags ?? existing?.tags ?? []));
    for (const tag of normalizeTags(a.add_tags ?? [])) set.add(tag);
    for (const tag of normalizeTags(a.remove_tags ?? [])) set.delete(tag);
    tags = normalizeTags([...set]);
  }
  return defined({
    status: a.status, tags, source: clear(a.source), recommended_by: clear(a.recommended_by),
    name: a.name,
    day_id: clearSchedule ? null : a.day !== undefined ? dayId : undefined,
    start_time: clearTimes ? null : placeTime(b, a.time, dayId, "time"),
    end_time: clearTimes ? null : placeTime(b, a.end_time, dayId, "end_time"),
    category: a.category,
    notes: clear(a.notes),
    address: clear(a.address),
    lat: a.lat,
    lng: a.lng,
    website: clear(a.website),
    phone: clear(a.phone),
    list_id: a.list !== undefined ? (a.list === "none" ? null : listRef(b, a.list).id) : undefined,
  });
}

export const placeHandlers: Record<string, Handler> = {
  async places_search(ctx, a) {
    return search(ctx, String(a.query), a.trip ? await ctx.bundle() : undefined);
  },
  async places_list(ctx, a) {
    const b = await ctx.bundle();
    const status = a.status ?? "planned";
    let rows = [...allPlaces(b), ...b.suggestions].filter(p => status === "all" || (p.status ?? "planned") === status);
    if (a.category) rows = rows.filter(p => p.category === a.category);
    const tags = normalizeTags(a.tags ?? []);
    if (tags.length) rows = rows.filter(p => tags[a.tags_mode === "all" ? "every" : "some"](tag => p.tags?.includes(tag)));
    if (a.day) rows = rows.filter((p) => p.day_id === day(b, a.day).id);
    if (a.list) rows = rows.filter((p) => p.list_id === listRef(b, a.list).id);
    if (a.unscheduled) rows = rows.filter((p) => !p.day_id);
    const order = (p: Row) => (dayNumber(b, p.day_id) ?? 9999) * 100_000 + Number(p.position ?? 0);
    return rows.sort((x, y) => order(x) - order(y)).map((p) => placeView(b, p));
  },
  async places_add(ctx, a) {
    const b = await ctx.bundle();
    const body = placeBody(b, a);
    const unresolved = a.lookup && (await lookupPlaces(ctx, b, [{ body }])).length > 0;
    const siblings = allPlaces(b).filter((p) => (p.day_id ?? null) === (body.day_id ?? null));
    body.position = siblings.reduce((max, p) => Math.max(max, Number(p.position ?? 0)), -1) + 1;
    const row = await ctx.write("POST", `${ctx.base(b)}/${a.private ? "personal/places" : "places"}`, body);
    return { ...row, lookup_unresolved: unresolved || undefined, day: dayNumber(b, row.day_id), time_local: toLocal(row.start_time, tz(b)), private: a.private || undefined };
  },
  async places_update(ctx, a) {
    const b = await ctx.bundle();
    const p = editablePlace(b, a.place);
    const body = placeBody(b, a, p);
    const unresolved = a.lookup && (await lookupPlaces(ctx, b, [{ body, existing: p }])).length > 0;
    // A lookup-only miss or a complete place has no fields to PATCH.
    const row = a.lookup && !Object.keys(body).length ? placeView(b, p) : await ctx.write("PATCH", placePath(ctx, b, p), body);
    return { ...row, lookup_unresolved: unresolved || undefined, lookup_skipped: ctx.dry && a.lookup || undefined };
  },
  async suggestions_add(ctx, a) {
    const b = await ctx.bundle();
    const names = new Set([...b.places, ...b.suggestions].map(p => p.name.trim().toLowerCase()));
    const skipped: string[] = [];
    const rows: Row[] = [];
    const start = b.suggestions.reduce((max, p) => Math.max(max, p.position), -1) + 1;
    for (const item of a.suggestions) {
      const name = item.name.trim();
      if (!name) throw new ApiError(400, "invalid_name", "A suggestion needs a name.");
      if (names.has(name.toLowerCase())) { skipped.push(name); continue; }
      names.add(name.toLowerCase());
      const body = placeBody(b, { list: a.list, ...item, name, status: "suggested" });
      rows.push({ ...body, position: start + rows.length });
    }
    const unresolved = a.lookup ? await lookupPlaces(ctx, b, rows.map(body => ({ body }))) : [];
    const added = rows.length ? await ctx.write("POST", `${ctx.base(b)}/places`, rows) : [];
    return defined({
      added: rows.length, skipped, unresolved, suggestions: ctx.dry ? rows : added,
      lookup_skipped: ctx.dry && a.lookup ? "Place searches are skipped during dry runs." : undefined,
    });
  },
  async suggestions_vote(ctx, a) {
    const value = a.vote === "up" ? 1 : a.vote === "down" ? -1 : 0;
    return ctx.write("PUT", await suggestionPath(ctx, a.place) + "/vote", { value });
  },
  async suggestions_comments_list(ctx, a) {
    return ctx.get(await suggestionPath(ctx, a.place) + "/comments");
  },
  async suggestions_comment_add(ctx, a) {
    const body = a.body.trim();
    if (!body) throw new ApiError(400, "invalid_comment", "Enter a comment.");
    return ctx.write("POST", await suggestionPath(ctx, a.place) + "/comments", { body });
  },
  async suggestions_comment_delete(ctx, a) {
    const path = await suggestionPath(ctx, a.place) + "/comments";
    const comment = pick(await ctx.get<Row[]>(path), a.comment, {
      what: "comment",
      names: () => [],
      label: row => (row.author_name || "Traveler") + ": " + [...String(row.body)].slice(0, 40).join(""),
    });
    return destructive(ctx, "Delete this suggestion comment", comment,
      () => ctx.write("DELETE", path + "/" + comment.id));
  },
  async suggestions_promote(ctx, a) {
    const b = await ctx.bundle();
    const p = pick(b.suggestions, a.place, { what: "suggestion", names: r => [r.name] });
    const day_id = a.day ? day(b, a.day).id : null;
    const position = b.places.filter(x => x.day_id === day_id).reduce((max, x) => Math.max(max, x.position), -1) + 1;
    return ctx.write("PATCH", placePath(ctx, b, p), defined({
      status: "planned", day_id, position,
      start_time: day_id ? placeTime(b, a.time, day_id, "time") : null, end_time: null,
    }));
  },
  async suggestions_dismiss(ctx, a) {
    const b = await ctx.bundle();
    const p = pick(b.suggestions, a.place, { what: "suggestion", names: r => [r.name] });
    return ctx.write("PATCH", placePath(ctx, b, p), { status: a.restore ? "suggested" : "dismissed" });
  },
  async tags_list(ctx, a) {
    const b = await ctx.bundle();
    const rows = await ctx.get<Row[]>(`${ctx.base(b)}/tags`);
    const key = !a.status || a.status === "all" ? "total" : a.status;
    return rows.map(row => ({ tag: row.tag, count: row[key] })).filter(row => row.count);
  },
  async places_move(ctx, a) {
    const b = await ctx.bundle();
    const p = placeRef(b, a.place);
    const target = a.day === undefined ? p.day_id ?? null : a.day === "none" ? null : day(b, a.day).id;
    const pool: Row[] = (p._private ? b.personal.private_places.map((x) => ({ ...x, _private: true })) : b.places)
      .filter((x) => (x.day_id ?? null) === target && x.id !== p.id)
      .sort((x, y) => x.position - y.position);
    const at = Math.min(pool.length, Math.max(0, (a.position ?? pool.length + 1) - 1));
    pool.splice(at, 0, p);
    // The whole new order goes in one REST call (one D1 batch), and only when something moves.
    const moved = (p.day_id ?? null) !== target || pool.some((row, position) => row.position !== position);
    if (moved) {
      await ctx.write("POST", `${ctx.base(b)}/${p._private ? "personal/places" : "places"}/reorder`, { day_id: target, ids: pool.map((row) => row.id) });
    }
    return { id: p.id, name: p.name, day: dayNumber(b, target), position: at + 1 };
  },
  async places_visit(ctx, a) {
    const b = await ctx.bundle();
    const p = placeRef(b, a.place);
    const visited = a.visited !== false;
    const row = await ctx.write("PATCH", placePath(ctx, b, p), { visited_at: visited ? new Date().toISOString() : null });
    let expense: Row | undefined;
    if (a.cost !== undefined && visited) {
      const category = ({ food: "food", lodging: "lodging", transport: "transport", shopping: "shopping" } as Record<string, string>)[p.category] ?? "activities";
      expense = (await moneyHandlers.expenses_add(ctx, {
        trip: a.trip, title: p.name, amount: a.cost, currency: a.currency, category, payer: a.payer, ...(p._private ? {} : { place: p.id }), dry_run: a.dry_run,
      })) as Row;
    }
    return defined({ id: row.id ?? p.id, name: p.name, visited_at: row.visited_at, expense });
  },
  async places_remove(ctx, a) {
    const b = await ctx.bundle();
    const p = editablePlace(b, a.place);
    return destructive(ctx, `Delete the place "${p.name}"`, placeView(b, p), () => ctx.write("DELETE", placePath(ctx, b, p)));
  },

  // Guides
  guides_search: (ctx, a) => ctx.get(`/v1/guides${a.query ? `?q=${encodeURIComponent(a.query)}` : ""}`),
  async guides_show(ctx, a) {
    const guide = pick(await ctx.get<Row[]>("/v1/guides"), a.guide, { what: "guide", names: (r) => [r.title] });
    return { ...guide, places: await ctx.get(`/v1/guides/${guide.id}/places`) };
  },
  async guides_copy(ctx, a) {
    const guide = (await placeHandlers.guides_show(ctx, a)) as Row;
    const b = await ctx.bundle();
    const target = a.day ? day(b, a.day) : null;
    let listId: string | undefined;
    if (!target) listId = (await ctx.write("POST", `${ctx.base(b)}/lists`, { title: guide.title, position: b.lists.length })).id;
    const start = allPlaces(b).filter((p) => (p.day_id ?? null) === (target?.id ?? null)).length;
    const places = (guide.places as Row[]).map((p, i) => defined({
      name: p.name, address: p.address ?? undefined, lat: p.lat ?? undefined, lng: p.lng ?? undefined, notes: p.notes ?? undefined, photo_url: p.photo_url ?? undefined,
      day_id: target?.id, list_id: listId === "(dry-run)" ? undefined : listId, position: start + i,
    }));
    if (!places.length) return { copied: 0 };
    const rows = await ctx.write("POST", `${ctx.base(b)}/places`, places);
    return { copied: places.length, guide: guide.title, day: target ? dayNo(target) : undefined, list: target ? undefined : guide.title, places: Array.isArray(rows) ? rows.map((p) => ({ id: p.id, name: p.name })) : undefined };
  },
};
