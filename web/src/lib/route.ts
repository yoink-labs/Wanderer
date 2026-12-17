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

// Keep days with locations available even when a pin still needs an address.
export function mapScope<T extends Coordinates & { day_id: string | null }>(
  places: T[],
  focusDayId: string | null,
  locationDays: string[] = [],
) {
  const pins = places.filter(
    (place): place is T & { lat: number; lng: number } => hasCoordinates(place),
  );
  const pinnedDays = new Set(
    [...pins.map((place) => place.day_id ?? "unscheduled"), ...locationDays],
  );
  const dayFilter =
    focusDayId && pinnedDays.has(focusDayId) ? focusDayId : null;
  const filtered =
    dayFilter === null
      ? pins
      : pins.filter((place) => (place.day_id ?? "unscheduled") === dayFilter);
  return { pins, pinnedDays, dayFilter, filtered };
}

/** Only resolve explicit coordinates or an unambiguous saved stop. */
export function locationPoint(text: string, places: (Coordinates & { name: string; address: string | null })[]) {
  const literal = text.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/);
  if (literal) {
    const point = { lat: Number(literal[1]), lng: Number(literal[2]) };
    if (hasCoordinates(point)) return point;
  }
  const key = text.trim().toLowerCase();
  if (!key) return;
  let match: { lat: number; lng: number } | undefined;
  for (const place of places) {
    if (!hasCoordinates(place) || ![place.name, place.address].some(v => v?.trim().toLowerCase() === key)) continue;
    if (match && (match.lat !== place.lat || match.lng !== place.lng)) return;
    match = { lat: place.lat, lng: place.lng };
  }
  return match;
}
