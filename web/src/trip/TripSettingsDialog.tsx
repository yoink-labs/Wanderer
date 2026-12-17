import { Link } from "react-router-dom";
import { useState } from "react";
import { Dialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { estimatedTimezone, isValidTimezone, timezoneOptions } from "../lib/dates";
import type { TripStore } from "./useTripStore";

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

export function TripSettingsDialog({
  onClose,
  store,
}: {
  onClose: () => void;
  store: TripStore;
}) {
  const trip = store.bundle?.trip;
  const { toast } = useToast();
  const [title, setTitle] = useState(trip?.title ?? "");
  const [destination, setDestination] = useState(trip?.destination ?? "");
  const [startDate, setStartDate] = useState(trip?.start_date ?? "");
  const [endDate, setEndDate] = useState(trip?.end_date ?? "");
  const [ledgerly, setLedgerly] = useState(trip?.ledgerly_id ?? "");
  const [currency, setCurrency] = useState(trip?.currency ?? "USD");
  const [timezone, setTimezone] = useState(
    trip?.timezone ?? estimatedTimezone(),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zones = timezoneOptions();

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
      open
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
        <Link className="text-link" to={`/trips/${trip.id}/share`} onClick={onClose}>
          Manage travelers and invitations
        </Link>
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
