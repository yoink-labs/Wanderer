import {
  AlertTriangle,
  ArrowLeft,
  CalendarDays,
  CloudOff,
  Download,
  Eye,
  ListChecks,
  Map,
  MapPin,
  MoreHorizontal,
  NotebookPen,
  Paperclip,
  LayoutDashboard,
  Printer,
  RefreshCw,
  Settings2,
  Share2,
  Ticket,
  UserRound,
  Wallet,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  Link,
  useNavigate,
  useNavigationType,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { ConfirmDialog, Dialog } from "../components/Dialog";
import { Menu, type MenuEntry } from "../components/Menu";
import { ErrorState, TripSkeleton } from "../components/States";
import { useToast } from "../components/Toast";
import {
  dateKeyInZone,
  estimatedTimezone,
  isValidTimezone,
  fmtDate,
  fmtDateRange,
  timezoneOptions,
} from "../lib/dates";
import {
  calendarFileForBundle,
  downloadText,
  googleMapsUrl,
} from "../lib/exports";
import { BookingsView } from "../trip/BookingsView";
import { BudgetView } from "../trip/BudgetView";
import { ChecklistView } from "../trip/ChecklistView";
import { FilesView } from "../trip/FilesView";
import { OverviewPane } from "../trip/OverviewPane";
import { PlaceDetail } from "../trip/PlaceDetail";
import { ItineraryPane } from "../trip/ItineraryPane";
import { dayUrl } from "../lib/tripLinks";
import { hasCoordinates } from "../lib/route";
import { MapPane } from "../trip/MapPane";
import { NotesView } from "../trip/NotesView";
import { OnlyYouPanel } from "../trip/OnlyYouPanel";
import { PlaceDialog } from "../trip/PlaceDialog";
import { ReservationDialog } from "../trip/ReservationDialog";
import { ShareView } from "../trip/ShareView";
import { PrintSheet } from "../trip/PrintSheet";
import { reservationDateKey } from "../lib/bookingDates";
import { useTripStore } from "../trip/useTripStore";
import type { Place, Reservation } from "../types";

const WIDE_PLANNER = "(min-width: 1000px)";

const TABS = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "plan", label: "Itinerary", icon: CalendarDays },
  { id: "bookings", label: "Bookings", icon: Ticket },
  { id: "budget", label: "Budget", icon: Wallet },
  { id: "checklist", label: "Checklist", icon: ListChecks },
  { id: "notes", label: "Notes", icon: NotebookPen },
  // Shown only when the trip can hold files (signed in, Worker supports it).
  { id: "files", label: "Files", icon: Paperclip },
];

const CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "CAD",
  "AUD",
  "CHF",
  "SEK",
  "NOK",
  "ISK",
  "MXN",
  "BRL",
  "SGD",
  "THB",
  "INR",
];

