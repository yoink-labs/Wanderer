import { reservationIds } from "../../../worker/shared/tripCosts";
import { AlertTriangle, CalendarDays, CreditCard, EyeOff, Paperclip, Pencil, Plane, Plus, RotateCcw, Ticket, UserRound } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { ConfirmDialog } from "../components/Dialog";
import { Menu, type MenuEntry } from "../components/Menu";
import { useToast } from "../components/Toast";
import { OnlyYouBadge, ReservationTypeIcon } from "../components/TripBits";
import { bookingHasEnded } from "../lib/bookingDates";
import { dateKeyInZone, daysBetween, fmtDate, formatDuration, formatInZone } from "../lib/dates";
import { money, plural } from "../lib/format";
import type { Reservation } from "../types";
import { bookingZones } from "../../../worker/shared/bookingZones";
import { ExpenseDialog } from "./ExpenseDialog";
import { LinkedFilesDialog } from "./Attachments";
import { flightsForReservation, type TripStore } from "./useTripStore";

export function BookingsView({
  store,
  onAdd,
  onEdit,
}: {
  store: TripStore;
  onAdd: () => void;
  onEdit: (reservation: Reservation, personal: boolean) => void;
}) {
  const { toast } = useToast();
  const timezone = store.bundle?.trip.timezone ?? "UTC";
  const [pendingDelete, setPendingDelete] = useState<Reservation | null>(null);
  const [busy, setBusy] = useState(false);
  const { hash } = useLocation();
  useEffect(() => {
    if (!hash.startsWith("#booking-")) return;
    const ticket = document.getElementById(hash.slice(1));
    ticket?.focus({ preventScroll: true });
    ticket?.scrollIntoView({ block: "start" });
  }, [hash]);

  const [refreshTried, setRefreshTried] = useState(false);
  const [filesFor, setFilesFor] = useState<Reservation | null>(null);

  useEffect(() => {
    if (refreshTried || store.flights || store.isGuest) return;
    setRefreshTried(true);
    void store.refreshFlights();
  }, [refreshTried, store]);

  const sorted = [...store.reservations].sort((a, b) => {
    if (!a.start_at && !b.start_at) return a.title.localeCompare(b.title);
    if (!a.start_at) return 1;
    if (!b.start_at) return -1;
    return a.start_at.localeCompare(b.start_at);
  });
  const now = Date.now();
  const upcoming = sorted.filter(r => !bookingHasEnded(r, now));
  const past = sorted.filter(r => bookingHasEnded(r, now));
  const budget = store.flights?.budget;
  const exhausted =
    Object.values(store.flights?.flights ?? {}).some((lookup) => lookup.budget_exhausted) ||
    (budget ? budget.units_used >= budget.units_cap || budget.requests_used >= budget.requests_cap : false);

  async function deleteReservation() {
    if (!pendingDelete) return;
    setBusy(true);
    try {
      await store.deleteReservation(pendingDelete, pendingDelete._private ? "personal" : "shared");
      toast("Booking removed", "success");
      setPendingDelete(null);
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't remove this booking.", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tool-page bookings-page">
      <header className="tool-heading">
        <div>
          <p className="context-line">Tickets & confirmations</p>
          <h1>Bookings</h1>
        </div>
        <button type="button" className="button button--primary" onClick={onAdd} disabled={!store.canWrite}>
          <Plus size={17} /> Add booking
        </button>
      </header>

      {exhausted && (
        <div className="notice notice--warning" role="status">
          <AlertTriangle size={18} />
          <div>
            <strong>Live flight lookups are paused this month</strong>
            <p>The free AeroDataBox budget is spent. Your booking details and times are still saved; live gate and delay updates will return next month.</p>
          </div>
        </div>
      )}
      {store.flightsError && !exhausted && (
        <div className="notice">
          <Plane size={18} />
          <div>
            <strong>Live flight status isn't available right now</strong>
            <p>{store.flightsError} Your saved flight details are unaffected.</p>
          </div>
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="tool-empty">
          <span><Ticket size={24} /></span>
          <h2>No tickets yet</h2>
          <p>Add the flight that gets you there, the room you're staying in, or the table you booked.</p>
          <button type="button" className="button button--primary" onClick={onAdd} disabled={!store.canWrite}>
            <Plus size={16} /> Add your first booking
          </button>
        </div>
      ) : (
        <>
          {upcoming.length > 0 && (
            <section className="booking-section" aria-labelledby="bookings-ahead">
              <div className="section-heading section-heading--compact">
                <h2 id="bookings-ahead">Upcoming</h2>
                <span className="count-note">{plural(upcoming.length, "booking")}</span>
              </div>
              <div className="ticket-list">
                {upcoming.map((reservation) => (
                  <BookingTicket
                    key={reservation.id}
                    reservation={reservation}
                    store={store}
                    timezone={timezone}
                    onEdit={onEdit}
                    onDelete={() => setPendingDelete(reservation)}
                    onFiles={() => setFilesFor(reservation)}
                    onRun={async (action, success) => {
                      try {
                        await action();
                        if (success) toast(success, "success");
                      } catch (caught) {
                        toast(caught instanceof Error ? caught.message : "Something went wrong.", "error");
                      }
                    }}
                  />
                ))}
              </div>
            </section>
          )}
          {past.length > 0 && (
            <section className="booking-section" aria-labelledby="bookings-past">
              <div className="section-heading section-heading--compact">
                <h2 id="bookings-past">Past</h2>
                <span className="count-note">{past.length}</span>
              </div>
              <div className="ticket-list">
                {past.map((reservation) => (
                  <BookingTicket
                    key={reservation.id}
                    reservation={reservation}
                    store={store}
                    timezone={timezone}
                    onEdit={onEdit}
                    onDelete={() => setPendingDelete(reservation)}
                    onFiles={() => setFilesFor(reservation)}
                    onRun={async (action, success) => {
                      try {
                        await action();
                        if (success) toast(success, "success");
                      } catch (caught) {
                        toast(caught instanceof Error ? caught.message : "Something went wrong.", "error");
                      }
                    }}
                  />
                ))}
              </div>
            </section>
          )}
        </>
      )}

      {filesFor && (
        <LinkedFilesDialog
          open
          onClose={() => setFilesFor(null)}
          store={store}
          title={`Files for ${filesFor.title}`}
          description="Confirmations, tickets and boarding passes for this booking."
          files={store.files.filter((file) => file.reservation_id === filesFor.id)}
          links={{ reservation_id: filesFor.id, kind: filesFor.type === "flight" || filesFor.type === "train" ? "ticket" : "confirmation" }}
          addLabel="Attach file"
          emptyLabel="No files on this booking yet."
        />
      )}

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={deleteReservation}
        title={pendingDelete?._private ? "Delete this private booking?" : "Remove this booking?"}
        message={pendingDelete ? `${pendingDelete.title} will be removed ${pendingDelete._private ? "from your private layer" : "for everyone on the trip"}.` : ""}
        confirmLabel="Remove booking"
        destructive
        busy={busy}
      />
    </div>
  );
}

function routeCodes(title: string): [string, string] | null {
  const match = /^\s*([A-Za-z]{3})\s*(?:→|->|–|-|to)\s*([A-Za-z]{3})\s*$/.exec(title);
  return match ? [match[1].toUpperCase(), match[2].toUpperCase()] : null;
}

function BookingTicket({
  reservation,
  store,
  timezone,
  onEdit,
  onDelete,
  onFiles,
  onRun,
}: {
  reservation: Reservation;
  store: TripStore;
  timezone: string;
  onEdit: (reservation: Reservation, personal: boolean) => void;
  onDelete: () => void;
  onFiles: () => void;
  onRun: (action: () => Promise<void>, success?: string) => Promise<void>;
}) {
  const lookup = flightsForReservation(store.flights, reservation.id);
  const flight = lookup?.flight;
  const codes = routeCodes(reservation.title);
  // Manual bookings often carry "LHR" in the route fields without an
  // "LHR → LIS" title. Use those as the big mark instead of "From"/"To".
  const locationCode = (value?: string | null) => value?.match(/\b([A-Z]{3})\b/)?.[1] ?? null;
  const originMark = codes?.[0] ?? locationCode(reservation.start_location);
  const destinationMark = codes?.[1] ?? locationCode(reservation.end_location);
  const originPlace = reservation.start_location && reservation.start_location !== originMark ? reservation.start_location : null;
  const destinationPlace = reservation.end_location && reservation.end_location !== destinationMark ? reservation.end_location : null;
  const isStay = reservation.type === "lodging" || reservation.type === "car";
  const { departure: departureZone, arrival: arrivalZone } = bookingZones(reservation, timezone);
  const clock = { hour: "numeric", minute: "2-digit", timeZoneName: "short" } as const;
  const startTime = formatInZone(reservation.start_at, departureZone, clock);
  const important = reservation.metadata?.important_note;
  const [recording, setRecording] = useState(false);
  const payments = store.bundle?.expenses.filter(e => reservationIds(e).includes(reservation.id)) ?? [];
  const bookingCurrency = reservation.currency || store.bundle?.trip.currency;
  const actual = payments.length && payments.every(e => e.currency === bookingCurrency)
    ? money(payments.reduce((sum, e) => sum + e.amount, 0), bookingCurrency)
    : null;
  const date = dateKeyInZone(reservation.start_at, departureZone);
  const endDate = dateKeyInZone(reservation.end_at, arrivalZone);
  const nights = reservation.type === "lodging" && date && endDate ? daysBetween(date, endDate) : 0;
  const span = nights > 0 ? plural(nights, "night") : formatDuration(reservation.start_at, reservation.end_at);
  const isPast = bookingHasEnded(reservation, Date.now());
  const privateItem = Boolean(reservation._private);
  const overridden = Boolean(reservation._overridden);
  const trouble = flight && ["Delayed", "Canceled", "CanceledUncertain", "Diverted", "GateClosed"].includes(flight.status);
  const done = flight && ["Arrived", "Canceled", "Diverted"].includes(flight.status);
  // Files link to shared bookings only; private bookings live in another table.
  const filesEnabled = store.filesAvailable && !privateItem;
  const fileCount = filesEnabled ? store.files.filter((file) => file.reservation_id === reservation.id).length : 0;

  const entries: MenuEntry[] = [
    { label: "Edit booking", icon: <Pencil size={15} />, onSelect: () => onEdit(reservation, false), disabled: !store.canWrite },
    ...(!privateItem && !overridden ? [{
      label: payments.length ? "Add another payment" : "Record payment",
      icon: <CreditCard size={15} />,
      onSelect: () => setRecording(true),
      disabled: !store.canWrite,
    } as MenuEntry] : []),
    ...(filesEnabled ? [{ label: "Files", icon: <Paperclip size={15} />, detail: fileCount ? `${fileCount} attached` : "Attach a confirmation or ticket", onSelect: onFiles } as MenuEntry] : []),
    ...(!store.isGuest && !privateItem ? [
      {
        label: "Save my version",
        icon: <UserRound size={15} />,
        detail: "Only you see the changes",
        onSelect: () => onEdit(reservation, true),
        disabled: !store.canWrite,
      } as MenuEntry,
      {
        label: "Hide for me",
        icon: <EyeOff size={15} />,
        onSelect: () => void onRun(() => store.hidePersonal("reservation", reservation.id, true), "Booking hidden from your plan"),
        disabled: !store.canWrite,
      } as MenuEntry,
      ...(overridden ? [{
        label: "Restore shared version",
        icon: <RotateCcw size={15} />,
        onSelect: () => void onRun(() => store.restorePersonal("reservation", reservation.id), "Shared version restored"),
        disabled: !store.canWrite,
      } as MenuEntry] : []),
    ] : []),
    { separator: true },
    { label: privateItem ? "Delete private booking" : "Remove booking", onSelect: onDelete, danger: true, disabled: !store.canWrite },
  ];

  return (
    <article id={`booking-${reservation.id}`} tabIndex={-1} className={`ticket ${isPast ? "ticket--past" : ""} ${privateItem ? "ticket--private" : ""}`}>
      <div className="ticket__main">
        <header className="ticket__header">
          <span className={`ticket__kind ticket__kind--${reservation.type}`}>
            <ReservationTypeIcon type={reservation.type} size={17} />
          </span>
          <span className="ticket__type">{reservation.type === "lodging" ? "Stay" : reservation.type[0].toUpperCase() + reservation.type.slice(1)}</span>
          {privateItem && <OnlyYouBadge />}
          {overridden && <OnlyYouBadge label="Your version" />}
          {span && <span className="ticket__span">{span}</span>}
          <Menu entries={entries} label={`Actions for ${reservation.title}`} />
        </header>

        <div className="ticket__route">
          <div className="ticket__point">
            <span className="ticket__mark">{originMark ?? (isStay ? fmtDate(date, { month: "short", day: "numeric" }) : "From")}</span>
            <span className="ticket__place">{originPlace ?? ""}</span>
            {date && <span className="ticket__time">{!originMark && isStay ? startTime : `${fmtDate(date, { weekday: "short", month: "short", day: "numeric" })} · ${startTime}`}</span>}
          </div>
          <span className={`ticket__line ${isStay ? "ticket__line--stay" : ""}`} aria-hidden="true">
            <span />
            {reservation.type === "flight" ? <Plane size={14} /> : <CalendarDays size={14} />}
            <span />
          </span>
          <div className="ticket__point ticket__point--end">
            <span className="ticket__mark">
              {destinationMark ?? (reservation.end_at ? fmtDate(endDate, { month: "short", day: "numeric" }) : "To")}
            </span>
            <span className="ticket__place">{destinationPlace ?? ""}</span>
            {reservation.end_at && <span className="ticket__time">{destinationMark && `${fmtDate(endDate, { weekday: "short", month: "short", day: "numeric" })} · `}{formatInZone(reservation.end_at, arrivalZone, clock)}</span>}
          </div>
        </div>

        <div className="ticket__title-row">
          <h3>{reservation.title}</h3>
          {reservation.provider && <span>{reservation.provider}{reservation.metadata?.flight_number ? ` · ${reservation.metadata.flight_number}` : ""}</span>}
        </div>

        {typeof important === "string" && important && <p className="ticket-highlight">{important}</p>}
        {flight && (
          <div className="flight-live">
            <span className={`flight-status ${trouble ? "is-trouble" : done ? "is-done" : "is-live"}`}>
              <span className="flight-status__dot" />
              {flight.status_label}
            </span>
            {flight.departure.delay_minutes != null && flight.departure.delay_minutes > 0 && <span className="flight-delay">+{flight.departure.delay_minutes} min</span>}
            {flight.departure.gate && <span className="flight-detail">Gate {flight.departure.gate}</span>}
            {flight.departure.terminal && <span className="flight-detail">Terminal {flight.departure.terminal}</span>}
            {flight.aircraft && <span className="flight-detail">{flight.aircraft}</span>}
            <a className="flight-attribution" href="https://aerodatabox.com" target="_blank" rel="noreferrer">Flight data by AeroDataBox</a>
          </div>
        )}
        {lookup?.stale && flight && <p className="ticket__stale">Showing the last known status.</p>}
      </div>

      {(reservation.confirmation_code || (filesEnabled && fileCount > 0) || reservation.notes || payments.length > 0 || Boolean(reservation.cost)) && (
      <div className="ticket__stub">
        {reservation.confirmation_code && <div>
          <span className="ticket__stub-label">Confirmation</span>
          <span className="ticket__code">{reservation.confirmation_code}</span>
        </div>}
        {filesEnabled && fileCount > 0 && (
          <button
            type="button"
            className={`ticket__files ${fileCount ? "has-files" : ""}`}
            onClick={onFiles}
            aria-label={fileCount ? `${plural(fileCount, "file")} on ${reservation.title}` : `Attach files to ${reservation.title}`}
          >
            <Paperclip size={13} aria-hidden="true" />
            {fileCount ? plural(fileCount, "file") : "Attach file"}
          </button>
        )}
        {(reservation.notes || payments.length > 0 || Boolean(reservation.cost)) && (
          <details className="ticket-details">
            <summary>Details</summary>
            {reservation.cost != null && <p>Planned {money(reservation.cost, bookingCurrency)}{actual && ` · Paid ${actual}`}</p>}
            {payments.map(e => <p key={e.id}>{[e.title, e.passenger, e.ticket_number && `Ticket ${e.ticket_number}`, money(e.amount, e.currency), reservationIds(e).length > 1 && "Covers multiple bookings"].filter(Boolean).join(" · ")}</p>)}
            {reservation.notes && <p>{reservation.notes}</p>}
          </details>
        )}
      </div>
      )}
      {recording && <ExpenseDialog store={store} booking={reservation} onClose={() => setRecording(false)} />}
    </article>
  );
}
