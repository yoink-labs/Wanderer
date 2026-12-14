/** Great-circle distance: not a road route or a live traffic estimate. */
export function distanceKm(a: Coordinates, b: Coordinates): number | null {
  if (!hasCoordinates(a) || !hasCoordinates(b)) return null;
  const rad = (n: number) => (n * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) *
      Math.cos(rad(b.lat)) *
      Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

type Coordinates = { lat: number | null; lng: number | null };

export function hasCoordinates(
  place: Coordinates,
): place is { lat: number; lng: number } {
  return (
    typeof place.lat === "number" &&
    typeof place.lng === "number" &&
    Math.abs(place.lat) <= 90 &&
    Math.abs(place.lng) <= 180
  );
}

// Bookings and day notes can be the only items on a day. In that case,
// keep the selected day in the itinerary but show the entire trip on the map.
export function mapScope<T extends Coordinates & { day_id: string | null }>(
  places: T[],
  focusDayId: string | null,
) {
  const pins = places.filter(
    (place): place is T & { lat: number; lng: number } => hasCoordinates(place),
  );
  const pinnedDays = new Set(
    pins.map((place) => place.day_id ?? "unscheduled"),
  );
  const dayFilter =
    focusDayId && pinnedDays.has(focusDayId) ? focusDayId : null;
  const filtered =
    dayFilter === null
      ? pins
      : pins.filter((place) => (place.day_id ?? "unscheduled") === dayFilter);
  return { pins, pinnedDays, dayFilter, filtered };
}
