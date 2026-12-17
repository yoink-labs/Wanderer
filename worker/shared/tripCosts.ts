/** The amount on an exchange is the new cash charge. Credits are history,
 * not additional spending. A booking estimate is replaced by its payments. */
export type Payer = { user_id?: string; external_payer?: string; amount: number };

type Payment = {
  payers?: Payer[] | null;
  reservation_ids?: string[];
  amount?: number;
  currency?: string;
  reservation_id?: string | null;
  paid_by?: string | null;
  external_payer?: string | null;
  reimbursement?: string;
};
type Booking = { id?: string; currency?: string | null; cost?: number | null };

export const reservationIds = (e: Payment): string[] =>
  e.reservation_ids ?? (e.reservation_id ? [e.reservation_id] : []);

export const expenseIds = (file: { expense_ids?: string[]; expense_id?: string | null }): string[] =>
  file.expense_ids ?? (file.expense_id ? [file.expense_id] : []);

/** Single-payer records use the original fields, including on cached trips. */
export function payersFor(payment: Payment): Payer[] {
  if (payment.payers?.length) return payment.payers;
  const amount = payment.amount ?? 0;
  if (payment.external_payer) return [{ external_payer: payment.external_payer, amount }];
  return [{ user_id: payment.paid_by ?? undefined, amount }];
}

/** Only the portion funded by the group can become a debt. */
export function memberAmount(payment: Payment): number {
  if (!payment.payers?.length) return payment.external_payer ? 0 : payment.amount ?? 0;
  return payment.payers.reduce((sum, p) => p.user_id ? sum + Math.round(p.amount * 100) : sum, 0) / 100;
}

export function covered(payment: Payment) {
  return !!(payment.reimbursement && payment.reimbursement !== "none") ||
    payersFor(payment).every(p => p.external_payer);
}

/** The wire format uses an empty participant list and no split rows for
 * "as paid". Keep that choice when changing a payment or editing details. */
export function asPaid(payment: Payment & { split_with?: string[]; id?: string }, splits: { expense_id?: string }[]) {
  return !covered(payment) && !payment.split_with?.length && !splits.some(s => s.expense_id === payment.id);
}

/** With no explicit split each member bears their own payment. */
export function participantsFor(payment: Payment & { split_with?: string[] }): string[] {
  if (payment.split_with?.length) return payment.split_with;
  return payersFor(payment).flatMap(p => p.user_id ? [p.user_id] : []);
}

export function inTripCurrency(amount: number, code: string, base: string, rates: Record<string, number>) {
  if (code === base || !amount) return amount;
  return rates[code] > 0 ? amount / rates[code] : null;
}

export function tripCosts(expenses: Payment[], bookings: Booking[], me: string | null, base: string, rates: Record<string, number> = {}) {
  const linked = new Set(expenses.flatMap(reservationIds));
  const missing = new Set<string>();
  function convert(amount: number, currency?: string | null) {
    const code = (currency || base).toUpperCase();
    const converted = inTripCurrency(amount, code, base, rates);
    if (converted === null) missing.add(code);
    return converted ?? 0;
  }
  let actual = 0, planned = 0, unlinked = 0;
  let paid = 0, others = 0, pending = 0, reimbursed = 0, unknown = 0;
  for (const booking of bookings) {
    const cost = convert(booking.cost ?? 0, booking.currency);
    planned += cost;
    if (!booking.id || !linked.has(booking.id)) unlinked += cost;
  }
  for (const e of expenses) {
    actual += convert(e.amount ?? 0, e.currency);
    for (const payer of payersFor(e)) {
      const amount = convert(payer.amount, e.currency);
      if (me && payer.user_id === me) {
        paid += amount;
        if (e.reimbursement === "pending") pending += amount;
        if (e.reimbursement === "reimbursed") reimbursed += amount;
      } else if (payer.external_payer || payer.user_id) others += amount;
      else unknown += amount;
    }
  }
  const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  return {
    trip_total: round(actual + unlinked), actual: round(actual), planned_bookings: round(planned),
    unlinked_bookings: round(unlinked), paid_by_you: round(paid), out_of_pocket: round(paid - reimbursed),
    paid_by_others: round(others), reimbursement_pending: round(pending), reimbursed: round(reimbursed),
    payer_unknown: round(unknown), unconverted: missing.size ? [...missing] : undefined,
  };
}
