/** Expenses and their splits, balances, settling up, budget and spending summaries. */
import { inTripCurrency, participantsFor, tripCosts } from "../../../shared/tripCosts";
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

function paymentFields(b: Bundle, a: Row) {
  if (a.payer && a.external_payer) throw new ApiError(400, "invalid_payer", "Choose one payer.");
  if (a.external_payer !== undefined && !a.external_payer.trim()) throw new ApiError(400, "invalid_payer", "Name the external payer.");
  return defined({
    external_payer: a.external_payer, card_label: clear(a.card_label), reimbursement: a.reimbursement,
    passenger: clear(a.passenger), ticket_number: clear(a.ticket_number), exchanged_ticket_number: clear(a.exchanged_ticket_number),
    credit_reference: clear(a.credit_reference), credit_applied: a.credit_applied, credit_issued: a.credit_issued,
    reservation_id: a.reservation === undefined ? undefined : a.reservation === "none" ? null : sharedReservationRef(b, a.reservation).id,
  });
}

export const moneyHandlers: Record<string, Handler> = {
  async expenses_list(ctx, a) {
    const b = await ctx.bundle();
    if (a.payer && a.external_payer) throw new ApiError(400, "invalid_payer", "Choose one payer.");
    const payer = a.payer ? memberRef(ctx, b, a.payer) : undefined;
    return b.expenses
      .filter((e) => (!a.category || e.category === a.category) && (!payer || e.paid_by === payer)
        && (!a.external_payer || e.external_payer?.toLowerCase() === a.external_payer.trim().toLowerCase()))
      .map((e) => defined({
        id: e.id, title: e.title, amount: e.amount, currency: e.currency, category: e.category, spent_at: e.spent_at,
        payer: e.external_payer || memberName(b, e.paid_by, ctx.user.id), split: e.external_payer ? undefined : e.split_mode,
        reservation_id: e.reservation_id ?? undefined, passenger: e.passenger ?? undefined, ticket_number: e.ticket_number ?? undefined,
        reimbursement: e.reimbursement !== "none" ? e.reimbursement : undefined,
        with: (Array.isArray(e.split_with) ? e.split_with : []).map((id: string) => memberName(b, id, ctx.user.id)),
        receipts: b.attachments.filter((f) => f.expense_id === e.id).length || undefined,
        place: e.place_id ? b.places.find((p) => p.id === e.place_id)?.name : undefined,
      }));
  },
  async expenses_show(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    return {
      ...e,
      payer: e.external_payer || memberName(b, e.paid_by, ctx.user.id),
      shares: sharesFor(e, b.expense_splits).map((s) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })),
      receipts: b.attachments.filter((f) => f.expense_id === e.id).map((f) => fileView(b, f)),
    };
  },
  async expenses_add(ctx, a) {
    const b = await ctx.bundle();
    const covered = a.external_payer || (a.reimbursement && a.reimbursement !== "none");
    if (covered && (a.split || a.with || a.values)) throw new ApiError(400, "invalid_split", "Covered payments cannot be split.");
    const paidBy = a.external_payer ? null : a.payer ? memberRef(ctx, b, a.payer) : ctx.user.id;
    const ids = covered ? (paidBy ? [paidBy] : []) : a.with ? [...new Set((a.with as string[]).map((ref) => memberRef(ctx, b, ref)))] : b.members.map((m) => String(m.user_id));
    const mode = a.split ?? "equal";
    const amount = round(Number(a.amount));
    const splits = paidBy ? buildSplits(amount, mode, ids, a.values) : [];
    const body = defined({
      ...paymentFields(b, a),
      title: a.title, amount, currency: (a.currency ?? b.trip.currency).toUpperCase(), category: a.category ?? "other", paid_by: paidBy,
      split_with: ids, split_mode: mode, spent_at: a.date ? when(a.date, b, "date") : new Date().toISOString(), notes: clear(a.notes),
      place_id: a.place ? sharedPlaceRef(b, a.place).id : undefined,
      splits,
    });
    const row = await ctx.write("POST", `${ctx.base(b)}/expenses`, body);
    const receipts = await uploadAll(ctx, b, a.files, { kind: "receipt", expense_id: row.id === "(dry-run)" ? undefined : row.id });
    return defined({ ...row, splits: undefined, category: a.category ?? row.category, payer: a.external_payer || memberName(b, paidBy, ctx.user.id), shares: covered ? [] : splits.map((s) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })), receipts: receipts.length ? receipts.map((f) => ({ id: f.id, name: f.name })) : undefined });
  },
  async expenses_update(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    const body: Row = defined({
      ...paymentFields(b, a),
      title: a.title, currency: a.currency?.toUpperCase(), category: a.category, notes: clear(a.notes),
      paid_by: a.payer ? memberRef(ctx, b, a.payer) : undefined,
      spent_at: a.date ? when(a.date, b, "date") : undefined,
      place_id: a.place === undefined ? undefined : a.place === "none" ? null : sharedPlaceRef(b, a.place).id,
    });
    const external = a.external_payer || (!a.payer && e.external_payer);
    const covered = external || (a.reimbursement ?? e.reimbursement ?? "none") !== "none";
    if (covered && (a.split || a.with || a.values)) throw new ApiError(400, "invalid_split", "Covered payments cannot be split.");
    if (covered) {
      const amount = round(Number(a.amount ?? e.amount));
      const payer = body.paid_by ?? e.paid_by;
      const ids = external || !payer ? [] : [payer];
      Object.assign(body, { amount, split_mode: "equal", split_with: ids, splits: ids.length ? buildSplits(amount, "equal", ids) : [] });
    } else if (a.amount !== undefined || a.split || a.with || a.values || (a.payer && e.external_payer)) {
      const amount = round(Number(a.amount ?? e.amount));
      const mode = a.split ?? e.split_mode ?? "equal";
      const participants = participantsFor({ ...e, ...body });
      const ids = a.with ? [...new Set((a.with as string[]).map((ref) => memberRef(ctx, b, ref)))]
        : participants.length ? participants : b.members.map(m => m.user_id);
      let values = a.values as number[] | undefined;
      if (!values && mode !== "equal" && !a.with && mode === e.split_mode) {
        const stored = b.expense_splits.filter((s) => s.expense_id === e.id);
        if (mode === "exact" && a.amount !== undefined) throw new ApiError(400, "invalid_split", "Send values with the new exact amounts.");
        values = ids.map((id: string) => Number(stored.find((s) => s.user_id === id)?.[mode === "exact" ? "amount" : "weight"] ?? 0));
      }
      Object.assign(body, { amount, split_mode: mode, split_with: ids, splits: buildSplits(amount, mode, ids, mode === "equal" ? undefined : values) });
    }
    const row = await ctx.write("PATCH", `${ctx.base(b)}/expenses/${e.id}`, body);
    return { ...row, category: row.subcategory || row.category };
  },
  async expenses_remove(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    return destructive(ctx, `Delete the expense "${e.title}" (${e.amount} ${e.currency})`, { id: e.id, title: e.title, amount: e.amount, currency: e.currency, payer: e.external_payer || memberName(b, e.paid_by, ctx.user.id), spent_at: e.spent_at },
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
    for (const e of b.expenses) {
      const value = inTripCurrency(Number(e.amount), String(e.currency || base).toUpperCase(), base, fx ?? {});
      if (value === null) continue;
      const shares = a.by === "person" ? sharesFor(e, b.expense_splits).map((s) => ({ key: memberName(b, s.user_id, ctx.user.id) ?? "?", part: Number(e.amount) ? s.amount / Number(e.amount) : 0 })) : null;
      if (shares?.length) for (const s of shares) groups.set(s.key, (groups.get(s.key) ?? 0) + value * s.part);
      else {
        const key = a.by === "payer" || a.by === "person" ? e.external_payer || memberName(b, e.paid_by, ctx.user.id) || "Unknown"
          : a.by === "day" ? paymentDay(e.spent_at, tz(b)) : e.category;
        groups.set(key, (groups.get(key) ?? 0) + value);
      }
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
