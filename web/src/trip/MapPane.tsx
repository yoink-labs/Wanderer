import L from "leaflet";
import { Expand } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { fmtDate } from "../lib/dates";
import { mapScope } from "../lib/route";
import { useTheme } from "../lib/theme";
import type { Place, TripDay } from "../types";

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
  places: Place[];
  days: TripDay[];
  focusDayId: string | null;
  onFocusDay: (dayId: string | null) => void;
  selectedPlaceId: string | null;
  onSelectPlace: (placeId: string) => void;
}

export function MapPane({
  places,
  days,
  focusDayId,
  onFocusDay,
  selectedPlaceId,
  onSelectPlace,
}: MapPaneProps) {
  const theme = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const fitRef = useRef<() => void>(() => undefined);
  const onSelectRef = useRef(onSelectPlace);
  onSelectRef.current = onSelectPlace;
  const selectedRef = useRef(selectedPlaceId);
  selectedRef.current = selectedPlaceId;

  const { pins, pinnedDays, dayFilter, filtered } = useMemo(
    () => mapScope(places, focusDayId),
    [places, focusDayId],
  );
  const daysWithPlaces = days.filter((day) => pinnedDays.has(day.id));

  const fit = useCallback(() => {
    const map = mapRef.current;
    const container = containerRef.current;
    if (!map || !container?.clientWidth || !container.clientHeight) return;
    // Recalculate bounds against the current pane size after layout changes.
    map.invalidateSize({ pan: false });
    const points = filtered.map((place) => L.latLng(place.lat, place.lng));
    if (!points.length) return;
    if (points.length === 1) {
      map.setView(points[0], 14, { animate: false });
      return;
    }
    map.fitBounds(L.latLngBounds(points), {
      padding: [48, 48],
      maxZoom: 15,
      animate: false,
    });
  }, [filtered]);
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
    for (const [key, group] of sortedGroups) {
      group.sort((a, b) => a.position - b.position);
      for (const place of group) {
        allPins.push({
          place,
          number:
            places
              .filter((p) => p.day_id === place.day_id)
              .sort((a, b) => a.position - b.position)
              .findIndex((p) => p.id === place.id) + 1,
        });
      }
      if (group.length > 1 && key !== "unscheduled") {
        const points = group.map((place) => L.latLng(place.lat, place.lng));
        const stroke = { dashArray: "7 7", interactive: false };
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
      const marker = L.marker([place.lat, place.lng], {
        icon,
        keyboard: true,
        alt: label,
      });
      const tooltip = document.createElement("span");
      tooltip.textContent = label;
      marker.bindTooltip(tooltip, { direction: "top", offset: [0, -34] });
      marker.on("click", () => onSelectRef.current(place.id));
      marker.addTo(layer);
      marker.getElement()?.setAttribute("aria-label", label);
    }
  }, [days, filtered, fit, places]);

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

  return (
    <aside className="map-pane" aria-label="Trip map">
      <div className="map-pane__header">
        <select
          aria-label="Filter the map by day"
          value={dayFilter ?? ""}
          onChange={(e) => onFocusDay(e.target.value || null)}
        >
          <option value="">
            All days · {pins.length} {pins.length === 1 ? "pin" : "pins"}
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

      <div className="map-pane__canvas">
        <div
          ref={containerRef}
          className={`map-canvas ${theme.resolved === "dark" ? "map-canvas--dark" : ""}`}
        />
      </div>
      {focusDayId && !dayFilter ? (
        <p className="map-pane__footer">
          No pins {focusDayId === "unscheduled" ? "in Ideas" : "on this day"}.
          Showing all pins.
        </p>
      ) : (
        filtered.length > 1 &&
        dayFilter !== "unscheduled" && (
          <p className="map-pane__footer">
            Dashed lines connect stops in itinerary order.
          </p>
        )
      )}
    </aside>
  );
}
