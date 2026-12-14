/**
 * Name -> id resolution for tool arguments, so a person or a model can say
 * "Japan", "day 3", "Hotel Gion" or "maya" instead of pasting UUIDs.
 *
 * Order: exact id, a kind-specific form (day number/date, "me"), exact
 * case-insensitive name, unique id prefix (6+ chars), unique substring.
 * More than one match is a 409 listing the candidates so the caller can retry
 * with an id. Resolution only ever searches rows the caller already loaded
 * through the REST routes, so it cannot reveal anything new.
 */
import { ApiError } from "../http";

export type Row = Record<string, any>;

export interface PickOptions {
  /** What the thing is called in messages, e.g. "trip", "booking". */
  what: string;
  id?: (row: Row) => string;
  names: (row: Row) => (string | null | undefined)[];
  /** Label shown in the candidate list. */
  label?: (row: Row) => string;
  special?: (ref: string) => Row[] | undefined;
}

const fold = (value: string) => value.normalize("NFKD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();

function candidates(rows: Row[], options: PickOptions) {
  const id = options.id ?? ((row: Row) => String(row.id));
  const label = options.label ?? ((row: Row) => options.names(row).find(Boolean) ?? id(row));
  return rows.slice(0, 15).map((row) => ({ id: id(row), title: label(row) }));
}

export function pick(rows: Row[], ref: string, options: PickOptions): Row {
  const id = options.id ?? ((row: Row) => String(row.id));
  const wanted = fold(ref);
  if (!wanted) throw new ApiError(400, "missing_reference", `Name a ${options.what}.`);
  const one = (matches: Row[]) => {
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new ApiError(409, "ambiguous", `"${ref}" matches ${matches.length} ${options.what}s. Use an id from candidates.`, {
        candidates: candidates(matches, options),
      });
    }
    return null;
  };
  const exactId = rows.filter((row) => id(row).toLowerCase() === wanted);
  if (exactId.length) return exactId[0];
  const special = options.special?.(ref.trim());
  if (special) {
    const found = one(special);
    if (found) return found;
  }
  const names = (row: Row) => options.names(row).filter((n): n is string => typeof n === "string" && n.trim().length > 0).map(fold);
  const exact = one(rows.filter((row) => names(row).includes(wanted)));
  if (exact) return exact;
  if (wanted.length >= 6) {
    const prefix = one(rows.filter((row) => id(row).toLowerCase().startsWith(wanted)));
    if (prefix) return prefix;
  }
  const partial = one(rows.filter((row) => names(row).some((name) => name.includes(wanted))));
  if (partial) return partial;
  throw new ApiError(404, "not_found", `No ${options.what} matches "${ref}".`, rows.length ? { candidates: candidates(rows, options) } : undefined);
}

/** Trips: also "next" = the soonest trip that is in progress or upcoming. */
export function pickTrip(trips: Row[], ref: string, today: string): Row {
  if (/^ledgerly:/i.test(ref)) {
    const key = ref.slice(9).trim();
    const matches = trips.filter(t => key && t.ledgerly_id === key);
    if (!matches.length) throw new ApiError(404, "not_found", "No trip matches this Ledgerly ID.");
    if (matches.length > 1) throw new ApiError(409, "ambiguous", "Multiple trips have this Ledgerly ID. Use a trip ID.");
    return matches[0];
  }
  return pick(trips, ref, {
    what: "trip",
    names: (row) => [row.title],
    label: (row) => `${row.title}${row.start_date ? ` (${row.start_date})` : ""}`,
    special: (value) => {
      if (value.toLowerCase() !== "next") return undefined;
      const open = trips
        .filter((trip) => (trip.end_date ?? trip.start_date ?? "") >= today)
        .sort((a, b) => String(a.start_date ?? "9999").localeCompare(String(b.start_date ?? "9999")));
      if (!open.length) throw new ApiError(404, "not_found", "You have no current or upcoming trip.");
      return [open[0]];
    },
  });
}

export function pickDay(days: Row[], ref: string): Row {
  return pick(days, ref, {
    what: "day",
    names: (row) => [row.title],
    label: (row) => `Day ${Number(row.day_index) + 1}${row.date ? ` ${row.date}` : ""}${row.title ? ` – ${row.title}` : ""}`,
    special: (value) => {
      const number = value.match(/^(?:day\s*)?(\d{1,3})$/i);
      if (number) return days.filter((day) => Number(day.day_index) === Number(number[1]) - 1);
      if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return days.filter((day) => day.date === value);
      return undefined;
    },
  });
}

export function pickMember(members: Row[], ref: string, me: string): Row {
  return pick(members, ref, {
    what: "member",
    id: (row) => String(row.user_id),
    names: (row) => [row.display_name, row.email],
    label: (row) => row.display_name ?? row.email ?? row.user_id,
    special: (value) => (value.toLowerCase() === "me" ? members.filter((m) => m.user_id === me) : undefined),
  });
}
