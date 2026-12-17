import { ApiError } from "../http";
import type { Ctx } from "./operations";
import { allPlaces, defined, type Bundle, type Row } from "./shared";

function withoutParentheses(text: string) {
  return text.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}

function destinations(b: Bundle): string[] {
  return withoutParentheses(String(b.trip.destination ?? ""))
    .split(/[/&;·|]/).map(part => part.trim()).filter(Boolean);
}

function hinted(query: string, hint?: string) {
  return hint && !query.toLowerCase().includes(hint.toLowerCase()) ? `${query}, ${hint}` : query;
}

export async function search(ctx: Ctx, query: string, b?: Bundle) {
  const q = b ? hinted(query, destinations(b)[0]) : query;
  const results = await ctx.get<Row[]>(`/v1/places/search?q=${encodeURIComponent(q.slice(0, 180))}`);
  return (Array.isArray(results) ? results : []).map(r => defined({
    name: r.name || String(r.display_name ?? "").split(",")[0], address: r.display_name,
    lat: Number(r.lat ?? NaN), lng: Number(r.lon ?? NaN), kind: r.type,
  }));
}

function locationScore(b: Bundle, parts: string[]) {
  const pins = [...allPlaces(b), ...b.suggestions].filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  const tokens = new Set(parts.flatMap(part => part.toLowerCase().split(",")).map(t => t.trim()).filter(Boolean));
  const count = pins.length || 1;
  const lat = pins.reduce((sum, p) => sum + p.lat, 0) / count;
  const lng = pins.reduce((sum, p) => sum + p.lng, 0) / count;
  const longitudeScale = Math.cos(lat * Math.PI / 180);
  return (r: Row) => {
    if (pins.length && 111.2 * Math.hypot(r.lat - lat, (r.lng - lng) * longitudeScale) <= 150) return 2;
    if (!pins.length && !tokens.size) return 1;
    // Whole components allow distant stops on multi-city trips without matching venue substrings.
    return String(r.address ?? "").toLowerCase().split(",").some(s => tokens.has(s.trim())) ? 1 : 0;
  };
}

function candidates(place: Row, hint?: string) {
  const name = place.name.trim();
  const simpleName = withoutParentheses(name);
  const queries = [hinted(name, hint)];
  const address = place.address?.trim();
  if (address) queries.push(address);
  if (simpleName && simpleName !== name) queries.push(hinted(simpleName, hint));
  if (address) {
    // Keep house numbers even when removing directions, unit details or a US ZIP.
    const street = address
      .replace(/,?\s+between\s+[^,]+?\s+and\s+[^,]+/i, "")
      .replace(/,?\s+(?:suite |apt\.? |unit |#)[\w-]+(?=,|$)/i, "");
    const noZip = street.replace(/,?\s+\d{5}(?:-\d{4})?$/, "");
    queries.push(street, noZip, noZip.split(",").slice(0, 2).join(","));
  }
  queries.push(name);
  return [...new Set(queries.map(q => q.trim().slice(0, 180)).filter(q => q.length >= 2))];
}

// Give each item one attempt per round before spending time on deeper fallbacks.
// Reserve 8s for the last upstream timeout and 2s for writes inside the CLI's 60s.
export async function lookupPlaces(ctx: Ctx, b: Bundle, items: { body: Row; existing?: Row }[]): Promise<string[]> {
  if (ctx.dry) return [];
  const parts = destinations(b);
  const score = locationScore(b, parts);
  const pending = items.flatMap(({ body, existing }) => {
    const place = { ...existing, ...body };
    if (place.address && place.lat != null && place.lng != null) return [];
    return [{ body, place, queries: candidates(place, parts[0]), retries: 0, matched: false }];
  });
  const queue = [...pending];
  const interval = 1150;
  const deadline = Date.now() + 50_000;
  let nextSearch = 0;
  while (queue.length && Math.max(Date.now(), nextSearch) < deadline) {
    const item = queue.shift()!;
    const { body, place, queries } = item;
    const query = queries[0];
    if (!query) continue;
    const delay = nextSearch - Date.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    if (Date.now() >= deadline) break;
    nextSearch = Date.now() + interval;
    try {
      const results = await search(ctx, query);
      const match = results
        .filter(r => Math.abs(r.lat) <= 90 && Math.abs(r.lng) <= 180)
        .sort((a, b) => score(b) - score(a))
        .find(score);
      if (match) {
        if (!place.address && match.address) body.address = match.address.slice(0, 500);
        if (place.lat == null) body.lat = match.lat;
        if (place.lng == null) body.lng = match.lng;
        item.matched = true;
        continue;
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === "search_busy") {
        nextSearch = Date.now() + interval;
        if (item.retries++ < 3) queue.push(item);
        continue;
      }
      if (error.code === "search_unavailable") continue;
      if (error.code !== "invalid_query") throw error;
    }
    queries.shift();
    item.retries = 0;
    if (queries.length) queue.push(item);
  }
  return pending.filter(item => !item.matched).map(item => item.place.name);
}
