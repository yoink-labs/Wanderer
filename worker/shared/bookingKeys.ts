import { flightDay, type Route } from "./bookingZones";

/** Keys that make two bookings the same: confirmation code, flight + date, or title + start. */
export function bookingKeys(item: Route & { confirmation_code?: unknown }): string[] {
  const type = String(item.type ?? "other");
  const metadata = (item.metadata ?? {}) as Record<string, unknown>;
  const keys: string[] = [];
  const code = typeof item.confirmation_code === "string" ? item.confirmation_code.trim().toUpperCase() : "";
  if (code) keys.push(`${type}|code|${code}`);
  const flight = typeof metadata.flight_number === "string" ? metadata.flight_number.toUpperCase().replace(/[\s-]/g, "").slice(0, 10) : "";
  const flightDate = flight ? flightDay(item) : null;
  if (flight && flightDate) keys.push(`${type}|flight|${flight}|${flightDate}`);
  const title = typeof item.title === "string" ? item.title.trim().toLowerCase() : "";
  const start = typeof item.start_at === "string" ? new Date(item.start_at).getTime() : NaN;
  if (title && Number.isFinite(start)) keys.push(`${type}|title|${title}|${start}`);
  return keys;
}
