import type { Bundle, Place, PlaceCategory, PlaceInput, PlaceStatus } from "../types";

export function normalizeTags(input: string[]) {
  const tags = [...new Set(input.map(tag => tag.trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 20 || tags.some(tag => tag.length > 64)) {
    throw new Error("Use up to 20 tags, each at most 64 characters.");
  }
  return tags;
}

export function suggestionFilters(places: Place[], status: PlaceStatus, category: PlaceCategory | null, tags: string[], all: boolean) {
  const pool = places.filter(p => p.status === status);
  const categories = [...new Set(pool.map(p => p.category))].sort();
  const counts = new Map<string, number>();
  for (const place of pool) {
    for (const tag of place.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const matches = pool.filter(p => (!category || category === p.category) &&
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
