import { PLACE_CATEGORIES, PLACE_STATUSES } from "../../cli/lib/catalog.mjs";
import { ApiError, readJson, json } from "./http";
import type { Context, ResourceSpec, on as register, requireTrip as checkTrip } from "./index";

const placeColumns = `places.*, (SELECT json_group_array(tag ORDER BY tag) FROM place_tags
  WHERE place_id = places.id AND trip_id = places.trip_id) AS tags`;
// Indexed lookups share the outer place and trip. Bind the requesting profile first.
const forPlace = "place_id = places.id AND trip_id = places.trip_id";
const voteColumns = `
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
  columns: memberColumns,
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

export function registerSuggestionDiscussion(on: typeof register, requireTrip: typeof checkTrip) {
  const suggestionPath = "/v1/trips/:tripId/places/:placeId";
  const suggestionWhere = "trip_id = ? AND id = ? AND status IN ('suggested','maybe','dismissed')";
  // A member may be removed between the access check and the D1 write.
  const memberSuggestion = `${suggestionWhere} AND EXISTS (
    SELECT 1 FROM trips t LEFT JOIN trip_members m ON m.trip_id = t.id AND m.user_id = ?
    WHERE t.id = places.trip_id AND (t.owner_id = ? OR m.user_id IS NOT NULL)
  )`;
  const suggestionMissing = () => new ApiError(404, "not_found", "Suggestion not found.");

  async function suggestionAccess({ env, user, params }: Context) {
    const access = await requireTrip(env, user.id, params.tripId, "read");
    const keys = [params.tripId, params.placeId];
    if (!await env.DB.prepare(`SELECT id FROM places WHERE ${suggestionWhere}`).bind(...keys).first()) {
      throw suggestionMissing();
    }
    return { keys, access };
  }

  on("PUT", suggestionPath + "/vote", async ctx => {
    const { env, user, request } = ctx;
    const { keys } = await suggestionAccess(ctx);
    const value = (await readJson<{ value?: unknown }>(request))?.value;
    if (value !== 0 && value !== 1 && value !== -1) {
      throw new ApiError(400, "invalid_vote", "Vote must be -1, 0 or 1.");
    }
    const write = value === 0
      ? env.DB.prepare(`DELETE FROM place_votes WHERE trip_id = ? AND place_id = ? AND user_id = ?
          AND EXISTS (SELECT 1 FROM places WHERE ${suggestionWhere})`).bind(...keys, user.id, ...keys)
      : env.DB.prepare(`INSERT INTO place_votes (trip_id, place_id, user_id, value)
          SELECT trip_id, id, ?, ? FROM places WHERE ${memberSuggestion}
          ON CONFLICT(place_id, user_id) DO UPDATE SET value = excluded.value,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE trip_id = excluded.trip_id`)
        .bind(user.id, value, ...keys, user.id, user.id);
    const [, summary] = await env.DB.batch<{ upvotes: number; downvotes: number }>([
      write, env.DB.prepare(`SELECT id AS place_id, ${voteColumns} FROM places WHERE ${memberSuggestion}`)
        .bind(user.id, ...keys, user.id, user.id),
    ]);
    const row = summary.results[0];
    if (!row) throw suggestionMissing();
    return json({ ...row, score: row.upvotes - row.downvotes });
  });

  const commentQuery = `SELECT c.*, p.display_name AS author_name, p.email AS author_email, p.avatar_url AS author_avatar_url
    FROM place_comments c JOIN profiles p ON p.id = c.user_id
    WHERE c.trip_id = ? AND c.place_id = ?`;

  on("GET", suggestionPath + "/comments", async ctx => {
    const { keys } = await suggestionAccess(ctx);
    const rows = await ctx.env.DB.prepare(commentQuery + " ORDER BY c.created_at, c.id").bind(...keys).all();
    return json(rows.results);
  });

  on("POST", suggestionPath + "/comments", async ctx => {
    const { keys } = await suggestionAccess(ctx);
    const raw = (await readJson<{ body?: unknown }>(ctx.request))?.body;
    const body = typeof raw === "string" ? raw.trim() : "";
    if (!body || [...body].length > 2000) throw new ApiError(400, "invalid_comment", "Enter 1 to 2000 characters.");
    const id = crypto.randomUUID();
    const [, rows] = await ctx.env.DB.batch([
      ctx.env.DB.prepare(`INSERT INTO place_comments (id, trip_id, place_id, user_id, body)
        SELECT ?, trip_id, id, ?, ? FROM places WHERE ${memberSuggestion}`)
        .bind(id, ctx.user.id, body, ...keys, ctx.user.id, ctx.user.id),
      ctx.env.DB.prepare(commentQuery + " AND c.id = ?").bind(...keys, id),
    ]);
    if (!rows.results[0]) throw suggestionMissing();
    return json(rows.results[0], 201);
  });

  on("DELETE", suggestionPath + "/comments/:commentId", async ctx => {
    const { keys, access } = await suggestionAccess(ctx);
    const args = [...keys, ctx.params.commentId];
    const where = "trip_id = ? AND place_id = ? AND id = ?";
    const row = await ctx.env.DB.prepare(`SELECT user_id FROM place_comments WHERE ${where}`).bind(...args).first();
    if (!row) throw new ApiError(404, "not_found", "Comment not found.");
    if (row.user_id !== ctx.user.id && access.role !== "owner") {
      throw new ApiError(403, "forbidden", "Only the author or trip owner can delete this comment.");
    }
    const deleted = await ctx.env.DB.prepare(`DELETE FROM place_comments WHERE ${where}
      AND EXISTS (SELECT 1 FROM places WHERE ${suggestionWhere}) RETURNING id`).bind(...args, ...keys).first();
    if (!deleted) throw suggestionMissing();
    return json({ deleted: true });
  });
}