export default function TripWorkspace() {
  const { tripId = "", tool: rawTool } = useParams();
  const [params] = useSearchParams();
  const navigationType = useNavigationType();
  const tool =
    rawTool === "share"
      ? rawTool
      : (TABS.find((tab) => tab.id === rawTool)?.id ?? "overview");
  const store = useTripStore(tripId);
  const navigate = useNavigate();
  const { toast } = useToast();
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [wide, setWide] = useState(
    () => window.matchMedia(WIDE_PLANNER).matches,
  );
  const [mapVisible, setMapVisible] = useState<boolean | null>(null);
  const [mobileMap, setMobileMap] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(WIDE_PLANNER);
    const resize = () => {
      setWide(media.matches);
      setMobileMap(false);
    };
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);

  const [placeDialog, setPlaceDialog] = useState<{
    open: boolean;
    place: Place | null;
    personal: boolean;
    dayId: string | null;
    listId?: string | null;
  }>({ open: false, place: null, personal: false, dayId: null });
  const [reservationDialog, setReservationDialog] = useState<{
    open: boolean;
    reservation: Reservation | null;
    personal: boolean;
  }>({ open: false, reservation: null, personal: false });
  const [onlyYouOpen, setOnlyYouOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const trip = store.bundle?.trip;
  const days = store.bundle?.days ?? [];

  useEffect(() => {
    // Keep the active date in view on long trips and after following a deep link.
    document
      .querySelector(".planner-rail [aria-current=step]")
      ?.scrollIntoView({ block: "nearest" });
  }, [params, tool, store.loading, wide]);

  useEffect(() => {
    if (navigationType === "POP") setSelectedPlaceId(null);
  }, [navigationType, params]);

  useEffect(() => {
    document.title = trip ? `${trip.title} · Wanderer` : "Wanderer";
  }, [trip]);

  useEffect(() => {
    if (tool !== "plan") setMobileMap(false);
    setSelectedPlaceId(null);
    setPlaceDialog((current) => ({ ...current, open: false }));
    setReservationDialog((current) => ({ ...current, open: false }));
  }, [tool, tripId]);

  if (store.loading) {
    return (
      <div className="workspace-page">
        <div className="page-shell">
          <TripSkeleton />
        </div>
      </div>
    );
  }

  if (store.error || !trip) {
    return (
      <div className="page-shell page-shell--narrow workspace-error">
        <ErrorState
          title="Couldn't open this trip"
          message={store.error ?? "That trip wasn't found."}
          onRetry={() => void store.reload()}
        />
        <Link to="/" className="text-link">
          <ArrowLeft size={14} /> Back to your trips
        </Link>
      </div>
    );
  }

  const exportEntries: MenuEntry[] = [
    {
      label: "Print itinerary",
      icon: <Printer size={15} />,
      onSelect: () => window.print(),
    },
    {
      label: "Download calendar",
      icon: <Download size={15} />,
      detail: "Timed stops and bookings (.ics)",
      onSelect: () => {
        downloadText(
          `${trip.title}.ics`,
          calendarFileForBundle({
            ...store.bundle!,
            places: store.places,
            reservations: store.reservations,
          }),
        );
        toast("Calendar file downloaded", "success");
      },
    },
    ...(store.role !== "viewer"
      ? [
          {
            label: "Trip settings",
            icon: <Settings2 size={15} />,
            onSelect: () => setSettingsOpen(true),
          } as MenuEntry,
        ]
      : []),
    ...(!store.isGuest
      ? [
          {
            label: "Only you",
            icon: <UserRound size={15} />,
            onSelect: () => setOnlyYouOpen(true),
          } as MenuEntry,
        ]
      : []),
    ...(store.role === "owner"
      ? [
          { separator: true } as MenuEntry,
          {
            label: "Delete trip",
            icon: <AlertTriangle size={15} />,
            danger: true,
            onSelect: () => setDeleteOpen(true),
          } as MenuEntry,
        ]
      : []),
  ];

  const base = `/trips/${trip.id}`;
  const sectionUrl = (id: string) =>
    id === "overview" ? base : `${base}/${id}`;
  const tabs = TABS.filter(
    (tab) => tab.id !== "files" || store.filesAvailable || tool === "files",
  );
  const planner = tool === "overview" || tool === "plan";
  const canMap = planner && store.places.some(hasCoordinates);
  const showMap =
    canMap && (wide ? (mapVisible ?? tool === "plan") : mobileMap);
  const today = dateKeyInZone(new Date().toISOString(), trip.timezone);
  const day = params.get("day");
  const selectedDayId =
    day === "all"
      ? null
      : day === "unscheduled" || days.some((d) => d.id === day)
        ? day
        : ((days.find((d) => d.date === today) ?? days[0])?.id ?? null);
  const dayRoute =
    showMap && tool === "plan" && selectedDayId
      ? googleMapsUrl(
          store.places.filter((p) => p.day_id === selectedDayId),
        )
      : null;
  const selectedPlace = store.places.find((p) => p.id === selectedPlaceId);
  const hasIdeas =
    store.places.some((p) => !p.day_id) ||
    store.reservations.some((r) => !r.start_at);
  const bookingDates = new Set(
    store.reservations.map((r) => reservationDateKey(r, trip.timezone)),
  );

  function selectDay(dayId: string | null) {
    setSelectedPlaceId(null);
    navigate(dayUrl(tripId, dayId));
  }

  function selectPlace(placeId: string) {
    const place = store.places.find((item) => item.id === placeId);
    if (tool === "plan" && place && place.day_id !== selectedDayId) {
      navigate(dayUrl(tripId, place.day_id ?? "unscheduled"));
    }
    setSelectedPlaceId(placeId);
  }

  function openAddPlace(dayId: string | null, listId?: string) {
    if (!store.canWrite) return;
    setPlaceDialog({ open: true, place: null, personal: false, dayId, listId });
  }

  function openEditPlace(place: Place, personal: boolean) {
    if (!store.canWrite) return;
    const source = !personal && place._overridden
      ? store.bundle?.places.find(item => item.id === place.id)
      : place;
    if (!source) return toast("Shared stop no longer available.", "error");
    setPlaceDialog({ open: true, place: source, personal, dayId: source.day_id });
  }

  function openAddReservation() {
    if (!store.canWrite) return;
    setReservationDialog({ open: true, reservation: null, personal: false });
  }

  function openEditReservation(reservation: Reservation, personal: boolean) {
    if (!store.canWrite) return;
    // Never populate the shared editor with a personal override.
    const source = !personal && reservation._overridden
      ? store.bundle?.reservations.find(item => item.id === reservation.id)
      : reservation;
    if (!source) return toast("Shared booking no longer available.", "error");
    setReservationDialog({ open: true, reservation: source, personal });
  }

  async function deleteTrip() {
    setDeleting(true);
    try {
      await store.deleteTrip();
      toast("Trip deleted", "success");
      navigate("/");
    } catch (caught) {
      toast(
        caught instanceof Error ? caught.message : "Couldn't delete this trip.",
        "error",
      );
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className={`workspace-page ${store.offline ? "is-offline" : ""}`}>
      {(store.offline || store.role === "viewer" || store.isGuest) && (
        <div className="workspace-banners page-shell">
          {store.offline && (
            <div className="notice notice--warning" role="status">
              <CloudOff size={18} />
              <div>
                <strong>Offline — showing your saved copy</strong>
                <p>
                  Saved{" "}
                  {store.savedOfflineAt
                    ? new Intl.DateTimeFormat(undefined, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      }).format(new Date(store.savedOfflineAt))
                    : "earlier"}
                  . Editing is paused until you reconnect.
                </p>
              </div>
              <button
                type="button"
                className="button button--secondary button--small"
                onClick={() => void store.reload()}
              >
                <RefreshCw size={14} /> Retry
              </button>
            </div>
          )}
          {store.role === "viewer" && (
            <div className="notice">
              <Eye size={18} />
              <div>
                <strong>View only</strong>
                <p>
                  You can read this trip and use the map, but editing is turned
                  off for your account.
                </p>
              </div>
            </div>
          )}
          {store.isGuest && (
            <div className="notice notice--guest">
              <UserRound size={18} />
              <div>
                <strong>Guest plan on this device</strong>
                <p>Sign in to sync and invite friends.</p>
              </div>
            </div>
          )}
        </div>
      )}

      <div
        className={`planner-workspace ${showMap ? "has-map" : ""} ${planner ? "" : "planner-workspace--records"}`}
      >
        <nav className="planner-rail" aria-label="Trip sections">
          <Link className="planner-back" to="/" aria-label="Back to trips">
            <ArrowLeft size={18} />
          </Link>
          {tool !== "overview" && (
            <Link className="planner-title" to={base}>
              <strong>{trip.title}</strong>
              <span>{fmtDateRange(trip.start_date, trip.end_date)}</span>
            </Link>
          )}
          <label className="planner-mobile-section">
            {tool !== "overview" && <span>{trip.title}</span>}
            <select
              className="planner-picker"
              aria-label="Trip section"
              value={tool}
              onChange={(e) => {
                setMobileMap(false);
                navigate(sectionUrl(e.target.value));
              }}
            >
              {tabs.map((tab) => (
                <option key={tab.id} value={tab.id}>
                  {tab.label}
                </option>
              ))}
              {tool === "share" && <option value="share">Share</option>}
            </select>
          </label>
          <div className="planner-links">
            {tabs.map(({ id, label, icon: Icon }) => (
              <Link
                key={id}
                aria-current={tool === id ? "page" : undefined}
                to={sectionUrl(id)}
              >
                <Icon size={17} /> {label}
              </Link>
            ))}
          </div>
          {canMap && (
            <button
              type="button"
              className="planner-map-toggle"
              aria-expanded={showMap}
              onClick={() => {
                setSelectedPlaceId(null);
                if (wide) setMapVisible(!showMap);
                else setMobileMap(!showMap);
              }}
            >
              <Map size={17} />{" "}
              {wide
                ? showMap
                  ? "Hide map"
                  : "Show map"
                : showMap
                  ? "List"
                  : "Map"}
            </button>
          )}
          {(days.length > 0 || hasIdeas) && (
            <div className="planner-rail__days">
              <h2>Jump to day</h2>
              {days.map((day) => {
                const active = tool === "plan" && selectedDayId === day.id;
                const count = store.places.filter(
                  (p) => p.day_id === day.id && p.category !== "note",
                ).length;
                return (
                  <Link
                    key={day.id}
                    aria-current={active ? "step" : undefined}
                    to={dayUrl(tripId, day.id)}
                    onClick={() => setSelectedPlaceId(null)}
                  >
                    <span>{day.day_index + 1}</span>
                    {day.date
                      ? fmtDate(day.date, { weekday: "short" })
                      : day.title || `Day ${day.day_index + 1}`}
                    {day.date && bookingDates.has(day.date) && (
                      <Ticket size={14} aria-label="Booking" />
                    )}
                    {count > 0 && (
                      <small>
                        {count} <MapPin size={12} aria-label="stops" />
                      </small>
                    )}
                  </Link>
                );
              })}
              {hasIdeas && (
                <Link
                  to={dayUrl(tripId, "unscheduled")}
                  aria-current={
                    tool === "plan" && selectedDayId === "unscheduled"
                      ? "step"
                      : undefined
                  }
                  onClick={() => setSelectedPlaceId(null)}
                >
                  <MapPin size={16} /> Unscheduled
                </Link>
              )}
            </div>
          )}
          <div className="planner-actions">
            <Link
              to={sectionUrl("share")}
              aria-label="Share trip"
              className="button button--primary"
            >
              <Share2 size={16} />
              <span>Share</span>
            </Link>
            <Menu
              entries={exportEntries}
              label="Trip actions and exports"
              trigger={<MoreHorizontal size={18} />}
              triggerClassName="button button--secondary"
            />
          </div>
        </nav>
        <div className="planner-scroll" key={tool}>
          {tool === "overview" && (
            <OverviewPane
              store={store}
              onAdd={(listId) => openAddPlace(null, listId)}
              onSelect={selectPlace}
              onAddBooking={openAddReservation}
            />
          )}
          {tool === "plan" && (
            <ItineraryPane
              store={store}
              wide={wide}
              selectedDayId={selectedDayId}
              onSelectDay={selectDay}
              selectedPlaceId={selectedPlaceId}
              onSelectPlace={selectPlace}
              onAddPlace={openAddPlace}
              onEditPlace={openEditPlace}
              onEditReservation={openEditReservation}
              onOpenOnlyYou={() => setOnlyYouOpen(true)}
            />
          )}
          {tool === "bookings" && (
            <BookingsView
              store={store}
              onAdd={openAddReservation}
              onEdit={openEditReservation}
            />
          )}
          {tool === "budget" && <BudgetView store={store} />}
          {tool === "checklist" && <ChecklistView store={store} />}
          {tool === "notes" && <NotesView store={store} />}
          {tool === "files" && <FilesView store={store} />}
          {tool === "share" && <ShareView store={store} />}
        </div>
        {showMap && (
          <div className="planner-map">
            <MapPane
              places={store.places}
              days={days}
              focusDayId={tool === "plan" ? selectedDayId : null}
              onFocusDay={selectDay}
              selectedPlaceId={selectedPlaceId}
              onSelectPlace={selectPlace}
            />
            {dayRoute && (
              <a
                className="planner-directions"
                href={dayRoute}
                target="_blank"
                rel="noreferrer"
              >
                <MapPin size={14} />
                Directions for this day
              </a>
            )}
          </div>
        )}
        {planner && selectedPlace && (
          <PlaceDetail
            place={selectedPlace}
            store={store}
            onClose={() => setSelectedPlaceId(null)}
            onEdit={openEditPlace}
          />
        )}
      </div>

      <PlaceDialog
        open={placeDialog.open}
        onClose={() =>
          setPlaceDialog((current) => ({ ...current, open: false }))
        }
        store={store}
        place={placeDialog.place}
        defaultDayId={placeDialog.dayId}
        defaultListId={placeDialog.listId}
        saveAsPersonal={placeDialog.personal}
      />
      <ReservationDialog
        open={reservationDialog.open}
        onClose={() =>
          setReservationDialog((current) => ({ ...current, open: false }))
        }
        store={store}
        reservation={reservationDialog.reservation}
        saveAsPersonal={reservationDialog.personal}
      />
      <OnlyYouPanel
        open={onlyYouOpen}
        onClose={() => setOnlyYouOpen(false)}
        store={store}
      />
      <TripSettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        store={store}
      />
      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={deleteTrip}
        title="Delete this trip?"
        message={`“${trip.title}” and everything in it — days, stops, bookings, costs and invites — will be deleted for everyone. This can't be undone.`}
        confirmLabel="Delete trip"
        destructive
        busy={deleting}
      />
      <PrintSheet store={store} />
    </div>
  );
}

