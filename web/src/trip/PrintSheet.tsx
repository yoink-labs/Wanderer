import { bookingZones } from "../../../worker/shared/bookingZones";
import { tripCosts } from "../../../worker/shared/tripCosts";
import { fmtDateLong, fmtDateRange } from "../lib/dates";
import { money, plural } from "../lib/format";
import { reservationDateKey } from "../lib/bookingDates";
import type { TripStore } from "./useTripStore";

export function PrintSheet({ store }: { store: TripStore }) {
  const bundle = store.bundle;
  if (!bundle) return null;
  const timezone = bundle.trip.timezone;
  const costs = tripCosts(bundle.expenses, bundle.reservations, store.currentUserId, bundle.trip.currency);
  return (
    <section className="print-sheet" aria-hidden="true">
      <header className="print-sheet__header">
        <p>Wanderer · Trip itinerary</p>
        <h1>{bundle.trip.title}</h1>
        <p>
          {bundle.trip.destination} ·{" "}
          {fmtDateRange(bundle.trip.start_date, bundle.trip.end_date)} ·{" "}
          {bundle.trip.timezone}
        </p>
      </header>
      {bundle.days.map((day) => {
        const places = store.places.filter((place) => place.day_id === day.id);
        const bookings = store.reservations.filter(
          (reservation) =>
            reservation.start_at &&
            reservationDateKey(reservation, timezone) === day.date,
        );
        return (
          <section className="print-day" key={day.id}>
            <h2>
              Day {day.day_index + 1} · {fmtDateLong(day.date)}
            </h2>
            {day.notes && <p className="print-note">{day.notes}</p>}
            {places.map((place, index) => (
              <div className="print-row" key={place.id}>
                <span>{index + 1}</span>
                <div>
                  <strong>{place.name}</strong>
                  {place.address && <small>{place.address}</small>}
                  {place.notes && <small>{place.notes}</small>}
                </div>
                <span>
                  {place.start_time
                    ? new Intl.DateTimeFormat(undefined, {
                        timeZone: timezone,
                        hour: "numeric",
                        minute: "2-digit",
                      }).format(new Date(place.start_time))
                    : ""}
                </span>
              </div>
            ))}
            {bookings.map((booking) => (
              <div className="print-row print-row--booking" key={booking.id}>
                <span>★</span>
                <div>
                  <strong>{booking.title}</strong>
                  {typeof booking.metadata?.important_note === "string" && <small>{booking.metadata.important_note}</small>}
                  <small>
                    {booking.provider}{" "}
                    {booking.confirmation_code
                      ? `· ${booking.confirmation_code}`
                      : ""}
                  </small>
                </div>
                <span>
                  {booking.start_at
                    ? new Intl.DateTimeFormat(undefined, {
                        timeZone: bookingZones(booking, timezone).departure,
                        timeZoneName: "short",
                        hour: "numeric",
                        minute: "2-digit",
                      }).format(new Date(booking.start_at))
                    : ""}
                </span>
              </div>
            ))}
            {places.length === 0 && bookings.length === 0 && (
              <p className="print-empty">No stops planned.</p>
            )}
          </section>
        );
      })}
      <footer className="print-sheet__footer">
        <span>
          {plural(store.places.length, "place")} ·{" "}
          {plural(store.reservations.length, "booking")} ·{" "}
          {money(costs.trip_total, bundle.trip.currency)} planned and paid{costs.unconverted && ` (excludes ${costs.unconverted.join(", ")})`}
        </span>
        <span>Printed from Wanderer</span>
      </footer>
    </section>
  );
}
