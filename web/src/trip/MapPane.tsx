import L from "leaflet";
import { Expand, List } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmtDate } from "../lib/dates";
import { hasCoordinates, mapScope } from "../lib/route";
import { useTheme } from "../lib/theme";
import { flightPaths } from "../lib/flightPaths";
import { LocationList, mapLocations, saveMapPin, type MapLocation } from "./MapLocations";
import type { Place, Reservation, TripDay } from "../types";

// Use the same day color for the route and stop markers.
const routeColors = [
  "#12695e",
  "#b44532",
  "#3757a3",
  "#87488d",
  "#92570b",
  "#09688b",
];
function dayColor(index?: number) {
  return index == null ? "#55665f" : routeColors[index % routeColors.length];
}

interface MapPaneProps {
  bookings: Reservation[];
  zone: string;
  places: Place[];
  suggestions?: Place[];
  days: TripDay[];
  focusDayId: string | null;
  onFocusDay: (dayId: string | null) => void;
  selectedPlaceId: string | null;
  onSelectPlace: (placeId: string) => void;
}

export function MapPane({
  bookings,
  zone,
  places: rawPlaces,
  suggestions,
  days,
  focusDayId,
  onFocusDay,
  selectedPlaceId,
  onSelectPlace,
}: MapPaneProps) {
  const theme = useTheme();
  const [showSuggestions, setShowSuggestions] = useState(false);
  const candidates = useMemo(() => (suggestions ?? []).filter(
    (p): p is Place & { lat: number; lng: number } => p.status !== "dismissed" && hasCoordinates(p)
  ), [suggestions]);
  const pins = useMemo(() => showSuggestions ? candidates : [], [showSuggestions, candidates]);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const fitRef = useRef<() => void>(() => undefined);
  const onSelectRef = useRef(onSelectPlace);
  onSelectRef.current = onSelectPlace;
  const selectedRef = useRef(selectedPlaceId);
  selectedRef.current = selectedPlaceId;

  const flights = useMemo(() => flightPaths(bookings, days, zone), [bookings, days, zone]);
  const [listOpen, setListOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const locations = useMemo(() => mapLocations(rawPlaces, bookings, days, zone, flights),
    [rawPlaces, bookings, days, zone, flights, revision]);
  const places = useMemo(() => {
    const byId = new Map(locations.map(l => [l.id, l.point]));
    return rawPlaces.map(p => ({ ...p, ...byId.get(p.id) }));
  }, [locations, rawPlaces]);
  const { pinnedDays, dayFilter, filtered } = useMemo(
    () => mapScope(places, focusDayId, locations.map(row => row.day)),
    [places, focusDayId, locations],
  );
  const rows = useMemo(() => {
    if (!dayFilter) return locations;
    const dayPlaces = places.filter(p => (p.day_id ?? "unscheduled") === dayFilter).sort((a, b) => a.position - b.position);
    const numbers = new Map(dayPlaces.map((p, index) => [p.id, index + 1]));
    return locations.filter(row => row.day === dayFilter).map(row => ({ ...row, number: numbers.get(row.id) }));
  }, [locations, dayFilter, places]);
  const bookingPins = useMemo(() => rows.filter(row => row.kind === "booking" && row.point), [rows]);
  const missing = rows.filter(row => !row.point).length;
  const routes = useMemo(() => flights.filter(f => !dayFilter || dayFilter === f.day), [flights, dayFilter]);
  // Show both ends of a trans-Pacific route on the same copy of the world.
  const anchor = routes[0]?.points[0][1];
  const longitude = useCallback((lng: number) => anchor == null ? lng : lng + 360 * Math.round((anchor - lng) / 360), [anchor]);
  const daysWithPlaces = days.filter((day) => pinnedDays.has(day.id));

  const fit = useCallback(() => {
    const map = mapRef.current;
    const container = containerRef.current;
    if (!map || !container?.clientWidth || !container.clientHeight) return;
    // Recalculate bounds against the current pane size after layout changes.
    map.invalidateSize({ pan: false });
    const points = filtered.map((place) => L.latLng(place.lat, longitude(place.lng)));
    for (const p of pins) points.push(L.latLng(p.lat, longitude(p.lng)));
    for (const row of bookingPins) {
      if (row.point) points.push(L.latLng(row.point.lat, longitude(row.point.lng)));
    }
    for (const route of routes) {
      const shift = longitude(route.points[0][1]) - route.points[0][1];
      for (const [lat, lng] of route.points) points.push(L.latLng(lat, lng + shift));
    }
    if (!points.length) {
      map.setView([20, 0], 2, { animate: false });
      return;
    }
    if (points.length === 1) {
      map.setView(points[0], 14, { animate: false });
      return;
    }
    map.fitBounds(L.latLngBounds(points), {
      padding: [48, 48],
      maxZoom: 15,
      animate: false,
    });
  }, [filtered, routes, longitude, bookingPins, pins]);
  fitRef.current = fit;

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, {
      zoomControl: false,
      attributionControl: true,
      scrollWheelZoom: true,
    });
    L.control.zoom({ position: "bottomright" }).addTo(map);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution:
        '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
    }).addTo(map);
    mapRef.current = map;
    layerRef.current = L.layerGroup().addTo(map);

    const resize = new ResizeObserver(() => {
      const container = containerRef.current;
      if (!container?.clientWidth || !container.clientHeight) return;
      // Refit with the latest stops once the map becomes visible or resizes.
      fitRef.current();
    });
    resize.observe(containerRef.current);

    return () => {
      resize.disconnect();
      map.remove();
      mapRef.current = null;
      layerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!map || !layer) return;
    layer.clearLayers();
    fit();

    const groups = new Map<
      string,
      Array<Place & { lat: number; lng: number }>
    >();
    for (const place of filtered) {
      const key = place.day_id ?? "unscheduled";
      const group = groups.get(key) ?? [];
      group.push(place);
      groups.set(key, group);
    }

    const numbers = new Map(rows.map(row => [row.id, row.number]));
    const allPins: Array<{
      place: Place & { lat: number; lng: number };
      number: number;
    }> = [];
    const dayOrder = new Map(days.map((day) => [day.id, day.day_index]));
    const sortedGroups = [...groups.entries()].sort(([a], [b]) => {
      if (a === "unscheduled") return 1;
      if (b === "unscheduled") return -1;
      return (dayOrder.get(a) ?? 0) - (dayOrder.get(b) ?? 0);
    });
    let previous: L.LatLng | undefined;
    for (const [key, group] of sortedGroups) {
      group.sort((a, b) => a.position - b.position);
      for (const place of group) {
        allPins.push({ place, number: numbers.get(place.id) ?? allPins.length + 1 });
      }
      if (key !== "unscheduled") {
        const points = group.map((place) => L.latLng(place.lat, longitude(place.lng)));
        if (previous) L.polyline([previous, points[0]], {
          dashArray: "1 8", interactive: false, weight: 3, color: "#55665f",
        }).addTo(layer);
        previous = points[points.length - 1];
        if (points.length < 2) continue;
        const stroke = { dashArray: "1 7", interactive: false };
        L.polyline(points, {
          ...stroke,
          color: "white",
          weight: 5,
          opacity: 0.85,
        }).addTo(layer);
        L.polyline(points, {
          ...stroke,
          color: dayColor(dayOrder.get(key)),
          weight: 3,
        }).addTo(layer);
      }
    }

    const markers: L.Marker[] = [];
    for (const p of pins) {
      const label = document.createElement("span");
      label.textContent = `Suggestion · ${p.name}`;
      const icon = L.divIcon({ className: "suggestion-pin", html: "✧", iconSize: [26, 26] });
      markers.push(L.marker([p.lat, longitude(p.lng)], { icon, title: label.textContent })
        .bindPopup(label).addTo(layer));
    }
    for (const row of bookingPins) {
      if (!row.point) continue;
      const text = document.createElement("span");
      text.textContent = row.title === row.label ? row.title : row.title + " · " + row.label;
      const icon = L.divIcon({ className: "booking-map-pin", html: "◆", iconSize: [28, 28] });
      const marker = L.marker([row.point.lat, longitude(row.point.lng)], { icon }).bindPopup(text).addTo(layer);
      marker.getElement()?.setAttribute("aria-label", text.textContent);
      markers.push(marker);
    }
    for (const { place, number } of allPins) {
      const selected = place.id === selectedRef.current;
      const day = place.day_id ? dayOrder.get(place.day_id) : undefined;
      const label =
        day == null ? place.name : `Day ${day + 1} · ${number}. ${place.name}`;
      const pin = document.createElement("span");
      pin.className = "wanderer-marker";
      pin.classList.toggle("is-selected", selected);
      pin.dataset.placeId = place.id;
      pin.style.setProperty("--day-color", dayColor(day));
      const badge = document.createElement("span");
      badge.textContent = String(number);
      pin.append(badge);
      const icon = L.divIcon({
        className: "wanderer-marker-host",
        html: pin,
        iconSize: [30, 30],
        iconAnchor: [15, 34],
      });
      const marker = L.marker([place.lat, longitude(place.lng)], {
        icon,
        keyboard: true,
        alt: label,
      });
      const tooltip = document.createElement("span");
      tooltip.textContent = label;
      marker.bindTooltip(tooltip, { direction: "top", offset: [0, -34] });
      marker.on("click", () => onSelectRef.current(place.id));
      marker.addTo(layer);
      markers.push(marker);
      marker.getElement()?.setAttribute("aria-label", label);
    }

    // Offset the artwork only. Keep routes, popups and saved coordinates exact.
    function spread() {
      const occupied: L.Point[] = [];
      for (const marker of markers) {
        const el = marker.getElement();
        if (!el) continue;
        const origin = map!.latLngToLayerPoint(marker.getLatLng());
        if (el.querySelector(".wanderer-marker")) origin.y -= 19;
        let point = origin;
        for (let n = 1; n <= 100 && occupied.some(other => other.distanceTo(point) < 33); n++) {
          const r = 34 * Math.ceil(n / 6);
          point = origin.add([r * Math.cos(n * Math.PI / 3), r * Math.sin(n * Math.PI / 3)]);
        }
        occupied.push(point);
        el.style.translate = `${point.x - origin.x}px ${point.y - origin.y}px`;
      }
    }
    spread();
    map.on("zoomend", spread);

    const planes = routes.map(route => {
      const shift = longitude(route.points[0][1]) - route.points[0][1];
      const path = route.points.map(([lat, lng]) => L.latLng(lat, lng + shift));
      L.polyline(path, { weight: 5, color: "#fff", opacity: 0.8, interactive: false }).addTo(layer);
      L.polyline(path, { weight: 3, color: "#12695e", dashArray: "2 7", interactive: false }).addTo(layer);
      for (const [point, code] of [[path[0], route.from], [path[path.length - 1], route.to]] as const) {
        L.circleMarker(point, { radius: 5, color: "#12695e", fillColor: "white", fillOpacity: 1 })
          .bindTooltip(code, { permanent: true, direction: "top", offset: [0, -5] }).addTo(layer);
      }
      const glyph = document.createElement("span");
      glyph.textContent = "✈︎";
      const icon = L.divIcon({ className: "map-plane", html: glyph, iconSize: [30, 30] });
      const marker = L.marker(path[50], { icon, interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(layer);
      marker.getElement()?.setAttribute("aria-label", `Flight from ${route.from} to ${route.to}`);
      return { marker, glyph, path };
    });
    if (!planes.length) return () => { map.off("zoomend", spread); };
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    function animate(time: number) {
      const step = motion.matches ? 50 : (time % 9000) / 90;
      const i = Math.floor(step);
      for (const { marker, glyph, path } of planes) {
        const a = L.CRS.EPSG3857.project(path[i]), b = L.CRS.EPSG3857.project(path[i + 1]);
        const delta = b.subtract(a);
        marker.setLatLng(L.CRS.EPSG3857.unproject(a.add(delta.multiplyBy(step - i))));
        glyph.style.transform = `rotate(${Math.atan2(-delta.y, delta.x)}rad)`;
      }
      if (!motion.matches) frame = requestAnimationFrame(animate);
    }
    const restart = () => { cancelAnimationFrame(frame); animate(performance.now()); };
    restart();
    motion.addEventListener("change", restart);
    return () => { map.off("zoomend", spread); cancelAnimationFrame(frame); motion.removeEventListener("change", restart); };
  }, [days, filtered, fit, rows, routes, longitude, bookingPins, pins]);

  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    layer.eachLayer((entry) => {
      if (!(entry instanceof L.Marker)) return;
      const el = entry
        .getElement()
        ?.querySelector<HTMLElement>(".wanderer-marker");
      if (!el) return;
      const id = el.dataset.placeId;
      el.classList.toggle("is-selected", id === selectedPlaceId);
    });
  }, [selectedPlaceId]);

  function showLocation(row: MapLocation) {
    setListOpen(false);
    const map = mapRef.current;
    if (!row.point || !map) return;
    const center = L.latLng(row.point.lat, longitude(row.point.lng));
    map.setView(center, 16, { animate: false });
    const caption = document.createElement("strong");
    caption.textContent = row.title === row.label ? row.title : row.title + " · " + row.label;
    L.popup({ offset: [0, -32] }).setLatLng(center).setContent(caption).openOn(map);
  }

  return (
    <aside className="map-pane" aria-label="Trip map">
      <div className="map-pane__header">
        <select
          aria-label="Filter the map by day"
          value={dayFilter ?? ""}
          onChange={(e) => onFocusDay(e.target.value || null)}
        >
          <option value="">
            Whole trip
          </option>
          {daysWithPlaces.map((day) => (
            <option key={day.id} value={day.id}>
              Day {day.day_index + 1}
              {day.date && ` · ${fmtDate(day.date)}`}
            </option>
          ))}
          {pinnedDays.has("unscheduled") && (
            <option value="unscheduled">Ideas</option>
          )}
        </select>
        <button
          type="button"
          className="button button--secondary button--small"
          onClick={fit}
        >
          <Expand size={14} /> Fit{" "}
          {dayFilter === null
            ? "all"
            : dayFilter === "unscheduled"
              ? "ideas"
              : "day"}
        </button>
      </div>

      {candidates.length > 0 && <label className="suggestion-toggle">
        <input type="checkbox" checked={showSuggestions} onChange={e => setShowSuggestions(e.target.checked)} />
        Show suggestions
      </label>}
      <div className="map-pane__canvas">
        <div
          ref={containerRef}
          className={`map-canvas ${theme.resolved === "dark" ? "map-canvas--dark" : ""}`}
        />
      </div>
      {rows.length > 0 && <button type="button" className="map-stop-list" onClick={() => setListOpen(true)}>
        <List size={17} /> Stops and locations ({rows.length})
        {missing > 0 && <span>{missing} to locate</span>}
      </button>}
      {listOpen && <LocationList rows={rows} days={days} show={showLocation} onClose={() => setListOpen(false)}
        update={(row, point) => {
          saveMapPin(row, point);
          setRevision(n => n + 1);
          setListOpen(false);
          if (point) requestAnimationFrame(() => showLocation({ ...row, point }));
        }} />}
      {rows.length === 0 ? (
        <p className="map-pane__footer">Add a stop or booking to see your route.</p>
      ) : focusDayId && !dayFilter ? (
        <p className="map-pane__footer">No locations on this day. Showing the whole trip.</p>
      ) : routes.length > 0 && (
        <p className="map-pane__footer">Planes illustrate the planned route.</p>
      )}
    </aside>
  );
}
