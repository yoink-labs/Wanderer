import { useState } from "react";
import {
  ArrowRight,
  CalendarDays,
  ChevronRight,
  MapPin,
  Plus,
} from "lucide-react";
import { Link } from "react-router-dom";
import { bookingZones } from "../../../worker/shared/bookingZones";
import { CoverArt } from "../components/CoverArt";
import { AvatarStack } from "../components/Avatar";
import { OnlyYouBadge, ReservationTypeIcon } from "../components/TripBits";
import { countdownLabel, fmtDateRange, formatInZone } from "../lib/dates";
import { plural, summaryName } from "../lib/format";
import { useToast } from "../components/Toast";
import { UpdatesList } from "./UpdatesList";
import {
  bookingHasEnded,
  flightsForReservation,
  type TripStore,
} from "./useTripStore";
import type { Place, Reservation } from "../types";

function BookingPreview({
  store,
  booking,
}: {
  store: TripStore;
  booking: Reservation;
}) {
  const { departure } = bookingZones(booking, store.bundle!.trip.timezone);
  const lookup = flightsForReservation(store.flights, booking.id);
  const date = formatInZone(booking.start_at, departure, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const time = formatInZone(booking.start_at, departure, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const detail = [
    booking.provider,
    booking.metadata?.flight_number,
    lookup?.stale ? null : lookup?.flight?.status_label,
  ]
    .filter((value) => typeof value === "string" && value)
    .join(" · ");
  return (
    <Link
      className="booking-preview"
      to={`/trips/${store.tripId}/bookings#booking-${booking.id}`}
    >
      <span className="booking-preview__icon">
        <ReservationTypeIcon type={booking.type} size={19} />
      </span>
      <span className="booking-preview__copy">
        <strong>{booking.title}</strong>
        {detail && <span>{detail}</span>}
        {booking._private && <OnlyYouBadge />}
        {booking._overridden && <OnlyYouBadge label="Your version" />}
        {typeof booking.metadata?.important_note === "string" &&
          booking.metadata.important_note && (
            <span className="ticket-highlight">
              {booking.metadata.important_note}
            </span>
          )}
      </span>
      <span className="booking-preview__date">
        <strong>{date || "Unscheduled"}</strong> {time}
      </span>
      <ChevronRight size={16} />
    </Link>
  );
}

export function OverviewPane({
  store,
  onAdd,
  onSelect,
  onAddBooking,
}: {
  store: TripStore;
  onAdd: (listId?: string) => void;
  onSelect: (id: string) => void;
  onAddBooking: () => void;
}) {
  const { trip, members, days } = store.bundle!;
  const [listName, setListName] = useState("");
  const [addingList, setAddingList] = useState(false);
  const { toast } = useToast();
  const ideas = store.places.filter((p) => !p.day_id);
  const lists = store.bundle!.lists;
  const coverPlace = store.places.find(
    (p) =>
      p.photo_url &&
      p.photo_credit &&
      trip.cover_url?.includes(p.photo_url.split("/").at(-2)!),
  );
  const names = [
    ...members.map((m) => summaryName(m.display_name, m.email)),
    ...(trip.travelers ?? []),
  ];
  const base = `/trips/${trip.id}`;
  const now = Date.now();
  const upcoming = store.reservations.filter(
    (r) => r.start_at && !bookingHasEnded(r, now),
  );
  const bookings = upcoming.length ? upcoming : store.reservations;
  function placeCard(p: Place) {
    return (
      <button key={p.id} className="idea-card" onClick={() => onSelect(p.id)}>
        {p.photo_url ? (
          <img src={p.photo_url} alt="" loading="lazy" />
        ) : (
          <span className="idea-card__icon">
            <MapPin size={24} />
          </span>
        )}
        <span>
          <strong>{p.name}</strong>
          <small>{p.address || p.category}</small>
          {p.notes && <small>{p.notes}</small>}
          {p.photo_credit && (
            <small className="photo-credit">Photo: {p.photo_credit}</small>
          )}
        </span>
      </button>
    );
  }
  return (
    <section className="overview-pane" aria-label="Trip overview">
      <header className="overview-cover">
        <CoverArt
          seed={trip.id}
          destination={trip.destination}
          imageUrl={trip.cover_url}
          showMark={false}
        />
        <div className="overview-identity">
          {trip.destination && (
            <p>
              <MapPin size={15} />
              {trip.destination}
            </p>
          )}
          <h1>{trip.title}</h1>
          <p>
            <CalendarDays size={15} />{" "}
            {fmtDateRange(trip.start_date, trip.end_date)}
            {days.length > 0 && <span>· {plural(days.length, "day")}</span>}
          </p>
        </div>
        {trip.start_date && (
          <span className="overview-countdown">
            {countdownLabel(trip.start_date, trip.end_date)}
          </span>
        )}
        {coverPlace?.photo_source_url && (
          <a
            className="overview-cover__credit"
            href={coverPlace.photo_source_url}
            target="_blank"
            rel="noreferrer"
          >
            {coverPlace.photo_credit}
          </a>
        )}
      </header>
      <div className="overview-grid">
        <div className="overview-main">
          <UpdatesList store={store} />
          <section className="overview-section" id="overview-reservations">
            <div className="section-heading">
              <h2>{upcoming.length ? "Upcoming bookings" : "Bookings"}</h2>
              {store.canWrite && (
                <button className="text-link" onClick={onAddBooking}>
                  <Plus size={15} /> Add booking
                </button>
              )}
            </div>
            {bookings.length ? (
              <div className="overview-card">
                {bookings.slice(0, 4).map((booking) => (
                  <BookingPreview
                    key={booking.id}
                    booking={booking}
                    store={store}
                  />
                ))}
                <Link className="overview-all" to={`${base}/bookings`}>
                  View all bookings ({store.reservations.length}){" "}
                  <ArrowRight size={15} />
                </Link>
              </div>
            ) : (
              <p className="quiet-note">
                No flights, stays or reservations yet.
              </p>
            )}
          </section>
          <section className="overview-section" id="overview-places">
            <div className="section-heading">
              <h2>Places to visit</h2>
              {store.canWrite && (
                <button className="text-link" onClick={() => onAdd()}>
                  <Plus size={15} /> Add place
                </button>
              )}
            </div>
            {!ideas.length && !lists.length && (
              <p className="quiet-note">
                Places saved without a day appear here.
              </p>
            )}
            {lists.map((list) => (
              <div className="overview-list" key={list.id}>
                <div className="section-heading">
                  <h3>{list.title}</h3>
                  <button
                    className="text-link"
                    disabled={!store.canWrite}
                    onClick={() => onAdd(list.id)}
                  >
                    <Plus size={14} /> Add place
                  </button>
                </div>
                {ideas.filter((p) => p.list_id === list.id).map(placeCard)}
                {!ideas.some((p) => p.list_id === list.id) && (
                  <p className="quiet-note">Nothing saved here yet.</p>
                )}
              </div>
            ))}
            {ideas.filter((p) => !p.list_id).map(placeCard)}
            {store.canWrite && (
              <details className="overview-new-list">
                <summary>Create a list</summary>
                <form
                  className="new-list-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    setAddingList(true);
                    void store
                      .addList(listName)
                      .then(() => {
                        setListName("");
                        toast("List created", "success");
                      })
                      .catch((e) => toast(e.message, "error"))
                      .finally(() => setAddingList(false));
                  }}
                >
                  <input
                    aria-label="New list name"
                    placeholder="A new list, like food or rainy days"
                    value={listName}
                    onChange={(e) => setListName(e.target.value)}
                  />
                  <button
                    className="button button--secondary"
                    disabled={addingList || !listName.trim()}
                  >
                    <Plus size={15} /> List
                  </button>
                </form>
              </details>
            )}
          </section>
        </div>
        <aside className="overview-aside">
          <section className="overview-section" id="overview-notes">
            <div className="section-heading">
              <h2>Trip notes</h2>
              <Link className="text-link" to={`${base}/notes`}>
                {store.canWrite
                  ? trip.notes
                    ? "Edit notes"
                    : "Add notes"
                  : "View notes"}{" "}
                <ArrowRight size={14} />
              </Link>
            </div>
            <Link to={`${base}/notes`} className="overview-card overview-notes">
              <p>{trip.notes || "No trip notes yet."}</p>
            </Link>
          </section>
          <Link className="overview-travelers" to={`${base}/share`}>
            <AvatarStack names={names} />
            {plural(names.length, "traveler")} <ChevronRight size={16} />
          </Link>
        </aside>
      </div>
    </section>
  );
}
