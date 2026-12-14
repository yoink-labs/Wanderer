import { bookingZones } from "../../../worker/shared/bookingZones";
import type { Reservation } from "../types";
import { dateKeyInZone } from "./dates";

export function reservationDateKey(reservation: Reservation, timeZone: string): string | null {
  return dateKeyInZone(reservation.start_at, bookingZones(reservation, timeZone).departure);
}

export function bookingHasEnded(reservation: Reservation, now: number): boolean {
  const end = reservation.end_at || reservation.start_at;
  return Boolean(end && Date.parse(end) < now);
}
