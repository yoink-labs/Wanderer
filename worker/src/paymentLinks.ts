import { ApiError, normalizeId } from "./http";

type Row = Record<string, unknown>;
type Target = { id: string; tripId: string };

// Each projection runs against indexed foreign keys, including for the bundle.
export const EXPENSE_COLUMNS = `*, (SELECT json_group_array(reservation_id ORDER BY rowid)
  FROM expense_reservations WHERE expense_id = expenses.id) AS reservation_ids`;
export const RESERVATION_COLUMNS = `*, (SELECT json_group_array(expense_id) FROM (
  SELECT id AS expense_id FROM expenses WHERE reservation_id = reservations.id AND trip_id = reservations.trip_id
  UNION ALL
  SELECT expense_id FROM expense_reservations WHERE reservation_id = reservations.id
)) AS expense_ids`;
export const FILE_EXPENSES = `(SELECT json_group_array(expense_id ORDER BY rowid)
  FROM attachment_expenses WHERE attachment_id = attachments.id) AS expense_ids`;

/** If the primary was deleted, expose the next link to single-link clients. */
export function linkedRow(row: Row, key: "expense_id" | "reservation_id") {
  const field = key + "s";
  const ids: string[] = JSON.parse(String(row[field] ?? "[]"));
  if (row[key]) ids.unshift(String(row[key]));
  return { ...row, [key]: ids[0] ?? null, [field]: ids };
}

export async function linkIds(db: D1Database, tripId: string, table: "expenses" | "reservations", raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 100 || raw.some(id => typeof id !== "string" || !id.trim())) {
    throw new ApiError(400, "invalid_link", "Supply a list of up to 100 IDs.");
  }
  const ids = [...new Set(raw.map((id: string) => normalizeId(id.trim())))];
  if (ids.length) {
    const count = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE trip_id = ?
      AND id IN (SELECT value FROM json_each(?))`).bind(tripId, JSON.stringify(ids)).first<number>("n");
    if (count !== ids.length) throw new ApiError(400, "invalid_link", `Choose shared ${table} on this trip.`);
  }
  return ids;
}

/** Replace all links from an expense or file. The caller writes ids[0] to the base row. */
export function extraLinks(db: D1Database, target: Target, source: "expenses" | "attachments", ids: string[]) {
  const [table, owner, link] = source === "expenses"
    ? ["expense_reservations", "expense_id", "reservation_id"]
    : ["attachment_expenses", "attachment_id", "expense_id"];
  const statements = [db.prepare(`DELETE FROM ${table} WHERE ${owner} IN
    (SELECT id FROM ${source} WHERE id = ? AND trip_id = ?)`).bind(target.id, target.tripId)];
  if (ids.length > 1) {
    statements.push(db.prepare(`INSERT INTO ${table} (${owner}, ${link})
      SELECT s.id, j.value FROM ${source} s, json_each(?) j WHERE s.id = ? AND s.trip_id = ?`)
      .bind(JSON.stringify(ids.slice(1)), target.id, target.tripId));
  }
  return statements;
}

/** Only this booking's links change. Other legs of the same ticket stay linked. */
export async function bookingPayments(db: D1Database, target: Target, raw: unknown) {
  if (raw === undefined) return [];
  const ids = JSON.stringify(await linkIds(db, target.tripId, "expenses", raw));
  return [
    db.prepare(`UPDATE expenses SET reservation_id = NULL WHERE reservation_id = ? AND trip_id = ?
      AND id NOT IN (SELECT value FROM json_each(?))`).bind(target.id, target.tripId, ids),
    db.prepare(`DELETE FROM expense_reservations WHERE reservation_id IN
      (SELECT id FROM reservations WHERE id = ? AND trip_id = ?)
      AND expense_id NOT IN (SELECT value FROM json_each(?))`).bind(target.id, target.tripId, ids),
    db.prepare(`INSERT OR IGNORE INTO expense_reservations (expense_id, reservation_id)
      SELECT e.id, r.id FROM expenses e JOIN reservations r ON r.trip_id = e.trip_id
      WHERE r.id = ? AND r.trip_id = ? AND e.reservation_id IS NOT r.id
      AND e.id IN (SELECT value FROM json_each(?))`).bind(target.id, target.tripId, ids),
  ];
}
