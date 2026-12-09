/** Expenses and their splits, balances, settling up, budget and spending summaries. */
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
  tz,
  when,
  type Handler,
  type Row,
} from "../shared";
import { uploadAll } from "../upload";

export const moneyHandlers: Record<string, Handler> = {
  async expenses_list(ctx, a) {
    const b = await ctx.bundle();
    const payer = a.payer ? memberRef(ctx, b, a.payer) : undefined;
    return b.expenses
      .filter((e) => (!a.category || e.category === a.category) && (!payer || e.paid_by === payer))
      .map((e) => defined({
        id: e.id, title: e.title, amount: e.amount, currency: e.currency, category: e.category, spent_at: e.spent_at,
        payer: memberName(b, e.paid_by, ctx.user.id), split: e.split_mode,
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
      payer: memberName(b, e.paid_by, ctx.user.id),
      shares: sharesFor(e, b.expense_splits).map((s) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })),
      receipts: b.attachments.filter((f) => f.expense_id === e.id).map((f) => fileView(b, f)),
    };
  },
  async expenses_add(ctx, a) {
    const b = await ctx.bundle();
    const paidBy = a.payer ? memberRef(ctx, b, a.payer) : ctx.user.id;
    const ids = a.with ? [...new Set((a.with as string[]).map((ref) => memberRef(ctx, b, ref)))] : b.members.map((m) => String(m.user_id));
    const mode = a.split ?? "equal";
    const amount = round(Number(a.amount));
    const splits = buildSplits(amount, mode, ids, a.values);
    const body = defined({
      title: a.title, amount, currency: (a.currency ?? b.trip.currency).toUpperCase(), category: a.category ?? "other", paid_by: paidBy,
      split_with: ids, split_mode: mode, spent_at: a.date ? when(a.date, b, "date") : new Date().toISOString(), notes: clear(a.notes),
      place_id: a.place ? sharedPlaceRef(b, a.place).id : undefined,
      splits,
    });
    const row = await ctx.write("POST", `${ctx.base(b)}/expenses`, body);
    const receipts = await uploadAll(ctx, b, a.files, { kind: "receipt", expense_id: row.id === "(dry-run)" ? undefined : row.id });
    return defined({ ...row, splits: undefined, payer: memberName(b, paidBy, ctx.user.id), shares: splits.map((s) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })), receipts: receipts.length ? receipts.map((f) => ({ id: f.id, name: f.name })) : undefined });
  },
  async expenses_update(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    const body: Row = defined({
      title: a.title, currency: a.currency?.toUpperCase(), category: a.category, notes: clear(a.notes),
      paid_by: a.payer ? memberRef(ctx, b, a.payer) : undefined,
      spent_at: a.date ? when(a.date, b, "date") : undefined,
      place_id: a.place === undefined ? undefined : a.place === "none" ? null : sharedPlaceRef(b, a.place).id,
    });
    if (a.amount !== undefined || a.split || a.with || a.values) {
      const amount = round(Number(a.amount ?? e.amount));
      const mode = a.split ?? e.split_mode ?? "equal";
      const ids = a.with ? [...new Set((a.with as string[]).map((ref) => memberRef(ctx, b, ref)))] : (Array.isArray(e.split_with) && e.split_with.length ? e.split_with : b.members.map((m) => m.user_id));
      let values = a.values as number[] | undefined;
      if (!values && mode !== "equal" && !a.with && mode === e.split_mode) {
        const stored = b.expense_splits.filter((s) => s.expense_id === e.id);
        if (mode === "exact" && a.amount !== undefined) throw new ApiError(400, "invalid_split", "Send values with the new exact amounts.");
        values = ids.map((id: string) => Number(stored.find((s) => s.user_id === id)?.[mode === "exact" ? "amount" : "weight"] ?? 0));
      }
      Object.assign(body, { amount, split_mode: mode, split_with: ids, splits: buildSplits(amount, mode, ids, mode === "equal" ? undefined : values) });
    }
    return ctx.write("PATCH", `${ctx.base(b)}/expenses/${e.id}`, body);
  },
  async expenses_remove(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    return destructive(ctx, `Delete the expense "${e.title}" (${e.amount} ${e.currency})`, { id: e.id, title: e.title, amount: e.amount, currency: e.currency, payer: memberName(b, e.paid_by, ctx.user.id), spent_at: e.spent_at },
      () => ctx.write("DELETE", `${ctx.base(b)}/expenses/${e.id}`));
  },
  async balances(ctx) {
    const b = await ctx.bundle();
    const net = nets(b);
    return {
      currency: b.trip.currency,
      note: "Positive = is owed money. Amounts are summed as recorded, like the app.",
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
    return { currency: b.trip.currency, budget, spent: summary.total, left: budget === null ? null : round(budget - summary.total), by_category: summary.groups, unconverted: summary.unconverted };
  },
  async budget_set(ctx, a) {
    const b = await ctx.bundle();
    const row = await ctx.write("PATCH", ctx.base(b), { budget: Number(a.amount) === 0 ? null : Number(a.amount) });
    return { budget: row.budget ?? null, currency: b.trip.currency };
  },
  async spend_summary(ctx, a) {
    const b = await ctx.bundle();
    const base = String(b.trip.currency).toUpperCase();
    const currencies = [...new Set(b.expenses.map((e) => String(e.currency).toUpperCase()))];
    const fx = await rates(base, currencies);
    const unconverted: string[] = [];
    const groups = new Map<string, number>();
    let total = 0;
    for (const e of b.expenses) {
      const cur = String(e.currency).toUpperCase();
      let value = Number(e.amount);
      if (cur !== base) {
        const rate = fx?.[cur];
        if (!rate) {
          if (!unconverted.includes(cur)) unconverted.push(cur);
          continue;
        }
        value = value / rate;
      }
      const shares = a.by === "person" ? sharesFor(e, b.expense_splits).map((s) => ({ key: memberName(b, s.user_id, ctx.user.id) ?? "?", part: Number(e.amount) ? s.amount / Number(e.amount) : 0 })) : null;
      if (shares) for (const s of shares) groups.set(s.key, (groups.get(s.key) ?? 0) + value * s.part);
      else {
        const key = a.by === "day" ? (e.spent_at ? localDate(Date.parse(e.spent_at), tz(b)) : "undated") : e.category;
        groups.set(key, (groups.get(key) ?? 0) + value);
      }
      total += value;
    }
    return {
      currency: base,
      by: a.by ?? "category",
      total: round(total),
      groups: [...groups.entries()].map(([key, amount]) => ({ key, amount: round(amount) })).sort((x, y) => (a.by === "day" ? x.key.localeCompare(y.key) : y.amount - x.amount)),
      unconverted: unconverted.length ? unconverted : undefined,
      rates: currencies.length > 1 ? "Frankfurter (ECB reference rates), today" : undefined,
    };
  },
};
