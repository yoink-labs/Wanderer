/** Expenses and their splits, balances, settling up, budget and spending summaries. */
import { asPaid, covered, expenseIds, inTripCurrency, memberAmount, participantsFor, payersFor, tripCosts } from "../../../shared/tripCosts";
import { partialPayers, validatePayers } from "../../payers";
import type { Ctx } from "../operations";
import { ApiError } from "../../http";
import { localDate } from "../../time";
import { buildSplits, nets, rates, round, sharesFor, simplify } from "../money";
import {
  clear,
  defined,
  destructive,
  expenseRef,
  fileView,
  memberName,
  memberRef,
  sharedPlaceRef,
  sharedReservationRef,
  type Bundle,
  tz,
  when,
  type Handler,
  type Row,
} from "../shared";
import { uploadAll } from "../upload";

function paymentDay(value: string | undefined, zone: string) {
  if (!value) return "undated";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? localDate(instant, zone) : "undated";
}

function payerLabel(ctx: Ctx, b: Bundle, e: Row) {
  const parts = payersFor(e);
  return parts.map(p => {
    const name = p.external_payer || memberName(b, p.user_id, ctx.user.id) || "Unknown";
    return parts.length > 1 ? `${name} (${p.amount.toFixed(2)} ${e.currency ?? b.trip.currency})` : name;
  }).join(" + ");
}

function payerFields(ctx: Ctx, b: Bundle, a: Row, amount: number, e?: Row): Row {
  if (a.payers) {
    if (a.payer || a.external_payer || a.external_payer_amount !== undefined) {
      throw new ApiError(400, "invalid_payer", "Use payers on its own for multiple payments.");
    }
    const payers = a.payers.map((p: Row) => p.payer
      ? { user_id: memberRef(ctx, b, p.payer), payment_method: p.payment_method, amount: p.amount } : p);
    validatePayers(payers, amount);
    return { payers }; // Forward explicit clears to REST.
  }
  const payer = a.payer ? memberRef(ctx, b, a.payer) : undefined;
  if (a.external_payer_amount !== undefined) {
    return { payers: partialPayers(
      amount, payer ?? e?.paid_by, a.external_payer ?? e?.external_payer, a.external_payer_amount, e?.payers, ctx.user.id,
    ) };
  }
  if (a.external_payer) {
    if (payer || !a.external_payer.trim()) throw new ApiError(400, "invalid_payer", "Use payers for multiple payments.");
    return { external_payer: a.external_payer.trim(), paid_by: null };
  }
  if (payer || !e) return { paid_by: payer ?? ctx.user.id, external_payer: null };
  if (e.payers && amount !== e.amount) throw new ApiError(400, "invalid_payer", "Update the payments with the new amount.");
  return {};
}

function expenseBody(ctx: Ctx, b: Bundle, a: Row, e?: Row): Row {
  if (a.reservation && a.reservation_ids) throw new ApiError(400, "invalid_link", "Choose reservation or reservation_ids.");
  const amount = round(Number(a.amount ?? e?.amount));
  const payment = payerFields(ctx, b, a, amount, e);
  const body: Row = defined({
    ...payment,
    title: a.title, amount: a.amount === undefined ? undefined : amount,
    currency: a.currency?.toUpperCase() ?? (e ? undefined : b.trip.currency),
    category: a.category ?? (e || a.subcategory === "flights" ? undefined : "other"),
    subcategory: a.subcategory === "none" ? null : a.subcategory,
    card_label: clear(a.card_label), reimbursement: a.reimbursement,
    passenger: clear(a.passenger), ticket_number: clear(a.ticket_number), exchanged_ticket_number: clear(a.exchanged_ticket_number),
    credit_reference: clear(a.credit_reference), credit_applied: a.credit_applied, credit_issued: a.credit_issued,
    reservation_id: a.reservation === undefined ? undefined : a.reservation === "none" ? null : sharedReservationRef(b, a.reservation).id,
    reservation_ids: a.reservation_ids?.map((ref: string) => sharedReservationRef(b, ref).id),
    notes: clear(a.notes), spent_at: a.date ? when(a.date, b, "date") : e ? undefined : new Date().toISOString(),
    place_id: a.place === undefined ? undefined : a.place === "none" ? null : sharedPlaceRef(b, a.place).id,
  });
  const changedPayers = Object.keys(payment).length > 0;
  const next = { ...(changedPayers ? payment : e), amount, reimbursement: a.reimbursement ?? e?.reimbursement };
  if (covered(next)) {
    if (a.split || a.with || a.values) throw new ApiError(400, "invalid_split", "Covered payments cannot be split.");
    return body; // REST clears any prior group debt atomically
  }
  if (e && !changedPayers && a.amount === undefined && !a.split && !a.with && !a.values && a.reimbursement === undefined) return body;
  if (a.split === "as_paid" || (e && !a.split && !a.with && !a.values && asPaid(e, b.expense_splits))) {
    if (a.with || a.values) throw new ApiError(400, "invalid_split", "As paid uses the contributions directly. Omit with and values.");
    return { ...body, split_mode: "equal", split_with: [], splits: [] };
  }
  const due = memberAmount(next);
  const mode = a.split ?? e?.split_mode ?? "equal";
  const previous = e && !covered(e) ? participantsFor(e, b.expense_splits) : [];
  const ids = a.with ? [...new Set((a.with as string[]).map(ref => memberRef(ctx, b, ref)))]
    : previous.length ? previous : e && covered(e) ? participantsFor(next) : [...b.members, ...b.guests].map(m => String(m.user_id));
  let values = a.values as number[] | undefined;
  if (e && !values && mode !== "equal" && !a.with && mode === e.split_mode) {
    if (mode === "exact" && due !== memberAmount(e)) throw new ApiError(400, "invalid_split", "Send values with the new exact amounts.");
    const stored = b.expense_splits.filter(s => s.expense_id === e.id);
    values = ids.map(id => Number(stored.find(s => s.user_id === id)?.[mode === "exact" ? "amount" : "weight"] ?? 0));
  }
  return { ...body, split_mode: mode, split_with: ids, splits: buildSplits(due, mode, ids, values) };
}

