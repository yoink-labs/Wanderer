import { useState } from "react";
import { MapPin, Search } from "lucide-react";
import { useSession } from "../auth/session";
import { Dialog } from "../components/Dialog";
import { airportPoint, flightPaths } from "../lib/flightPaths";
import { reservationDateKey } from "../lib/bookingDates";
import { dateKeyInZone } from "../lib/dates";
import { hasCoordinates, locationPoint } from "../lib/route";
import type { Place, Reservation, TripDay } from "../types";

type Point = { lat: number; lng: number };
export type MapLocation = {
  id: string; title: string; label: string; day: string; point?: Point;
  kind: "stop" | "booking" | "airport"; custom?: boolean; number?: number;
};

function storageKey(id: string) { return "wanderer.mapPin." + id; }

export function saveMapPin(row: MapLocation, point: Point | null) {
  if (!point) sessionStorage.removeItem(storageKey(row.id));
  else sessionStorage.setItem(storageKey(row.id), JSON.stringify({ label: row.label, point }));
}

function resolve(row: MapLocation, places: Place[]): MapLocation {
  if (row.point) return row;
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey(row.id)) || "null");
    if (saved?.label === row.label && saved.point && hasCoordinates(saved.point)) {
      return { ...row, point: saved.point, custom: true };
    }
  } catch { /* Browsing with storage disabled. */ }
  return { ...row, point: locationPoint(row.label, places) };
}

export function mapLocations(places: Place[], bookings: Reservation[], days: TripDay[], zone: string,
  flights: ReturnType<typeof flightPaths>) {
  const rows: MapLocation[] = [];
  for (const place of [...places].sort((a, b) => a.position - b.position)) {
    if (place.category === "note" && !place.address && !hasCoordinates(place)) continue;
    rows.push(resolve({
      id: place.id, title: place.name, label: place.address?.trim() || place.name,
      day: place.day_id ?? "unscheduled", kind: "stop",
      point: hasCoordinates(place) ? { lat: place.lat, lng: place.lng } : undefined,
    }, places));
  }
  for (const booking of bookings) {
    const flight = flights.find(f => f.id === booking.id);
    const date = reservationDateKey(booking, zone);
    const day = days.find(d => date && d.date === date)?.id ?? "unscheduled";
    const start = flight?.from ?? booking.start_location?.trim();
    const end = flight?.to ?? booking.end_location?.trim();
    for (const side of ["start", "end"] as const) {
      const label = side === "start" ? start || (!end && booking.title) : end;
      if (!label || (side === "end" && end === start)) continue;
      const arrival = side === "end" && !flight && booking.end_at ? dateKeyInZone(booking.end_at, zone) : null;
      const suffix = start && end && start !== end ? (side === "start" ? " · From" : " · To") : "";
      rows.push(resolve({
        id: booking.id + "." + side, title: booking.title + suffix, label,
        day: days.find(d => arrival && d.date === arrival)?.id ?? day,
        kind: flight ? "airport" : "booking",
        point: booking.type === "flight" || booking.type === "car" ? airportPoint(label) : undefined,
      }, places));
    }
  }
  const order = (row: MapLocation) => days.find(d => d.id === row.day)?.day_index ?? Infinity;
  rows.sort((a, b) => order(a) - order(b));
  let number = 0;
  for (const row of rows) if (row.kind === "stop") row.number = ++number;
  return rows;
}

export function LocationSearch({ initial, onChoose, saving = false }: {
  initial: string;
  onChoose: (point: Point, address?: string, extra?: Record<string, string>) => void;
  saving?: boolean;
}) {
  const { api } = useSession();
  const [query, setQuery] = useState(initial.slice(0, 180));
  const [results, setResults] = useState<Awaited<ReturnType<typeof api.searchPlaces>>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function search() {
    if (saving || busy || query.trim().length < 2) return;
    const point = locationPoint(query, []);
    if (point) return onChoose(point);
    setBusy(true);
    setError("");
    setResults([]);
    try {
      const hits = await api.searchPlaces(query.trim());
      setResults(hits);
      if (!hits.length) setError("No matches. Try a street address and city.");
    } catch (e) { setError(e instanceof Error ? e.message : "Search unavailable."); }
    finally { setBusy(false); }
  }
  return <>
      <form className="location-search" onSubmit={e => { e.preventDefault(); void search(); }}>
        <label className="field">Place or address
          <input placeholder="Name, address or coordinates" disabled={busy || saving} value={query} maxLength={180} onChange={e => { setQuery(e.target.value); setResults([]); setError(""); }} />
        </label>
        <button className="button button--primary" disabled={busy || saving || query.trim().length < 2}>Find on map</button>
      </form>
      {results.map(hit => <button className="location-row" key={hit.place_id} disabled={saving} onClick={() => {
        const point = { lat: Number(hit.lat), lng: Number(hit.lon) };
        if (!hasCoordinates(point)) return setError("Choose a valid location.");
        onChoose(point, hit.display_name, hit.extratags);
      }}>{hit.display_name}</button>)}
      {error && <p role="alert" className="form-error">{error}</p>}
  </>;
}

export function LocationList({ rows, days, onClose, show, update }: {
  rows: MapLocation[]; days: TripDay[]; onClose: () => void;
  show: (row: MapLocation) => void; update: (row: MapLocation, point: Point | null) => void;
}) {
  const [editing, setEditing] = useState<MapLocation>();
  const [error, setError] = useState("");
  function choose(row: MapLocation, point: Point | null) {
    if (point && !hasCoordinates(point)) return setError("Choose a valid location.");
    try { update(row, point); } catch { setError("Enable session storage to keep pins in this tab."); }
  }
  return <Dialog open title={editing ? editing.title : "Stops and locations"} onClose={onClose}>
    {editing ? <>
      <LocationSearch initial={editing.label} onChoose={point => choose(editing, point)} />
      <p className="quiet-note">Your pin stays in this tab. It won’t change the shared itinerary.</p>
      {editing.custom && <button className="text-link" onClick={() => choose(editing, null)}>Clear my pin</button>}
      <button className="button button--secondary" onClick={() => {
        setEditing(undefined); setError("");
      }}>Back to locations</button>
    </> : rows.map(row => {
      const day = days.find(d => d.id === row.day);
      const edit = () => { setEditing(row); };
      return <div className="location-item" key={row.id}>
        <button className="location-row" onClick={() => row.point ? show(row) : edit()}>
          {row.number ? <span className="location-number">{row.number}</span> : row.point ? <MapPin size={18} /> : <Search size={18} />}
          <span><strong>{row.title}</strong>
            <small>{day ? `Day ${day.day_index + 1}` : "Unscheduled"}{row.title !== row.label && ` · ${row.label}`}</small>
          </span>
          {!row.point && <b>Locate</b>}
        </button>
        {row.custom && <button className="text-link" onClick={edit}>Edit pin</button>}
      </div>;
    })}
    {error && <p role="alert" className="form-error">{error}</p>}
  </Dialog>;
}
