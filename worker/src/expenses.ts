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

function covered(values: Record<string, unknown>) {
  return (typeof values.external_payer === "string" && values.external_payer.trim() !== "") ||
    values.reimbursement === "pending" || values.reimbursement === "reimbursed";
}

const paymentText = ["external_payer", "card_label", "passenger", "ticket_number", "exchanged_ticket_number", "credit_reference"];

// Expenses carry their splits in the same request; both are written in one batch.
export const expenseSpec: ResourceSpec = {
  table: "expenses",
  choices: { category: EXPENSE_CATEGORIES, split_mode: SPLIT_MODES, reimbursement: ["none", "pending", "reimbursed"] },
  writable: [
    "title",
    "amount",
    "currency",
    "category",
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
    if (values.external_payer && values.paid_by) throw new ApiError(400, "invalid_payer", "Choose one payer.");
    if (values.external_payer) values.paid_by = null;
    else if (values.paid_by) values.external_payer = null;
    if (covered(values)) {
      values.split_with = [];
      values.split_mode = "equal";
    }
    for (const key of ["credit_applied", "credit_issued"]) {
      if (!optionalNumber(values[key])) throw new ApiError(400, "invalid_credit", "Credit amounts must be zero or more.");
    }
    if (values.category !== undefined) {
      values.subcategory = values.category === "flights" ? "flights" : null;
      if (values.subcategory) values.category = "transport";
    }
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
  async validate(env, target, values) {
    if (values.paid_by != null && !(await target.members()).has(String(values.paid_by))) {
      throw new ApiError(400, "invalid_payer", "Choose a trip member or name an external payer.");
    }
    if (values.reservation_id != null && (typeof values.reservation_id !== "string" ||
        !await env.DB.prepare("SELECT id FROM reservations WHERE id = ? AND trip_id = ?")
          .bind(values.reservation_id, target.tripId).first())) {
      throw new ApiError(400, "invalid_link", "Select a shared booking on this trip.");
    }
  },
  transform: (row) => ({ ...row, split_with: splitWithList(row.split_with) }),
  // `splits` replaces the expense's split rows ([] clears them).
  sideFields: ["splits"],
  sideStatements: splitStatements,
};

const optionalNumber = (value: unknown) =>
  value === undefined || value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/** Validates every split before any write, then returns the DELETE + INSERTs for the expense's batch. */
async function splitStatements(
  env: Env,
  expense: SideTarget,
  body: Record<string, unknown>,
  mode: "create" | "update",
): Promise<D1PreparedStatement[]> {
  if (covered(body)) {
    body = { ...body, splits: [] };
  }
  if (body.splits === undefined) return [];
  if (!Array.isArray(body.splits)) {
    throw new ApiError(400, "invalid_splits", '"splits" must be a list of {"user_id", "amount", "weight"}.');
  }
  const splits = body.splits.map((split, index) => {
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