function TripSettingsDialog({
  open,
  onClose,
  store,
}: {
  open: boolean;
  onClose: () => void;
  store: ReturnType<typeof useTripStore>;
}) {
  const trip = store.bundle?.trip;
  const { toast } = useToast();
  const [title, setTitle] = useState(trip?.title ?? "");
  const [destination, setDestination] = useState(trip?.destination ?? "");
  const [startDate, setStartDate] = useState(trip?.start_date ?? "");
  const [endDate, setEndDate] = useState(trip?.end_date ?? "");
  const [ledgerly, setLedgerly] = useState("");
  const [travelers, setTravelers] = useState("");
  const [currency, setCurrency] = useState(trip?.currency ?? "USD");
  const [timezone, setTimezone] = useState(
    trip?.timezone ?? estimatedTimezone(),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zones = timezoneOptions();

  useEffect(() => {
    if (!open || !trip) return;
    setTitle(trip.title);
    setDestination(trip.destination ?? "");
    setStartDate(trip.start_date ?? "");
    setEndDate(trip.end_date ?? "");
    setCurrency(trip.currency);
    setLedgerly(trip.ledgerly_id ?? "");
    setTravelers((trip.travelers ?? []).join("\n"));
    setTimezone(trip.timezone);
    setError(null);
  }, [open, trip]);

  if (!trip) return null;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (!title.trim()) {
      setError("The trip needs a title.");
      return;
    }
    if (startDate && endDate && endDate < startDate) {
      setError("The end date can't be before the start date.");
      return;
    }
    if (!isValidTimezone(timezone.trim())) {
      setError("Choose a valid time zone, such as America/New_York.");
      return;
    }
    setSaving(true);
    try {
      await store.updateTrip({
        title: title.trim(),
        destination: destination.trim(),
        start_date: startDate || null,
        end_date: endDate || null,
        currency,
        timezone: timezone.trim(),
        ledgerly_id: ledgerly.trim() || null,
        ...(travelers === (trip?.travelers ?? []).join("\n") ? {} : {
          travelers: [...new Set(travelers.split("\n").map(name => name.trim()).filter(Boolean))],
        }),
      });
      toast("Trip settings saved", "success");
      onClose();
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Couldn't save the trip.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Trip settings"
      description="The dates, place and currency at the top of this trip."
      footer={
        <>
          <button
            type="button"
            className="button button--secondary"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="trip-settings-form"
            className="button button--primary"
            disabled={saving || !store.canWrite}
          >
            {saving ? "Saving…" : "Save settings"}
          </button>
        </>
      }
    >
      <form id="trip-settings-form" className="dialog-form" onSubmit={save}>
        <label className="field">
          <span className="field__label">Trip title</span>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            required
          />
        </label>
        <label className="field">
          <span className="field__label">Destination</span>
          <input
            value={destination}
            onChange={(event) => setDestination(event.target.value)}
            placeholder="Lisbon, Portugal"
          />
        </label>
        <div className="field-row">
          <label className="field">
            <span className="field__label">Start</span>
            <input
              type="date"
              value={startDate}
              onChange={(event) => setStartDate(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field__label">End</span>
            <input
              type="date"
              min={startDate}
              value={endDate}
              onChange={(event) => setEndDate(event.target.value)}
            />
          </label>
        </div>
        <div className="field-row">
          <label className="field">
            <span className="field__label">Currency</span>
            <select
              value={currency}
              onChange={(event) => setCurrency(event.target.value)}
            >
              {CURRENCIES.map((code) => (
                <option value={code} key={code}>
                  {code}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">Timezone</span>
            <input
              list="trip-settings-timezones"
              value={timezone}
              onChange={(event) => setTimezone(event.target.value)}
            />
            <datalist id="trip-settings-timezones">
              {zones.map((zone) => (
                <option value={zone} key={zone} />
              ))}
            </datalist>
          </label>
        </div>
        <label className="field">
          <span className="field__label">Travelers without accounts</span>
          <textarea rows={2} value={travelers} onChange={e => setTravelers(e.target.value)} />
          <span className="field__hint">One name per line. Available for tickets and payments, without giving access.</span>
        </label>
        <label className="field">
          <span className="field__label">Ledgerly trip ID</span>
          <input maxLength={120} value={ledgerly} onChange={e => setLedgerly(e.target.value)} />
        </label>
        <p className="field__hint">
          Changing the dates adds or removes days at the end. Stops keep their
          day until that day is removed.
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
