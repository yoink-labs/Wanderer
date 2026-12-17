import { covered, memberAmount, type Payer } from "../shared/tripCosts";
import { EXPENSE_COLUMNS, extraLinks, linkedRow, linkIds } from "./paymentLinks";
import { partialPayers, validatePayers } from "./payers";
import { EXPENSE_CATEGORIES, SPLIT_MODES } from "../../cli/lib/catalog.mjs";
import { ApiError, isRecord, normalizeId, optionalText } from "./http";
import type { Env, ResourceSpec, SideTarget } from "./index";

/** An expense's stored `split_with` (JSON text) as a list; anything else reads as []. */
export function splitWithList(value: unknown): unknown[] {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  return Array.isArray(list) ? list : [];
}

const paymentText = ["external_payer", "card_label", "passenger", "ticket_number", "exchanged_ticket_number", "credit_reference"];

// Expenses carry their splits in the same request; both are written in one batch.
export const expenseSpec: ResourceSpec = {
  table: "expenses",
  columns: EXPENSE_COLUMNS,
  choices: { category: EXPENSE_CATEGORIES, split_mode: SPLIT_MODES, reimbursement: ["none", "pending", "reimbursed"] },
  writable: [
    "title",
    "amount",
    "currency",
    "category", "subcategory",
    "paid_by",
    ...paymentText,
    "reimbursement", "reservation_id", "credit_applied", "credit_issued",
    "split_with",
    "split_mode",
    "spent_at",
    "notes",
    "place_id",
  ],
  required: ["title", "amount"],
  orderBy: "spent_at",
  orderDir: "desc",
  createdBy: "created_by",
  prepare: (values, mode) => {
    for (const key of paymentText) {
      if (values[key] !== undefined) values[key] = optionalText(values[key], key, 100)?.trim() || null;
    }
    if (typeof values.card_label === "string" && /(?:\d[ -]*){12}/.test(values.card_label)) {
      throw new ApiError(400, "invalid_card", "Use a card nickname or last four digits only.");
    }
    for (const key of ["credit_applied", "credit_issued"]) {
      if (!optionalNumber(values[key])) throw new ApiError(400, "invalid_credit", "Credit amounts must be zero or more.");
    }
    if (values.subcategory != null && values.subcategory !== "flights") {
      throw new ApiError(400, "invalid_value", "The supported subcategory is flights.");
    }
    if (values.subcategory === "flights" || values.category === "flights") {
      if (values.category && !["transport", "flights"].includes(String(values.category))) {
        throw new ApiError(400, "invalid_value", "Flights belong to transport.");
      }
      values.category = "transport";
      values.subcategory = "flights";
    } else if (values.category !== undefined) values.subcategory = null;
    // spent_at is NOT NULL: an expense sent without one happened now.
    if (mode === "create" && (values.spent_at === undefined || values.spent_at === null || values.spent_at === "")) {
      values.spent_at = new Date().toISOString();
    }
    if (Array.isArray(values.split_with)) {
      values.split_with = JSON.stringify(values.split_with.map((item) => (typeof item === "string" ? normalizeId(item) : item)));
    }
    if (values.amount !== undefined) {
      const amount = Number(values.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new ApiError(400, "invalid_amount", "The amount must be zero or more.");
      }
      values.amount = amount;
    }
  },
  transform: row => ({
    ...linkedRow(row, "reservation_id"), split_with: splitWithList(row.split_with),
    payers: row.payers ? JSON.parse(String(row.payers)) : null,
  }),
  sideFields: ["splits", "reservation_ids", "payers", "external_payer_amount"],
  async sideStatements(env, target, body, mode, values) {
    const statements: D1PreparedStatement[] = [];
    if (body.reservation_ids !== undefined || body.reservation_id !== undefined) {
      if (body.reservation_ids !== undefined && body.reservation_id !== undefined) {
        throw new ApiError(400, "invalid_link", "Choose reservation_id or reservation_ids.");
      }
      const raw = body.reservation_ids !== undefined ? body.reservation_ids : body.reservation_id === null ? [] : [body.reservation_id];
      const ids = await linkIds(env.DB, target.tripId, "reservations", raw);
      values.reservation_id = ids[0] ?? null;
      if (mode === "update" || ids.length > 1) statements.push(...extraLinks(env.DB, target, "expenses", ids));
    }
    if (["amount", "paid_by", "external_payer", "external_payer_amount", "payers", "reimbursement", "split_with", "splits", "split_mode"]
        .some(key => body[key] !== undefined)) {
      const splits = await preparePayment(env, target, body, values, mode);
      statements.push(...await splitStatements(env, target, splits, mode));
    }
    return statements;
  },
};

type Row = Record<string, unknown>;

