import { BellRing, CalendarClock, Plane } from "lucide-react";
import { useEffect, useState } from "react";
import { useSession } from "../auth/session";
import type { TripUpdate } from "../types";
import type { TripStore } from "./useTripStore";

const FLIGHT_TYPES = new Set(["status", "delay", "gate", "terminal", "time", "cancelled", "diverted", "landed", "flight"]);

function when(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

/**
 * Flight changes and upcoming items from GET /v1/updates. Renders nothing for
 * guest plans, while loading, when the list is empty, or when the route is not
 * deployed yet: the feed is a convenience, never an error.
 */
export function UpdatesList({ store }: { store: TripStore }) {
  const session = useSession();
  const [updates, setUpdates] = useState<TripUpdate[]>([]);
  const enabled = !store.isGuest && session.isSignedIn && !store.offline;

  useEffect(() => {
    if (!enabled) {
      setUpdates([]);
      return;
    }
    let cancelled = false;
    session.api
      .updates({ trip: store.tripId, limit: 20 })
      .then((result) => {
        if (cancelled) return;
        const items = Array.isArray(result?.updates) ? result.updates : [];
        setUpdates(items.filter((item) => !item.trip_id || item.trip_id === store.tripId));
      })
      .catch(() => {
        if (!cancelled) setUpdates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, session.api, store.tripId]);

  if (!updates.length) return null;

  const flightIds = new Set(store.reservations.filter((item) => item.type === "flight").map((item) => item.id));

  return (
    <section className="overview-section" id="overview-updates" aria-labelledby="overview-updates-heading">
      <div className="section-heading">
        <div>
          <p className="context-line">Keeping you posted</p>
          <h2 id="overview-updates-heading">Updates</h2>
        </div>
        <BellRing size={18} aria-hidden="true" className="updates-bell" />
      </div>
      <ul className="updates-list">
        {updates.map((update) => {
          const isFlight = FLIGHT_TYPES.has(update.type) || (update.reservation_id ? flightIds.has(update.reservation_id) : false);
          const trouble = update.type === "cancelled" || update.type === "diverted" || update.type === "delay";
          return (
            <li className={`update-row ${trouble ? "is-trouble" : ""}`} key={update.id}>
              <span className="update-row__icon" aria-hidden="true">
                {isFlight ? <Plane size={15} /> : <CalendarClock size={15} />}
              </span>
              <span className="update-row__copy">
                <strong>{update.title}</strong>
                {update.summary && <span>{update.summary}</span>}
              </span>
              <time className="update-row__time" dateTime={update.created_at}>{when(update.created_at)}</time>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
