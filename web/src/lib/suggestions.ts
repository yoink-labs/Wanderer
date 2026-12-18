import type { Bundle, Place, PlaceCategory, PlaceInput, PlaceStatus } from "../types";

export function topVoted(a: Place, b: Place) {
  return (b.score ?? 0) - (a.score ?? 0) || (b.upvotes ?? 0) - (a.upvotes ?? 0) || a.position - b.position;
}

export function normalizeTags(input: string[]) {
  const tags = [...new Set(input.map(tag => tag.trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 20 || tags.some(tag => tag.length > 64)) {
    throw new Error("Use up to 20 tags, each at most 64 characters.");
  }
  return tags;
}

export interface SuggestionFilters {
  status: "suggested" | "maybe" | "dismissed";
  category: PlaceCategory | null;
  tags: string[];
  all: boolean;
  query: string;
}

export const initialFilters: SuggestionFilters = {
  status: "suggested", category: null, tags: [], all: false, query: "",
};

// Use only an explicit Commons file attached to the selected OpenStreetMap feature.
export function suggestionPhoto(extra?: Record<string, string>): Partial<PlaceInput> {
  const file = extra?.wikimedia_commons?.match(/^File:([^/]+\.(?:jpe?g|png|webp))$/i)?.[1];
  if (!file) return {};
  const name = encodeURIComponent(file);
  return {
    photo_url: "https://commons.wikimedia.org/wiki/Special:FilePath/" + name + "?width=500",
    photo_credit: "Wikimedia Commons",
    photo_source_url: "https://commons.wikimedia.org/wiki/File:" + name,
  };
}

export function suggestionFilters(places: Place[], status: PlaceStatus, category: PlaceCategory | null, tags: string[], all: boolean, query = "") {
  const pool = places.filter(p => p.status === status);
  const categories = [...new Set(pool.map(p => p.category))].sort();
  const counts = new Map<string, number>();
  for (const place of pool) {
    for (const tag of place.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const needle = query.trim().toLowerCase();
  const matches = pool.filter(p =>
    (!needle || [p.name, p.address, p.notes, p.recommended_by, p.source, ...(p.tags ?? [])]
      .some(text => text?.toLowerCase().includes(needle))) && (!category || category === p.category) &&
    (!tags.length || tags[all ? "every" : "some"](tag => p.tags?.includes(tag))));
  return { categories, counts, matches };
}

// Match shared recommendations only. Private stops belong to one member.
export function newSuggestions(bundle: Bundle, inputs: PlaceInput[]): PlaceInput[] {
  const suggestions = bundle.suggestions ?? [];
  const names = new Set([...bundle.places, ...suggestions].map(p => p.name.trim().toLowerCase()));
  let position = suggestions.reduce((max, p) => Math.max(max, p.position), -1) + 1;
  const rows: PlaceInput[] = [];
  for (const input of inputs) {
    const name = input.name.trim();
    const key = name.toLowerCase();
    if (!name) throw new Error("A suggestion needs a name.");
    if (names.has(key)) continue;
    names.add(key);
    rows.push({ ...input, name, position: position++, status: "suggested", day_id: null, start_time: null, end_time: null });
  }
  return rows;
}
