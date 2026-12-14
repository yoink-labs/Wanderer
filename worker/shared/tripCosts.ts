/** The amount on an exchange is the new cash charge. Credits are history,
 * not additional spending. A booking estimate is replaced by its payments. */
type Payment = {
  amount?: number;
  currency?: string;
  reservation_id?: string | null;
  paid_by?: string | null;
  external_payer?: string | null;
  reimbursement?: string;
};
type Booking = { id?: string; currency?: string | null; cost?: number | null };

/** With no explicit split the payer bears the entire cost, as on iOS. */
export function participantsFor(payment: Payment & { split_with?: string[] }): string[] {
  if (Array.isArray(payment.split_with) && payment.split_with.length) return payment.split_with;
  return payment.paid_by ? [payment.paid_by] : [];
}

export function inTripCurrency(amount: number, code: string, base: string, rates: Record<string, number>) {
  if (code === base || !amount) return amount;
  return rates[code] > 0 ? amount / rates[code] : null;
}

export function tripCosts(expenses: Payment[], bookings: Booking[], me: string | null, base: string, rates: Record<string, number> = {}) {
  const linked = new Set(expenses.map(e => e.reservation_id).filter(Boolean));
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
    const amount = convert(e.amount ?? 0, e.currency);
    actual += amount;
    if (me && e.paid_by === me) {
      paid += amount;
      if (e.reimbursement === "pending") pending += amount;
      if (e.reimbursement === "reimbursed") reimbursed += amount;
    } else if (e.external_payer || e.paid_by) others += amount;
    else unknown += amount;
  }
  const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  return {
    trip_total: round(actual + unlinked), actual: round(actual), planned_bookings: round(planned),
    unlinked_bookings: round(unlinked), paid_by_you: round(paid), out_of_pocket: round(paid - reimbursed),
    paid_by_others: round(others), reimbursement_pending: round(pending), reimbursed: round(reimbursed),
    payer_unknown: round(unknown), unconverted: missing.size ? [...missing] : undefined,
  };
}
