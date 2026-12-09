/** Wall-clock conversions in a trip's IANA timezone, without a date library. */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let value = formatters.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, value);
  }
  return value;
}

export function validTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return "UTC";
  try {
    formatter(timeZone);
    return timeZone;
  } catch {
    return "UTC";
  }
}

/** Milliseconds the zone is ahead of UTC at the given instant. */
function offsetAt(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    formatter(timeZone).formatToParts(new Date(instant)).map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** "2026-12-20T14:30" (wall clock in the zone) for a UTC instant. */
export function toLocal(value: string | null | undefined, timeZone: string): string | null {
  if (!value) return null;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return null;
  const zone = validTimeZone(timeZone);
  return new Date(instant + offsetAt(instant, zone)).toISOString().slice(0, 16);
}

/** Today's date (YYYY-MM-DD) in the zone. */
export function localDate(instant: number, timeZone: string): string {
  return new Date(instant + offsetAt(instant, validTimeZone(timeZone))).toISOString().slice(0, 10);
}

/**
 * Accepts a full ISO instant (with Z or an offset) as is, or a wall-clock
 * "YYYY-MM-DDTHH:mm[:ss]" / "YYYY-MM-DD HH:mm" in the trip zone, and returns
 * a UTC ISO string. A bare date becomes noon in the zone. Null on nonsense.
 */
export function fromLocal(value: string, timeZone: string): string | null {
  const text = value.trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(text) && /T|\s/.test(text)) {
    const instant = Date.parse(text);
    return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
  }
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!match) return null;
  const [, y, mo, d, h = "12", mi = "00", s = "00"] = match;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (!Number.isFinite(wall)) return null;
  const check = new Date(wall).toISOString();
  if (check.slice(0, 10) !== `${y}-${mo}-${d}`) return null;
  const zone = validTimeZone(timeZone);
  let instant = wall - offsetAt(wall, zone);
  instant = wall - offsetAt(instant, zone);
  return new Date(instant).toISOString();
}
