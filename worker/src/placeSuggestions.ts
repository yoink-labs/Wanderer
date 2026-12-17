import { PLACE_CATEGORIES, PLACE_STATUSES } from "../../cli/lib/catalog.mjs";
import { ApiError } from "./http";
import type { ResourceSpec } from "./index";

export const placeColumns = `places.*, (SELECT json_group_array(tag ORDER BY tag) FROM place_tags
  WHERE place_id = places.id AND trip_id = places.trip_id) AS tags`;
// Indexed lookups share the outer place and trip. Bind the requesting profile first.
const forPlace = "place_id = places.id AND trip_id = places.trip_id";
export const voteColumns = `
  (SELECT count(*) FROM place_votes WHERE ${forPlace} AND value = 1) AS upvotes,
  (SELECT count(*) FROM place_votes WHERE ${forPlace} AND value = -1) AS downvotes,
  COALESCE((SELECT value FROM place_votes WHERE ${forPlace} AND user_id = ?), 0) AS my_vote`;
export const memberColumns = `${placeColumns}, ${voteColumns},
  (SELECT count(*) FROM place_comments WHERE ${forPlace}) AS comment_count`;

export function withTags(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, ...(row.upvotes == null ? {} : { score: Number(row.upvotes) - Number(row.downvotes) }), tags: JSON.parse(String(row.tags)) as string[] };
}

export function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 20) {
    throw new ApiError(400, "invalid_tags", "Supply an array of up to 20 tags.");
  }
  return [...new Set(input.map(value => {
    if (typeof value !== "string" || !value.trim() || value.trim().toLowerCase().length > 64) {
      throw new ApiError(400, "invalid_tags", "Each tag needs 1 to 64 characters.");
    }
    return value.trim().toLowerCase();
  }))];
}

export function placeFilter(params: URLSearchParams) {
  const status = params.get("status") ?? "planned";
  const category = params.get("category");
  const mode = params.get("tags_mode") ?? "any";
  if (![...PLACE_STATUSES, "all"].includes(status) || !["any", "all"].includes(mode)
    || (category !== null && !(PLACE_CATEGORIES as readonly string[]).includes(category))) {
    throw new ApiError(400, "invalid_filter", "Invalid status, category or tags_mode.");
  }
  let sql = "";
  const binds: unknown[] = [];
  if (status !== "all") { sql += " AND status = ?"; binds.push(status); }
  if (category !== null) { sql += " AND category = ?"; binds.push(category); }
  if (params.has("list")) { sql += " AND list_id = ?"; binds.push(params.get("list")!.toLowerCase()); }
  const tags = normalizeTags((params.get("tags") ?? "").split(",").filter(tag => tag.trim()));
  if (tags.length) {
    sql += ` AND (SELECT COUNT(*) FROM place_tags WHERE place_id = places.id
      AND trip_id = places.trip_id AND tag IN (SELECT value FROM json_each(?))) >= ?`;
    binds.push(JSON.stringify(tags), mode === "all" ? tags.length : 1);
  }
  return { sql, binds };
}

// A stale drag or time edit must never implicitly promote a recommendation.
// Use the same predicate for the update and tag writes in its D1 batch.
export function scheduleGuard(values: Record<string, unknown>): string {
  const scheduling = values.day_id !== undefined || values.start_time != null || values.end_time != null;
  return !values.status && scheduling ? " AND status = 'planned'" : "";
}

const placeStatements: ResourceSpec["sideStatements"] = async (env, { id, tripId, links }, body, mode, values) => {
  for (const [key, limit] of Object.entries({ source: 2000, recommended_by: 200 })) {
    const text = values[key];
    if (text != null && (typeof text !== "string" || text.length > limit)) {
      throw new ApiError(400, "invalid_value", `${key} must be text of at most ${limit} characters.`);
    }
  }
  if (values.status && values.status !== "planned") {
    if (values.day_id != null) throw new ApiError(400, "invalid_day", "Only planned places can have a day.");
    values.day_id = null;
    values.start_time = null;
    values.end_time = null;
  } else if (mode === "update" && values.status === "planned" && values.day_id == null) {
    // An explicit promotion without a day saves to Ideas. Preserve scheduled
    // stops if a client merely repeats their existing planned status.
    const savingIdea = values.day_id === null || await env.DB.prepare(
      "SELECT 1 FROM places WHERE id = ? AND trip_id = ? AND status != 'planned'",
    ).bind(id, tripId).first();
    if (savingIdea) {
      values.start_time = null;
      values.end_time = null;
    }
  }
  for (const [key, table] of [["day_id", "trip_days"], ["list_id", "trip_lists"]]) {
    if (values[key] == null) continue;
    const link = `${key}:${values[key]}`;
    if (typeof values[key] === "string" && links?.has(link)) continue;
    if (typeof values[key] !== "string" ||
      !await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ? AND trip_id = ?`).bind(values[key], tripId).first()) {
      throw new ApiError(400, "invalid_link", `${key} must belong to this trip.`);
    }
    links?.add(link);
  }
  if (body.tags === undefined) return [];
  const tags = normalizeTags(body.tags);
  const statements = [];
  const guard = mode === "update" ? scheduleGuard(values) : "";
  if (mode === "update") statements.push(env.DB.prepare(`DELETE FROM place_tags WHERE place_id = ? AND trip_id = ?
    AND EXISTS (SELECT 1 FROM places WHERE id = place_tags.place_id AND trip_id = place_tags.trip_id${guard})`).bind(id, tripId));
  if (tags.length) statements.push(env.DB.prepare(`INSERT INTO place_tags (place_id, trip_id, tag)
    SELECT p.id, p.trip_id, t.value FROM places p, json_each(?) t WHERE p.id = ? AND p.trip_id = ?${guard}`)
    .bind(JSON.stringify(tags), id, tripId));
  return statements;
};

export const placeSpec: ResourceSpec = {
  table: "places",
  choices: { category: PLACE_CATEGORIES, status: PLACE_STATUSES },
  columns: placeColumns,
  transform: withTags,
  sideFields: ["tags"],
  sideStatements: placeStatements,
  writable: [
    "status", "source", "recommended_by",
    "day_id",
    "name",
    "address",
    "lat",
    "lng",
    "category",
    "notes",
    "website",
    "phone",
    "price_level",
    "rating",
    "photo_url",
    "description",
    "opening_hours",
    "photo_credit",
    "photo_source_url",
    "start_time",
    "end_time",
    "position",
    "visited_at",
    "list_id",
  ],
  required: ["name"],
  orderBy: "position",
  createdBy: "created_by",
};
