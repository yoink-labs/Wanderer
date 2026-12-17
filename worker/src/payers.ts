import type { Payer } from "../shared/tripCosts";
import { ApiError, isRecord, normalizeId, optionalText } from "./http";

export function paymentLabel(value: unknown, field: string) {
  const label = optionalText(value, field, 100)?.trim();
  if (label && /(?:\d[ -]*){12}/.test(label)) {
    throw new ApiError(400, "invalid_card", "Use a payment method, card nickname or last four digits only.");
  }
  return label || undefined;
}

/** Shared by REST and CLI (including dry runs). Contributions are exact, not weights. */
export function validatePayers(raw: unknown, total: number, previous?: Payer[] | null): Payer[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 50) {
    throw new ApiError(400, "invalid_payer", "Provide 1–50 payments.");
  }
  const seen = new Set<string>();
  let cents = 0;
  const payers = raw.map(item => {
    if (!isRecord(item) || Object.keys(item).some(key => !["user_id", "external_payer", "payment_method", "amount"].includes(key)) ||
        typeof item.amount !== "number" || !Number.isFinite(item.amount) || item.amount <= 0 ||
        Math.round(item.amount * 100) / 100 !== item.amount) {
      throw new ApiError(400, "invalid_payer", "Each payment needs a positive amount with up to two decimal places.");
    }
    const id = typeof item.user_id === "string" && normalizeId(item.user_id.trim());
    const name = typeof item.external_payer === "string" && item.external_payer.trim();
    if ((!id && !name) || (item.user_id != null && item.external_payer != null) || (name && name.length > 100)) {
      throw new ApiError(400, "invalid_payer", "Choose one member or outside payer per payment.");
    }
    const key = id ? "member/" + id : "outside/" + String(name).toLowerCase();
    if (seen.has(key)) throw new ApiError(400, "invalid_payer", "Combine payments from the same payer.");
    seen.add(key);
    cents += Math.round(item.amount * 100);
    // Older clients echo the payer list without method fields. Match by
    // identity, never position, and let an explicit empty string clear it.
    const method = item.payment_method === undefined
      ? previous?.find(p => id ? p.user_id === id : p.external_payer?.toLowerCase() === String(name).toLowerCase())?.payment_method
      : paymentLabel(item.payment_method, "payment_method");
    return {
      ...(id ? { user_id: id } : { external_payer: String(name) }),
      amount: item.amount,
      ...(method && { payment_method: method }),
    };
  });
  if (cents / 100 !== total) throw new ApiError(400, "invalid_payer", "Payments must add up to the expense amount.");
  return payers;
}

export function partialPayers(
  total: number, paidBy: unknown, outside: unknown, contribution: unknown,
  previous?: Payer[] | null, defaultMember?: unknown,
) {
  // A shorthand edit can reuse the two parties from an earlier shorthand write.
  if (previous?.length === 2 && previous.some(p => p.user_id) && previous.some(p => p.external_payer)) {
    paidBy ??= previous.find(p => p.user_id)?.user_id;
    outside ??= previous.find(p => p.external_payer)?.external_payer;
  }
  if (typeof contribution !== "number") throw new ApiError(400, "invalid_payer", "Enter an outside contribution.");
  return validatePayers([
    { user_id: paidBy ?? defaultMember, amount: Math.round((total - contribution) * 100) / 100 },
    { external_payer: outside, amount: contribution },
  ], total, previous);
}