async function preparePayment(env: Env, target: SideTarget, body: Row, values: Row, mode: "create" | "update") {
  const stored = mode === "update" ? await env.DB.prepare(
    "SELECT amount, paid_by, external_payer, payers, reimbursement, split_mode, split_with FROM expenses WHERE id = ? AND trip_id = ?",
  ).bind(target.id, target.tripId).first<Row>() : null;
  if (!stored && mode === "update") throw new ApiError(404, "not_found", "That expense was not found.");
  const previous = { ...stored, payers: stored?.payers ? JSON.parse(String(stored.payers)) as Payer[] : null };
  const total = Number(values.amount ?? stored?.amount);
  let payers = previous.payers;
  if (body.payers !== undefined || body.external_payer_amount != null) {
    if (body.payers !== undefined && (values.paid_by || values.external_payer || body.external_payer_amount != null)) {
      throw new ApiError(400, "invalid_payer", "Use payers on its own for multiple payments.");
    }
    payers = body.payers !== undefined ? validatePayers(body.payers, total)
      : partialPayers(total, values.paid_by ?? stored?.paid_by, values.external_payer ?? stored?.external_payer,
          body.external_payer_amount, previous.payers, values.created_by);
    const members = await target.members();
    if (payers.some(p => p.user_id && !members.has(p.user_id))) {
      throw new ApiError(400, "invalid_payer", "Each member paying must be on this trip.");
    }
    values.paid_by = null;
    values.external_payer = null;
    values.payers = JSON.stringify(payers);
  } else if (values.paid_by != null || values.external_payer != null) {
    // Multi-payer expenses already have null legacy columns. Echoing those
    // columns on an unrelated edit must not clear the contributions.
    if (values.external_payer && values.paid_by) throw new ApiError(400, "invalid_payer", "Use payers to record multiple payments.");
    if (values.paid_by != null && !(await target.members()).has(String(values.paid_by))) {
      throw new ApiError(400, "invalid_payer", "Choose a trip member or name an external payer.");
    }
    if (values.external_payer) values.paid_by = null;
    else if (values.paid_by) values.external_payer = null;
    values.payers = payers = null;
  } else if (payers && stored?.amount !== total) {
    throw new ApiError(400, "invalid_payer", "Update the payments with the new amount.");
  }

  const payment = { ...stored, ...values, payers };
  if (covered(payment)) {
    values.split_with = "[]";
    values.split_mode = "equal";
    return [];
  }
  const shared = payers || previous.payers;
  if (body.split_with !== undefined) {
    const members = await target.members();
    if (!Array.isArray(body.split_with) || body.split_with.some(id => typeof id !== "string" || !members.has(normalizeId(id)))) {
      throw new ApiError(400, "invalid_split", "Split costs with trip members only.");
    }
    if (new Set(body.split_with.map(normalizeId)).size !== body.split_with.length) {
      throw new ApiError(400, "invalid_split", "Include each participant only once.");
    }
  }
  const changedMembers = values.split_with !== undefined && values.split_with !== stored?.split_with;
  if (mode === "update" && shared && body.splits === undefined &&
      (memberAmount(previous) !== memberAmount(payment) || changedMembers)) {
    if ((values.split_mode ?? stored?.split_mode) !== "equal") throw new ApiError(400, "invalid_split", "Update the split amounts with the payments.");
    return []; // equal shares are derived from split_with when no stored amounts remain
  }
  if (Array.isArray(body.splits) && body.splits.length) {
    const ids = new Set(body.splits.map(s => typeof s?.user_id === "string" ? normalizeId(s.user_id) : null));
    const listed = splitWithList(values.split_with);
    if (ids.size !== body.splits.length || (values.split_with !== undefined &&
        (listed.length !== ids.size || listed.some(id => typeof id !== "string" || !ids.has(id))))) {
      throw new ApiError(400, "invalid_split", "Include one share per participant.");
    }
    values.split_with ??= JSON.stringify([...ids]);
    if (!shared) return body.splits;
    if (body.splits.some(s => typeof s?.amount !== "number" || Math.round(s.amount * 100) / 100 !== s.amount)) {
      throw new ApiError(400, "invalid_split", "Each share must be an amount with up to two decimal places.");
    }
    const cents = body.splits.reduce((sum, s) => sum + Math.round(s.amount * 100), 0);
    if (cents !== Math.round(memberAmount(payment) * 100)) {
      throw new ApiError(400, "invalid_split", "Split only the amount contributed by trip members, once per person.");
    }
  }
  return body.splits;
}

const optionalNumber = (value: unknown) =>
  value === undefined || value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/** Validates every split before any write, then returns the DELETE + INSERTs for the expense's batch. */
async function splitStatements(
  env: Env,
  expense: SideTarget,
  raw: unknown,
  mode: "create" | "update",
): Promise<D1PreparedStatement[]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ApiError(400, "invalid_splits", '"splits" must be a list of {"user_id", "amount", "weight"}.');
  }
  const splits = raw.map((split, index) => {
    if (!isRecord(split) || typeof split.user_id !== "string" || !split.user_id ||
        !optionalNumber(split.amount) || !optionalNumber(split.weight)) {
      throw new ApiError(400, "invalid_splits", `Split ${index + 1} needs a "user_id" and a finite "amount" of zero or more.`);
    }
    return {
      user_id: normalizeId(split.user_id),
      amount: typeof split.amount === "number" ? split.amount : 0,
      weight: typeof split.weight === "number" ? split.weight : null,
    };
  });
  if (splits.length) {
    const members = await expense.members();
    const stranger = splits.find((split) => !members.has(split.user_id));
    if (stranger) throw new ApiError(400, "invalid_splits", `${stranger.user_id} is not on this trip.`);
  }
  const statements = mode === "update"
    ? [env.DB.prepare("DELETE FROM expense_splits WHERE expense_id = ? AND trip_id = ?").bind(expense.id, expense.tripId)]
    : [];
  for (const split of splits) {
    // Guarded so a PATCH that matched no expense on this trip writes nothing.
    statements.push(
      env.DB.prepare(
        `INSERT INTO expense_splits (id, trip_id, expense_id, user_id, amount, weight)
         SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM expenses WHERE id = ? AND trip_id = ?)
         ON CONFLICT (expense_id, user_id) DO UPDATE SET amount = excluded.amount, weight = excluded.weight`,
      ).bind(crypto.randomUUID(), expense.tripId, expense.id, split.user_id, split.amount, split.weight, expense.id, expense.tripId),
    );
  }
  return statements;
}
