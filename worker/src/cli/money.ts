/**
 * Money maths for the tools, with the same rules as the web app's
 * lib/money.ts: equal shares to the cent, largest-remainder rounding for
 * weighted splits, net balances and the fewest payments that settle them.
 */
import { covered, memberAmount, participantsFor, payersFor } from "../../shared/tripCosts";
import { ApiError } from "../http";
import type { Bundle, Row } from "./shared";

export const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

function equalShares(amount: number, ids: string[]) {
  if (!ids.length) return [];
  const cents = Math.round(amount * 100);
  const base = Math.floor(cents / ids.length);
  const remainder = cents - base * ids.length;
  return ids.map((user_id, index) => ({ user_id, amount: (base + (index < remainder ? 1 : 0)) / 100 }));
}

export function sharesFor(expense: Row, splits: Row[]) {
  if (covered(expense)) return [];
  const stored = splits.filter((s) => s.expense_id === expense.id);
  if (stored.length && stored.some((s) => s.amount > 0)) return stored.map((s) => ({ user_id: s.user_id, amount: s.amount }));
  if (!expense.split_with?.length && expense.payers) return payersFor(expense).flatMap(p => p.user_id ? [{ user_id: p.user_id, amount: p.amount }] : []);
  return equalShares(memberAmount(expense), participantsFor(expense));
}

export function nets(b: Bundle) {
  const net = new Map<string, number>(b.members.map((m) => [m.user_id, 0]));
  for (const e of b.expenses) {
    if (e.currency !== b.trip.currency || covered(e)) continue;
    for (const p of payersFor(e)) {
      if (p.user_id) net.set(p.user_id, (net.get(p.user_id) ?? 0) + p.amount);
    }
    for (const s of sharesFor(e, b.expense_splits)) net.set(s.user_id, (net.get(s.user_id) ?? 0) - s.amount);
  }
  for (const s of b.settlements) {
    if (s.currency !== b.trip.currency) continue;
    net.set(s.from_user, (net.get(s.from_user) ?? 0) + Number(s.amount));
    net.set(s.to_user, (net.get(s.to_user) ?? 0) - Number(s.amount));
  }
  return [...net.entries()].map(([user_id, value]) => ({ user_id, net: round(value) }));
}

export function simplify(list: { user_id: string; net: number }[]) {
  const debtors = list.filter((n) => n.net < -0.005).map((n) => ({ id: n.user_id, amount: -n.net })).sort((x, y) => y.amount - x.amount);
  const creditors = list.filter((n) => n.net > 0.005).map((n) => ({ id: n.user_id, amount: n.net })).sort((x, y) => y.amount - x.amount);
  const payments: { from: string; to: string; amount: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amount = round(Math.min(debtors[i].amount, creditors[j].amount));
    if (amount > 0.005) payments.push({ from: debtors[i].id, to: creditors[j].id, amount });
    debtors[i].amount = round(debtors[i].amount - amount);
    creditors[j].amount = round(creditors[j].amount - amount);
    if (debtors[i].amount <= 0.005) i += 1;
    if (creditors[j].amount <= 0.005) j += 1;
  }
  return payments;
}

/** Splits for an expense body: [{user_id, amount, weight}]. */
export function buildSplits(amount: number, mode: string, ids: string[], values?: number[]) {
  if (!ids.length) throw new ApiError(400, "invalid_split", "Split with at least one member.");
  if (mode === "equal") {
    if (values) throw new ApiError(400, "invalid_split", "An equal split takes no values.");
    return equalShares(amount, ids).map((s) => ({ ...s, weight: null }));
  }
  if (!values || values.length !== ids.length) {
    throw new ApiError(400, "invalid_split", `Send one value per member in "with" (${ids.length}).`);
  }
  if (mode === "exact") {
    const total = round(values.reduce((sum, v) => sum + v, 0));
    if (Math.abs(total - amount) > 0.005) throw new ApiError(400, "invalid_split", `Exact amounts add up to ${total}, not ${amount}.`);
    return ids.map((user_id, i) => ({ user_id, amount: round(values[i]), weight: null }));
  }
  const totalWeight = values.reduce((sum, v) => sum + v, 0);
  if (mode === "percent" && Math.abs(totalWeight - 100) > 0.01) throw new ApiError(400, "invalid_split", "Percentages must add up to 100.");
  if (totalWeight <= 0) throw new ApiError(400, "invalid_split", "Weights must add up to more than zero.");
  // Largest-remainder rounding to the cent so shares add up exactly.
  const cents = Math.round(amount * 100);
  const raw = values.map((v) => (cents * v) / totalWeight);
  const floors = raw.map(Math.floor);
  let left = cents - floors.reduce((s, v) => s + v, 0);
  const order = raw.map((v, i) => ({ i, r: v - Math.floor(v) })).sort((x, y) => y.r - x.r);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += 1;
    left -= 1;
  }
  return ids.map((user_id, i) => ({ user_id, amount: floors[i] / 100, weight: values[i] }));
}

export async function rates(base: string, currencies: string[]): Promise<Record<string, number> | null> {
  const wanted = currencies.filter((c) => c !== base);
  if (!wanted.length) return {};
  try {
    const response = await fetch(`https://api.frankfurter.app/latest?from=${encodeURIComponent(base)}&to=${wanted.map(encodeURIComponent).join(",")}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { rates?: Record<string, number> };
    return body.rates ?? null;
  } catch {
    return null;
  }
}
