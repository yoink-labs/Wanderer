import airports from "../../../worker/shared/airportCoordinates.json";
import type { Reservation, TripDay } from "../types";
import { reservationDateKey } from "./bookingDates";

// Public-domain IATA coordinates from https://ourairports.com/data/
const coordinates: Record<string, number[]> = airports;
type Point = [number, number];

function airport(value: string | null, fallback?: string) {
  const text = value?.trim() ?? "";
  const code = /^[a-z]{3}$/i.test(text) ? text.toUpperCase()
    : text.match(/\(([A-Z]{3})\)/)?.[1] ?? text.match(/^([A-Z]{3})\b/)?.[1];
  return code ?? fallback;
}

// Interpolate unit vectors along the shorter great-circle arc. Keep adjacent
// longitudes continuous when a flight crosses the international date line.
function arc(from: number[], to: number[]) {
  const rad = Math.PI / 180;
  const vector = ([lat, lon]: number[]) => [
    Math.cos(lat * rad) * Math.cos(lon * rad), Math.cos(lat * rad) * Math.sin(lon * rad), Math.sin(lat * rad),
  ];
  const a = vector(from), b = vector(to);
  const angle = Math.acos(Math.max(-1, Math.min(1, a.reduce((v, x, i) => v + x * b[i], 0))));
  if (angle < 1e-8) return [];
  const points: Point[] = [];
  let previous = from[1];
  for (let i = 0; i <= 100; i++) {
    const t = angle * i / 100;
    const [x, y, z] = a.map((v, j) => v * Math.sin(angle - t) + b[j] * Math.sin(t));
    const lon = Math.atan2(y, x) / rad;
    previous = lon + 360 * Math.round((previous - lon) / 360);
    points.push([Math.atan2(z, Math.hypot(x, y)) / rad, previous]);
  }
  return points;
}

export function flightPaths(bookings: Reservation[], days: TripDay[], zone: string) {
  return bookings.flatMap(r => {
    if (r.type !== "flight") return [];
    const match = r.title.match(/\b([A-Z]{3})\s*(?:→|->|–|-|to)\s*([A-Z]{3})\b/);
    const from = airport(r.start_location, match?.[1]), to = airport(r.end_location, match?.[2]);
    if (!from || !to || !coordinates[from] || !coordinates[to] || from === to) return [];
    const date = reservationDateKey(r, zone);
    const day = days.find(d => d.date === date)?.id ?? "unscheduled";
    const points = arc(coordinates[from], coordinates[to]);
    return points.length ? [{ id: r.id, day, from, to, points }] : [];
  });
}

export function airportPoint(label: string) {
  const code = airport(label);
  if (!code || !coordinates[code]) return;
  const [lat, lng] = coordinates[code];
  return { lat, lng };
}
