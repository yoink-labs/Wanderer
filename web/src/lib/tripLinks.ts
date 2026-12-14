export function dayUrl(tripId: string, dayId: string | null) {
  return `/trips/${tripId}/plan?day=${encodeURIComponent(dayId ?? "all")}`;
}

export function bookingUrl(tripId: string, bookingId: string) {
  return `/trips/${tripId}/bookings#booking-${bookingId}`;
}