export const moneyHandlers: Record<string, Handler> = {
  async expenses_list(ctx, a) {
    const b = await ctx.bundle();
    const payer = a.payer ? memberRef(ctx, b, a.payer) : undefined;
    return b.expenses
      .filter((e) => (!a.category || e.category === a.category) && (!payer || payersFor(e).some(p => p.user_id === payer))
        && (!a.external_payer || payersFor(e).some(p => p.external_payer?.toLowerCase() === a.external_payer.trim().toLowerCase())))
      .map((e) => defined({
        id: e.id, title: e.title, amount: e.amount, currency: e.currency, category: e.category, spent_at: e.spent_at,
        payer: payerLabel(ctx, b, e), split: covered(e) ? undefined : asPaid(e, b.expense_splits) ? "as_paid" : e.split_mode,
        payers: e.payers ?? undefined, subcategory: e.subcategory ?? undefined, reservation_ids: e.reservation_ids,
        reservation_id: e.reservation_id ?? undefined, passenger: e.passenger ?? undefined, ticket_number: e.ticket_number ?? undefined,
        reimbursement: e.reimbursement !== "none" ? e.reimbursement : undefined,
        with: covered(e) || asPaid(e, b.expense_splits) ? [] : participantsFor(e, b.expense_splits).map(id => memberName(b, id, ctx.user.id)),
        receipts: b.attachments.filter((f) => expenseIds(f).includes(e.id)).length || undefined,
        place: e.place_id ? b.places.find((p) => p.id === e.place_id)?.name : undefined,
      }));
  },
  async expenses_show(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    return {
      ...e,
      payer: payerLabel(ctx, b, e),
      shares: sharesFor(e, b.expense_splits).map((s) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })),
      receipts: b.attachments.filter((f) => expenseIds(f).includes(e.id)).map((f) => fileView(b, f)),
    };
  },
  async expenses_add(ctx, a) {
    const b = await ctx.bundle();
    const body = expenseBody(ctx, b, a);
    const row = await ctx.write("POST", `${ctx.base(b)}/expenses`, body);
    const receipts = await uploadAll(ctx, b, a.files, { kind: "receipt", expense_id: row.id === "(dry-run)" ? undefined : row.id });
    return defined({
      ...row, splits: undefined, category: row.subcategory || row.category, payer: payerLabel(ctx, b, row),
      shares: (body.splits ?? []).map((s: Row) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })),
      receipts: receipts.length ? receipts.map(f => ({ id: f.id, name: f.name })) : undefined,
    });
  },
  async expenses_update(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    const row = await ctx.write("PATCH", `${ctx.base(b)}/expenses/${e.id}`, expenseBody(ctx, b, a, e));
    return { ...row, category: row.subcategory || row.category };
  },
  async expenses_remove(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    return destructive(ctx, `Delete the expense "${e.title}" (${e.amount} ${e.currency})`, { id: e.id, title: e.title, amount: e.amount, currency: e.currency, payer: payerLabel(ctx, b, e), spent_at: e.spent_at },
      () => ctx.write("DELETE", `${ctx.base(b)}/expenses/${e.id}`));
  },
  async balances(ctx) {
    const b = await ctx.bundle();
    const net = nets(b);
    return {
      currency: b.trip.currency,
      note: "Positive balances are owed money. Only payments and settlements in the trip currency are included.",
      balances: net.map((n) => ({ ...n, name: memberName(b, n.user_id, ctx.user.id) })),
      payments: simplify(net).map((p) => ({ ...p, from_name: memberName(b, p.from, ctx.user.id), to_name: memberName(b, p.to, ctx.user.id) })),
    };
  },
  async settle_up(ctx, a) {
    const b = await ctx.bundle();
    const from = memberRef(ctx, b, a.from);
    const to = memberRef(ctx, b, a.to);
    if (from === to) throw new ApiError(400, "invalid_settlement", "Pick two different people.");
    return ctx.write("POST", `${ctx.base(b)}/settlements`, defined({
      from_user: from, to_user: to, amount: round(Number(a.amount)), currency: (a.currency ?? b.trip.currency).toUpperCase(),
      settled_at: a.date ? when(a.date, b, "date") : new Date().toISOString(), note: a.note,
    }));
  },
  async settlements_list(ctx) {
    const b = await ctx.bundle();
    return b.settlements.map((s) => ({ ...s, from_name: memberName(b, s.from_user, ctx.user.id), to_name: memberName(b, s.to_user, ctx.user.id) }));
  },
  async budget_show(ctx) {
    const summary = (await moneyHandlers.spend_summary(ctx, { trip: ctx.a.trip, by: "category" })) as Row;
    const b = await ctx.bundle();
    const budget = b.trip.budget ?? null;
    const { total, groups, by, ...costs } = summary;
    return {
      ...costs, budget, spent: total, by_category: groups,
      left: budget === null ? null : round(budget - total),
      left_after_planned: budget === null ? null : round(budget - costs.trip_total),
    };
  },
  async budget_set(ctx, a) {
    const b = await ctx.bundle();
    const row = await ctx.write("PATCH", ctx.base(b), { budget: Number(a.amount) === 0 ? null : Number(a.amount) });
    return { budget: row.budget ?? null, currency: b.trip.currency };
  },
  async spend_summary(ctx, a) {
    const b = await ctx.bundle();
    const base = String(b.trip.currency).toUpperCase();
    const currencies = [...new Set([...b.expenses, ...b.reservations].map(e => String(e.currency || base).toUpperCase()))];
    const fx = await rates(base, currencies);
    const costs = tripCosts(b.expenses, b.reservations, ctx.user.id, base, fx ?? {});
    const groups = new Map<string, number>();
    const labels = new Map<string, string>();
    const usedLabels = new Set<string>();
    for (const e of b.expenses) {
      const value = inTripCurrency(Number(e.amount), String(e.currency || base).toUpperCase(), base, fx ?? {});
      if (value === null) continue;
      const add = (key: string, amount: number) => groups.set(key, (groups.get(key) ?? 0) + amount);
      if (a.by === "person" || a.by === "payer") {
        const shares = a.by === "person" ? sharesFor(e, b.expense_splits) : [];
        const parts = payersFor(e);
        const contributions = shares.length ? [...shares, ...parts.filter(p => p.external_payer)] : parts;
        for (const part of contributions) {
          const outside = "external_payer" in part && part.external_payer;
          const id = outside ? "outside/" + outside.toLowerCase() : "member/" + part.user_id;
          if (!labels.has(id)) {
            const name = outside || memberName(b, part.user_id, ctx.user.id) || "Unknown";
            let label = name;
            for (let n = 2; usedLabels.has(label); n++) label = `${name} (${n})`;
            usedLabels.add(label);
            labels.set(id, label);
          }
          add(labels.get(id)!, e.amount ? value * part.amount / e.amount : 0);
        }
      } else add(a.by === "day" ? paymentDay(e.spent_at, tz(b)) : e.category, value);
    }
    return {
      currency: base,
      by: a.by ?? "category",
      total: costs.actual,
      groups: [...groups.entries()].map(([key, amount]) => ({ key, amount: round(amount) })).sort((x, y) => (a.by === "day" ? x.key.localeCompare(y.key) : y.amount - x.amount)),
      ...costs,
      rates: currencies.length > 1 ? "Frankfurter (ECB reference rates), today" : undefined,
    };
  },
};
