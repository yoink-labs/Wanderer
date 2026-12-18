import { bookingZones } from "../../shared/bookingZones";
/** trips_export: the trip bundle as json, an ics calendar, or a markdown itinerary. */
import { toLocal } from "../time";
import { dayNo, meta, tz, type Bundle } from "./shared";

function icsText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}
const icsTime = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export function exportTrip(b: Bundle, format: string) {
  const slug = String(b.trip.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";
  if (format === "json") {
    // Shared exports never include the caller's votes or discussion metadata.
    const places = b.places.map(({ upvotes, downvotes, my_vote, score, comment_count, ...place }) => place);
    return { filename: `${slug}.json`, mime_type: "application/json", content: JSON.stringify({ ...b, places, suggestions: undefined }, null, 2) + "\n" };
  }
  if (format === "ics") {
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Yoink Labs//Wanderer//EN", "CALSCALE:GREGORIAN"];
    const stamp = icsTime(new Date().toISOString());
    const event = (id: string, title: string, start: string, end: string | null, location?: string | null, notes?: string | null) => {
      lines.push("BEGIN:VEVENT", `UID:${id}@wanderer.yoinklabs.dev`, `DTSTAMP:${stamp}`, `DTSTART:${icsTime(start)}`,
        `DTEND:${icsTime(end && Date.parse(end) > Date.parse(start) ? end : new Date(Date.parse(start) + 3600_000).toISOString())}`,
        `SUMMARY:${icsText(title)}`);
      if (location) lines.push(`LOCATION:${icsText(location)}`);
      if (notes) lines.push(`DESCRIPTION:${icsText(notes)}`);
      lines.push("END:VEVENT");
    };
    for (const r of b.reservations) if (r.start_at) event(r.id, r.title, r.start_at, r.end_at, r.start_location, meta(r).important_note);
    for (const p of b.places) if (p.start_time) event(p.id, p.name, p.start_time, p.end_time, p.address, p.notes);
    lines.push("END:VCALENDAR");
    return { filename: `${slug}.ics`, mime_type: "text/calendar", content: lines.join("\r\n") + "\r\n" };
  }
  const zone = tz(b);
  const out: string[] = [`# ${b.trip.title}`, ""];
  const facts = [b.trip.destination, b.trip.start_date && `${b.trip.start_date} → ${b.trip.end_date ?? "?"}`, `stop times in ${zone}`].filter(Boolean);
  out.push(facts.join(" · "), "");
  if (b.trip.notes) out.push(b.trip.notes, "");
  for (const d of b.days) {
    out.push(`## Day ${dayNo(d)}${d.date ? ` — ${d.date}` : ""}${d.title ? `: ${d.title}` : ""}`, "");
    if (d.notes) out.push(d.notes, "");
    for (const p of b.places.filter((x) => x.day_id === d.id).sort((x, y) => x.position - y.position)) {
      const at = toLocal(p.start_time, zone)?.slice(11);
      out.push(`- ${at ? `${at} ` : ""}**${p.name}**${p.address ? ` — ${p.address}` : ""}${p.notes ? `\n  ${p.notes}` : ""}`);
    }
    out.push("");
  }
  const unscheduled = b.places.filter((p) => !p.day_id);
  if (unscheduled.length) out.push("## Unscheduled", "", ...unscheduled.map((p) => `- ${p.name}`), "");
  if (b.reservations.length) {
    out.push("## Bookings", "");
    for (const r of b.reservations) {
      const { departure } = bookingZones(r, zone);
      const important = meta(r).important_note;
      out.push(`- **${r.title}** (${r.type})${r.start_at ? ` ${toLocal(r.start_at, departure)?.replace("T", " ")} ${departure}` : ""}${r.confirmation_code ? ` · ${r.confirmation_code}` : ""}${important ? ` · ${important}` : ""}`);
    }
    out.push("");
  }
  if (b.checklist.length) out.push("## Checklist", "", ...b.checklist.map((c) => `- [${c.is_checked ? "x" : " "}] ${c.title}`), "");
  return { filename: `${slug}.md`, mime_type: "text/markdown", content: out.join("\n") };
}
