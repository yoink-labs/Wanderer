/**
 * Reservation metadata rules and `POST /v1/trips/:tripId/reservations/import`:
 * files a batch of bookings read from a confirmation (by the CLI's local
 * parser or by the caller's own assistant). Duplicates are skipped, so
 * importing the same email twice is harmless, and every insert runs in one
 * D1 batch.
 */
import { normalizeFlightNumber } from "./flights";
import { ApiError, isRecord, normalizeId } from "./http";

type Values = Record<string, unknown>;

/**
 * Reservation metadata as stored: JSON text of an object. Clients may send an
 * object or JSON text of one; anything else (a list, a number, text that is
 * not JSON) is a 400, so a bad row can never reach the flight cron.
 */
export function metadataText(value: unknown): string {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
  }
  if (!isRecord(parsed)) {
    throw new ApiError(400, "invalid_metadata", '"metadata" must be a JSON object.');
  }
  return JSON.stringify(parsed);
}

export function parseMetadata(value: unknown): Values {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Keys that make two bookings the same: confirmation code, flight + date, or title + start. */
export function importKey(item: Values): string[] {
  const type = String(item.type ?? "other");
  const metadata = parseMetadata(item.metadata);
  const keys: string[] = [];
  const code = typeof item.confirmation_code === "string" ? item.confirmation_code.trim().toUpperCase() : "";
  if (code) keys.push(`${type}|code|${code}`);
  const flight = typeof metadata.flight_number === "string" ? normalizeFlightNumber(metadata.flight_number) : "";
  const flightDate = typeof metadata.flight_date === "string"
    ? metadata.flight_date
    : typeof item.start_at === "string" ? item.start_at.slice(0, 10) : "";
  if (flight && flightDate) keys.push(`${type}|flight|${flight}|${flightDate}`);
  const title = typeof item.title === "string" ? item.title.trim().toLowerCase() : "";
  const start = typeof item.start_at === "string" ? new Date(item.start_at).getTime() : NaN;
  if (title && Number.isFinite(start)) keys.push(`${type}|title|${title}|${start}`);
  return keys;
}

interface ImportOptions {
  tripId: string;
  userId: string;
  /** Validates one item into writable columns (the reservations resource rules). */
  pick: (item: Values) => Values;
  /** The reservations resource's row -> response shape. */
  transform: (row: Values) => Values;
}

export async function importReservations(env: { DB: D1Database }, body: Values, options: ImportOptions) {
  const { tripId, userId, pick, transform } = options;
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
    throw new ApiError(400, "invalid_items", "Send 1–50 items.");
  }
  let attachmentId: string | null = null;
  if (body.attachment_id !== undefined && body.attachment_id !== null) {
    if (typeof body.attachment_id !== "string") throw new ApiError(400, "invalid_link", '"attachment_id" must be an id.');
    attachmentId = normalizeId(body.attachment_id);
    const found = await env.DB.prepare("SELECT id FROM attachments WHERE id = ? AND trip_id = ?")
      .bind(attachmentId, tripId)
      .first();
    if (!found) throw new ApiError(400, "invalid_link", '"attachment_id" is not part of this trip.');
  }
  const dryRun = body.dry_run === true;

  // Validate everything before writing anything.
  const prepared = body.items.map((item) => {
    if (!isRecord(item)) throw new ApiError(400, "invalid_body", "Each item must be an object.");
    const values = pick(item);
    values.type ??= "other";
    const metadata = values.metadata === undefined ? {} : parseMetadata(values.metadata);
    metadata.source ??= "cli-import";
    if (attachmentId) metadata.source_file ??= attachmentId;
    values.metadata = JSON.stringify(metadata);
    return { item, values };
  });

  const existing = await env.DB.prepare(
    "SELECT id, type, title, confirmation_code, start_at, metadata FROM reservations WHERE trip_id = ?",
  )
    .bind(tripId)
    .all<Values>();
  const seen = new Map<string, string>();
  for (const row of existing.results ?? []) for (const key of importKey(row)) seen.set(key, String(row.id));

  const rows: Values[] = [];
  const skipped: { item: unknown; reason: string; existing_id: string }[] = [];
  for (const { item, values } of prepared) {
    const keys = importKey(values);
    const duplicate = keys.map((key) => seen.get(key)).find(Boolean);
    if (duplicate) {
      skipped.push({ item, reason: "duplicate", existing_id: duplicate });
      continue;
    }
    const row = { id: crypto.randomUUID(), ...values, trip_id: tripId, created_by: userId };
    for (const key of keys) seen.set(key, dryRun ? "(this import)" : String(row.id));
    rows.push(row);
  }

  if (dryRun) {
    const created = rows.map(({ id: _id, created_by: _by, ...row }) => transform(row));
    return { status: 200, body: { created, skipped, dry_run: true } };
  }
  if (rows.length === 0) return { status: 201, body: { created: [], skipped } };

  const statements = rows.map((row) => {
    const keys = Object.keys(row);
    return env.DB.prepare(
      `INSERT INTO reservations (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")}) RETURNING *`,
    ).bind(...keys.map((key) => row[key] ?? null));
  });
  // A confirmation file belongs with the first booking it produced.
  if (attachmentId) {
    statements.push(
      env.DB.prepare(
        `UPDATE attachments SET reservation_id = COALESCE(reservation_id, ?),
                kind = CASE WHEN kind = 'document' THEN 'confirmation' ELSE kind END
          WHERE id = ? AND trip_id = ?`,
      ).bind(rows[0].id, attachmentId, tripId),
    );
  }
  const results = await env.DB.batch<Values>(statements);
  const created = results.slice(0, rows.length).map((result) => transform(result.results[0]));
  return { status: 201, body: { created, skipped } };
}
