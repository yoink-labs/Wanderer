/**
 * Trip files: which booking, stop or expense a file belongs to, its kind and
 * note, and how upload headers and storage keys are read and made safe.
 */
import { ATTACHMENT_KINDS } from "../../cli/lib/catalog.mjs";
import { FILE_EXPENSES, linkIds } from "./paymentLinks";
import { ApiError, normalizeId } from "./http";

export const ATTACHMENT_COLUMNS =
  `id, trip_id, reservation_id, place_id, expense_id, kind, note, name, storage_path, mime_type, size_bytes, created_by, created_at, ${FILE_EXPENSES}`;

const LINKS: Record<string, string> = {
  reservation_id: "reservations",
  place_id: "places",
  expense_id: "expenses",
};

const NOTE_LIMIT = 2000;

/** Checks link targets belong to the same trip (one query for all of them). null/"" clears a link. */
export async function attachmentLinks(
  env: { DB: D1Database },
  tripId: string,
  input: Record<string, unknown>,
) {
  const values: Record<string, unknown> = {};
  const checks: { field: string; table: string; id: string }[] = [];
  for (const [field, table] of Object.entries(LINKS)) {
    const raw = input[field];
    if (raw === undefined) continue;
    if (raw === null || raw === "") {
      values[field] = null;
      continue;
    }
    if (typeof raw !== "string") throw new ApiError(400, "invalid_link", `"${field}" must be an id.`);
    checks.push({ field, table, id: normalizeId(raw.trim()) });
  }
  if (checks.length) {
    const found = await env.DB.prepare(
      checks.map(({ table }) => `SELECT ? AS field FROM ${table} WHERE id = ? AND trip_id = ?`).join(" UNION ALL "),
    )
      .bind(...checks.flatMap(({ field, id }) => [field, id, tripId]))
      .all<{ field: string }>();
    const ok = new Set((found.results ?? []).map((row) => row.field));
    for (const { field, id } of checks) {
      if (!ok.has(field)) throw new ApiError(400, "invalid_link", `"${field}" is not part of this trip.`);
      values[field] = id;
    }
  }
  if (input.kind !== undefined) {
    if (typeof input.kind !== "string" || !ATTACHMENT_KINDS.includes(input.kind)) {
      throw new ApiError(400, "invalid_value", `"kind" must be one of: ${ATTACHMENT_KINDS.join(", ")}.`);
    }
    values.kind = input.kind;
  }
  if (input.note !== undefined) {
    if (input.note !== null && (typeof input.note !== "string" || input.note.length > NOTE_LIMIT)) {
      throw new ApiError(400, "invalid_note", `A note is text up to ${NOTE_LIMIT} characters.`);
    }
    values.note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : null;
  }
  let expenseIds: string[] | undefined;
  if (input.expense_ids !== undefined) {
    if (input.expense_id !== undefined) throw new ApiError(400, "invalid_link", "Use expense or expense_ids separately.");
    expenseIds = await linkIds(env.DB, tripId, "expenses", input.expense_ids);
    values.expense_id = expenseIds[0] ?? null;
  } else if (input.expense_id !== undefined) {
    expenseIds = values.expense_id ? [String(values.expense_id)] : [];
  }
  return { values, expenseIds };
}

/** A trimmed header value, or undefined when absent or blank. */
export function headerText(request: Request, name: string): string | undefined {
  return request.headers.get(name)?.trim() || undefined;
}

/**
 * `x-note` is UTF-8 percent-encoded (encodeURIComponent). A value that is not
 * valid percent-encoding is taken as plain text, as older clients sent ASCII.
 */
export function decodeNote(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The file-name part of a storage key: no path separators, no control
 * characters and no "..", so the media route's traversal guard never has to
 * reject a real file. The display name is stored separately, unchanged.
 */
export function storageName(fileName: string): string {
  return (
    fileName
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .replace(/[\\/]/g, "-")
      .replace(/\.{2,}/g, ".")
      .slice(0, 180) || "file"
  );
}
