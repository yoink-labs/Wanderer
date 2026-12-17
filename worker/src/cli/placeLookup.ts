import { ApiError } from "../http";
import type { Ctx } from "./operations";
import { allPlaces, defined, type Bundle, type Row } from "./shared";

function destinations(b: Bundle): string[] {
  return String(b.trip.destination ?? "").replace(/\([^)]*\)/g, " ")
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
  if (!pins.length) {
    const tokens = parts.map(part => part.toLowerCase().split(",").map(s => s.trim()).filter(Boolean));
    return (r: Row) => {
      if (!tokens.length) return 1;
      // Match whole components, so "California Pizza Kitchen" isn't a California pin.
      const components = String(r.address ?? "").toLowerCase().split(",").map(s => s.trim());
      if (tokens.some(([city]) => components.includes(city))) return 2;
      return tokens.some(group => group.some(t => components.includes(t))) ? 1 : 0;
    };
  }
  const lat = pins.reduce((sum, p) => sum + p.lat, 0) / pins.length;
  const lng = pins.reduce((sum, p) => sum + p.lng, 0) / pins.length;
  // Local distance approximation in km. Preserve provider ranking inside the radius.
  const longitudeScale = Math.cos(lat * Math.PI / 180);
  return (r: Row) => Number(111.2 * Math.hypot(r.lat - lat, (r.lng - lng) * longitudeScale) <= 150);
}

// One sequential search queue per operation. Leave room for the last upstream
// timeout (8s) and the batch write inside the CLI's 60s request timeout.
export function placeLookup(ctx: Ctx, b: Bundle) {
  const parts = destinations(b);
  const score = locationScore(b, parts);
  const interval = 1150;
  const maxRetries = 3;
  const deadline = Date.now() + 50_000;
  let nextSearch = 0;

  async function pacedSearch(query: string) {
    for (let retry = 0; retry <= maxRetries; retry++) {
      if (Math.max(Date.now(), nextSearch) >= deadline) return;
      const delay = nextSearch - Date.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      nextSearch = Date.now() + interval;
      try {
        return await search(ctx, query);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.code === "invalid_query") return [];
        if (error.code === "search_unavailable") return;
        if (error.code !== "search_busy") throw error;
        nextSearch = Date.now() + interval;
      }
    }
  }

  return async function fill(body: Row, existing?: Row): Promise<boolean> {
    const place = { ...existing, ...body };
    if (ctx.dry || (place.address && place.lat != null && place.lng != null)) return true;

    const name = place.name.trim();
    const address = place.address?.trim();
    // Remove unit details only. Dropping the street number can pin an unrelated block.
    const street = address?.replace(/,?\s+(?:suite |apt\.? |unit |#)[\w-]+(?=,|$)/i, "");
    const queries = new Set([hinted(name, parts[0]), address, street, name]);
    for (const query of queries) {
      if (!query || query.length < 2) continue;
      const results = await pacedSearch(query);
      if (!results) return false;
      const match = results
        .filter(r => Math.abs(r.lat) <= 90 && Math.abs(r.lng) <= 180)
        .sort((a, b) => score(b) - score(a))
        .find(score);
      if (!match) continue;
      if (!place.address && match.address) body.address = match.address.slice(0, 500);
      if (place.lat == null) body.lat = match.lat;
      if (place.lng == null) body.lng = match.lng;
      return true;
    }
    return false;
  };
}
