// Offline IATA data grouped by zone from iata-tz 1.0.3, src/airports.json.
// See airportZones.LICENSE. Only match explicit codes, never city names.
import airports from "./airportZones.json";

const byCode = new Map<string, string>();
for (const [zone, codes] of Object.entries(airports)) {
  for (const code of codes.split(" ")) byCode.set(code, zone);
}

export interface Route {
  start_at?: unknown;
  type?: unknown;
  title?: unknown;
  start_location?: unknown;
  end_location?: unknown;
  metadata?: unknown;
}

const validZones = new Set<string>();

export function airportCode(location: unknown, fallback?: string) {
  const value = typeof location === "string" ? location.trim() : "";
  const code = /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase()
    : value.match(/\(([A-Z]{3})\)|^([A-Z]{3})\b/)?.slice(1).find(Boolean);
  return code || fallback;
}

export function bookingAirportCodes(row: Route) {
  const route = row.type === "flight" && typeof row.title === "string"
    ? row.title.match(/\b([A-Z]{3})\s*(?:→|->|–|-|to)\s*([A-Z]{3})\b/) : null;
  return {
    from: airportCode(row.start_location, route?.[1]),
    to: airportCode(row.end_location, route?.[2]),
  };
}

export function bookingZones(row: Route, tripZone: string) {
  const metadata = row.metadata as Record<string, unknown> | undefined;
  const { from, to } = bookingAirportCodes(row);
  const choose = (explicit: unknown, code?: string) => {
    const zone = typeof explicit === "string" && explicit ? explicit : row.type === "flight" && code ? byCode.get(code) : undefined;
    if (!zone) return tripZone;
    try {
      if (!validZones.has(zone)) {
        new Intl.DateTimeFormat("en", { timeZone: zone });
        validZones.add(zone);
      }
      return zone;
    } catch {
      return tripZone;
    }
  };
  return {
    departure: choose(metadata?.departure_timezone, from),
    arrival: choose(metadata?.arrival_timezone, to),
  };
}

/** Flight status and duplicate detection use the airline's local departure date. */
export function flightDay(row: Route): string | null {
  const metadata = row.metadata as Record<string, unknown> | undefined;
  const date = metadata?.flight_date ?? metadata?.flightDate;
  if (typeof date === "string" && date) return date;
  const start = typeof row.start_at === "string" ? Date.parse(row.start_at) : NaN;
  if (!Number.isFinite(start)) return null;
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: bookingZones(row, "UTC").departure, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(start);
}
