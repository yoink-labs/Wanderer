import L from "leaflet";
import { Expand, Layers3, MapPinOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmtDate } from "../lib/dates";
import { useTheme } from "../lib/theme";
import type { Place, TripDay } from "../types";

// Use the same day color in the filter, route and stop markers.
const routeColors = ["#12695e", "#b44532", "#3757a3", "#87488d", "#92570b", "#09688b"];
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

function hasCoordinates(
  place: Place,
): place is Place & { lat: number; lng: number } {
  return (
    typeof place.lat === "number" &&
    typeof place.lng === "number" &&
    Number.isFinite(place.lat) &&
    Number.isFinite(place.lng)
  );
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
  const [dayFilter, setDayFilter] = useState<string | null>(focusDayId);
  selectedRef.current = selectedPlaceId;

  useEffect(() => {
    setDayFilter(focusDayId);
  }, [focusDayId]);

  const daysWithPlaces = useMemo(() => {
    return days.filter((day) =>
      places.some((place) => place.day_id === day.id && hasCoordinates(place)),
    );
  }, [days, places]);

  const filtered = useMemo(() => {
    if (dayFilter === null) return places.filter(hasCoordinates);
    if (dayFilter === "unscheduled")
      return places.filter((place) => !place.day_id && hasCoordinates(place));
    return places.filter(
      (place) => place.day_id === dayFilter && hasCoordinates(place),
    );
  }, [dayFilter, places]);

  const allPinned = useMemo(() => places.filter(hasCoordinates), [places]);

  const fit = useCallback(() => {
    const map = mapRef.current;
    const container = containerRef.current;
    // On phones the itinerary hides this pane. Leaflet's flyTo divides by
    // the viewport size and produces NaN coordinates for a hidden map.
    if (!map || !container?.clientWidth || !container.clientHeight) return;
    // Visibility can change before ResizeObserver runs. Refresh Leaflet's
    // cached zero size before starting any camera animation.
    map.invalidateSize({ pan: false });
    const points = filtered.map((place) => L.latLng(place.lat!, place.lng!));
    if (!points.length) {
      map.setView([24, 8], 2, { animate: true });
      return;
    }
    if (points.length === 1) {
      map.flyTo(points[0], 14, { duration: 0.45 });
      return;
    }
    map.fitBounds(L.latLngBounds(points), {
      padding: [48, 48],
      maxZoom: 15,
      animate: true,
    });
  }, [filtered]);
  fitRef.current = fit;

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, {
      zoomControl: false,
      attributionControl: true,
      scrollWheelZoom: true,
    }).setView([24, 8], 2);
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

    const groups = new Map<
      string,
      Array<Place & { lat: number; lng: number }>
    >();
    for (const place of filtered) {
      if (!hasCoordinates(place)) continue;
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
        L.polyline(points, { ...stroke, color: "white", weight: 5, opacity: 0.85 }).addTo(layer);
        L.polyline(points, { ...stroke, color: dayColor(dayOrder.get(key)), weight: 3 }).addTo(layer);
      }
    }

    for (const { place, number } of allPins) {
      const selected = place.id === selectedRef.current;
      const day = place.day_id ? dayOrder.get(place.day_id) : undefined;
      const label = day == null ? place.name : `Day ${day + 1} · ${number}. ${place.name}`;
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

    fit();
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

  const dayLabel =
    dayFilter === null
      ? "All days"
      : dayFilter === "unscheduled"
        ? "Unscheduled"
        : `Day ${(days.find((day) => day.id === dayFilter)?.day_index ?? 0) + 1}`;

  return (
    <aside className="map-pane" aria-label="Trip map">
      <div className="map-pane__header">
        <div>
          <p className="map-pane__eyebrow">
            <Layers3 size={13} /> The route
          </p>
          <h2>{dayLabel}</h2>
        </div>
        <button
          type="button"
          className="button button--secondary button--small"
          onClick={fit}
          disabled={!filtered.length}
        >
          <Expand size={14} /> Fit {dayFilter === null ? "all" : "day"}
        </button>
      </div>

      {(daysWithPlaces.length > 0 || dayFilter !== null || places.some((place) => !place.day_id)) && (
        <div
          className="map-pane__filters"
          role="group"
          aria-label="Filter the map by day"
        >
          <button
            type="button"
            aria-pressed={dayFilter === null}
            className={dayFilter === null ? "is-active" : ""}
            onClick={() => {
              setDayFilter(null);
              onFocusDay(null);
            }}
          >
            All
          </button>
          {daysWithPlaces.map((day) => (
            <button
              type="button"
              key={day.id}
              aria-pressed={dayFilter === day.id}
              className={dayFilter === day.id ? "is-active" : ""}
              onClick={() => {
                setDayFilter(day.id);
                onFocusDay(day.id);
              }}
            >
              <span className="map-day-dot" style={{ background: dayColor(day.day_index) }} />
              Day {day.day_index + 1}{day.date && ` · ${fmtDate(day.date)}`}
            </button>
          ))}
          {places.some((place) => !place.day_id) && (
            <button
              type="button"
              aria-pressed={dayFilter === "unscheduled"}
              className={dayFilter === "unscheduled" ? "is-active" : ""}
              onClick={() => {
                setDayFilter("unscheduled");
                onFocusDay("unscheduled");
              }}
            >
              Ideas
            </button>
          )}
        </div>
      )}

      <div className="map-pane__canvas">
        <div
          ref={containerRef}
          className={`map-canvas ${theme.resolved === "dark" ? "map-canvas--dark" : ""}`}
        />
        {!allPinned.length && (
          <div className="map-pane__empty">
            <span>
              <MapPinOff size={22} />
            </span>
            <strong>No pins yet</strong>
            <p>
              Add a place with an address or coordinates and it will appear on
              the map.
            </p>
          </div>
        )}
        {allPinned.length > 0 && !filtered.length && (
          <div className="map-pane__empty">
            <span>
              <MapPinOff size={22} />
            </span>
            <strong>No pins in this view</strong>
            <p>Try another day, or add a stop with coordinates.</p>
          </div>
        )}
      </div>

      <div className="map-pane__footer">
        <span>
          {filtered.length} {filtered.length === 1 ? "pin" : "pins"} on the map
        </span>
        <span className="map-pane__osm">
          {filtered.length > 1 && dayFilter !== "unscheduled"
            ? "Straight lines · OSM"
            : "OpenStreetMap"}
        </span>
      </div>
    </aside>
  );
}
