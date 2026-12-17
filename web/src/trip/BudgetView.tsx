import { expenseIds, payersFor, reservationIds, tripCosts } from "../../../worker/shared/tripCosts";
import { CheckCircle2, CreditCard, Plus, ReceiptText, ChevronDown, Plane } from "lucide-react";
import { useMemo, useState } from "react";
import { ConfirmDialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { fmtDate } from "../lib/dates";
import { categoryLabels, money, plural, summaryName } from "../lib/format";
import { categoryTotals, formerMemberName, memberNets, roundMoney, sharesForExpense, simplifyDebts } from "../lib/money";
import type { Expense, Reservation } from "../types";
import { LinkedFilesDialog } from "./Attachments";
import { ExpenseDialog } from "./ExpenseDialog";
import type { TripStore } from "./useTripStore";

const CATEGORY_TONE: Record<string, string> = {
  flights: "transport",
  food: "food",
  lodging: "lodging",
  transport: "transport",
  activities: "activities",
  shopping: "shopping",
  other: "other",
};

export function BudgetView({ store }: { store: TripStore }) {
  const { toast } = useToast();
  const [form, setForm] = useState<{ expense?: Expense; booking?: Reservation } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Expense | null>(null);
  const [pendingSettlement, setPendingSettlement] = useState<{ from: string; to: string; amount: number; currency: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [receiptsFor, setReceiptsFor] = useState<Expense | null>(null);
  const bundle = store.bundle;
  const members = bundle?.members ?? [];
  const expenses = bundle?.expenses ?? [];
  const currency = bundle?.trip.currency ?? "USD";
  const { currentUserId } = store;

  const nets = useMemo(
    () => memberNets(expenses.filter(e => e.currency === currency), bundle?.expense_splits ?? [], (bundle?.settlements ?? []).filter(s => s.currency === currency), members),
    [expenses, bundle?.expense_splits, bundle?.settlements, members, currency],
  );
  const debts = useMemo(() => simplifyDebts(nets), [nets]);
  const bookings = bundle?.reservations ?? [];
  const costs = tripCosts(expenses, bookings, currentUserId, currency);
  const linked = new Set(expenses.flatMap(reservationIds));
  const planned = bookings.filter(r => r.cost && !linked.has(r.id));
  const categories = categoryTotals(expenses.filter(e => e.currency === currency));
  const maxCategory = Math.max(1, ...categories.map((category) => category.amount));
  const outstanding = roundMoney(nets.reduce((sum, net) => sum + Math.max(0, net.net), 0));
  const memberById = new Map(members.map((member) => [member.user_id, member]));
  function memberName(id: string): string {
    const member = memberById.get(id);
    return id === currentUserId ? "You" : member ? summaryName(member.display_name, member.email) : formerMemberName(id);
  }

  async function removeExpense() {
    if (!pendingDelete) return;
    setBusy(true);
    try {
      await store.deleteExpense(pendingDelete.id);
      toast("Expense removed", "success");
      setPendingDelete(null);
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't remove this expense.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function recordPayment() {
    if (!pendingSettlement) return;
    setBusy(true);
    try {
      await store.addSettlement({
        from_user: pendingSettlement.from,
        to_user: pendingSettlement.to,
        amount: pendingSettlement.amount,
        currency: pendingSettlement.currency,
        note: "Settled in Wanderer",
      });
      toast("Payment recorded", "success");
      setPendingSettlement(null);
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't record the payment.", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tool-page budget-page">
      <header className="tool-heading">
        <div>
          <p className="context-line">Shared costs</p>
          <h1>Budget</h1>
        </div>
        <button type="button" className="button button--primary" onClick={() => setForm({})} disabled={!store.canWrite}>
          <Plus size={17} /> Add expense
        </button>
      </header>

      <section className="budget-hero">
        <div className="budget-hero__total">
          <span className="context-line">Trip total</span>
          <strong>{money(costs.trip_total, currency)}</strong>
          <span>{money(costs.actual, currency)} spent · {money(costs.unlinked_bookings, currency)} planned</span>
        </div>
        <div className="budget-hero__balance">
          <span className="context-line">Out of pocket</span>
          <strong>{money(costs.out_of_pocket, currency)}</strong>
          <span>{money(costs.paid_by_others, currency)} paid by others</span>
        </div>
        <div className="budget-hero__bars" aria-label="Spending by category">
          {categories.length === 0 ? (
            <p className="quiet-note">No spending recorded yet.</p>
          ) : (
            categories.map((category) => (
              <div className="category-bar" key={category.category}>
                <span className={`category-bar__dot category-bar__dot--${CATEGORY_TONE[category.category] ?? "other"}`} />
                <span className="category-bar__label">{categoryLabels[category.category] ?? category.category}</span>
                <span className="category-bar__track">
                  <span className={`category-bar__fill category-bar__fill--${CATEGORY_TONE[category.category] ?? "other"}`} style={{ width: `${Math.max(2, (category.amount / maxCategory) * 100)}%` }} />
                </span>
                <span className="category-bar__amount">{money(category.amount, currency)}</span>
              </div>
            ))
          )}
        </div>
      </section>

      {costs.unconverted && <p className="notice">Totals and balances exclude {costs.unconverted.join(", ")}. Original amounts appear below.</p>}
      <div className="budget-grid">
        <div className="ledger-stack">
        {planned.length > 0 && (
          <section className="ledger-panel">
            <div className="section-heading section-heading--compact">
              <h2>Planned bookings</h2>
              <span className="count-note">{planned.length}</span>
            </div>
            {expenses.some(e => !reservationIds(e).length) && (
              <p className="quiet-note">Already paid? Open the expense below, choose Edit expense and select its booking to count it once.</p>
            )}
            <div className="expense-list">
              {planned.map(r => (
                <div className="expense-row" key={r.id}>
                  <span className="expense-row__copy"><strong>{r.title}</strong></span>
                  <span className="expense-row__amount">{money(r.cost!, r.currency || currency)}</span>
                  <button type="button" className="text-link" disabled={!store.canWrite} onClick={() => setForm({ booking: r })}>Record payment</button>
                </div>
              ))}
            </div>
          </section>
        )}
        <section className="ledger-panel" aria-labelledby="expense-ledger-heading">
          <div className="section-heading section-heading--compact">
            <div>
              <h2 id="expense-ledger-heading">Expenses</h2>
            </div>
            <span className="count-note">{expenses.length}</span>
          </div>
          {expenses.length === 0 ? (
            <div className="tool-empty tool-empty--inline">
              <span><ReceiptText size={22} /></span>
              <h3>Nothing spent yet</h3>
              <p>Log the first meal, museum ticket, or taxi and the balances will look after themselves.</p>
            </div>
          ) : (
            <div className="expense-list">
              {[...expenses].sort((a, b) => b.spent_at.localeCompare(a.spent_at)).map((expense) => {
                const payers = payersFor(expense).map(p => ({
                  name: p.external_payer || (p.user_id ? memberName(p.user_id) : "Unknown payer"), amount: p.amount,
                }));
                const shares = sharesForExpense(expense, bundle?.expense_splits ?? []);
                const receiptCount = store.filesAvailable ? store.files.filter((file) => expenseIds(file).includes(expense.id)).length : 0;
                return (
                  <div className="ledger-entry" key={expense.id}>
                  <div className="expense-row">
                    <span className={`expense-row__icon expense-row__icon--${CATEGORY_TONE[expense.category] ?? "other"}`}>
                      {expense.category === "flights" ? <Plane size={16} /> : <CreditCard size={16} />}
                    </span>
                    <button type="button" className="expense-row__copy" aria-expanded={expanded === expense.id}
                      onClick={() => setExpanded(expanded === expense.id ? null : expense.id)}>
                      <strong>{expense.title} <ChevronDown size={13} /></strong>
                      <small>
                        {fmtDate(expense.spent_at.slice(0, 10), { month: "short", day: "numeric" })} · {payers.map(p => p.name).join(" + ")}
                        {expense.reimbursement === "pending" ? " · Pending" : expense.reimbursement === "reimbursed" ? " · Reimbursed" : ""}
                      </small>
                    </button>
                    <span className="expense-row__amount">{money(expense.amount, expense.currency || currency)}</span>
                    {store.filesAvailable && (
                      <button
                        type="button"
                        className={`icon-button icon-button--quiet expense-row__receipt ${receiptCount ? "has-receipt" : ""}`}
                        onClick={() => setReceiptsFor(expense)}
                        aria-label={receiptCount ? `${plural(receiptCount, "receipt")} for ${expense.title}` : `Add a receipt to ${expense.title}`}
                        title={receiptCount ? "Receipts" : "Add receipt"}
                      >
                        <ReceiptText size={15} />
                        {receiptCount > 1 && <span className="expense-row__receipt-count" aria-hidden="true">{receiptCount}</span>}
                      </button>
                    )}
                  </div>
                  {expanded === expense.id && (
                    <div className="payment-details">
                      <p>{[categoryLabels[expense.category], ...bookings.filter(r => reservationIds(expense).includes(r.id)).map(r => r.title),
                        expense.card_label, expense.passenger, expense.ticket_number && `Ticket ${expense.ticket_number}`].filter(Boolean).join(" · ")}</p>
                      <p>{[expense.exchanged_ticket_number && `Exchanged ${expense.exchanged_ticket_number}`,
                        expense.credit_reference && `eCredit ${expense.credit_reference}`,
                        expense.credit_applied ? `${money(expense.credit_applied, expense.currency)} applied` : "",
                        expense.credit_issued ? `${money(expense.credit_issued, expense.currency)} issued` : ""].filter(Boolean).join(" · ")}</p>
                      {payers.length > 1 && <p>Paid by {payers.map(p => `${p.name} ${money(p.amount, expense.currency)}`).join(" · ")}</p>}
                      {shares.length > 1 && <p>Split between {shares.map(s => `${memberName(s.user_id)} ${money(s.amount, expense.currency)}`).join(" · ")}</p>}
                      {expense.notes && <p>{expense.notes}</p>}
                      {store.canWrite && <div className="payment-actions">
                        <button className="text-link" onClick={() => setForm({ expense })}>Edit expense</button>
                        <button className="text-link danger-link" onClick={() => setPendingDelete(expense)}>Remove</button>
                      </div>}
                    </div>
                  )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        </div>
        <div className="ledger-stack">
        <aside className="balances-panel">
          <h2>Payments</h2>
          <dl className="payment-breakdown">
            <div><dt>Paid by you</dt><dd>{money(costs.paid_by_you, currency)}</dd></div>
            <div><dt>Paid by others</dt><dd>{money(costs.paid_by_others, currency)}</dd></div>
            {costs.payer_unknown > 0 && <div><dt>Unknown payer</dt><dd>{money(costs.payer_unknown, currency)}</dd></div>}
            {costs.reimbursement_pending > 0 && <div><dt>Awaiting reimbursement</dt><dd>{money(costs.reimbursement_pending, currency)}</dd></div>}
            {costs.reimbursed > 0 && <div><dt>Reimbursed to you</dt><dd>{money(costs.reimbursed, currency)}</dd></div>}
          </dl>
        </aside>
        {nets.length > 1 && <aside className="balances-panel" aria-labelledby="balances-heading">
          <div className="section-heading section-heading--compact">
            <div>
              <h2 id="balances-heading">To settle · {money(outstanding, currency)}</h2>
            </div>
          </div>
          <div className="balance-list">
            {nets.map((net) => (
              <div className="balance-row" key={net.userId}>
                <span className={`balance-row__avatar ${net.net < -0.005 ? "owes" : net.net > 0.005 ? "owed" : ""}`}>
                  {net.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="balance-row__name">{net.userId === currentUserId ? "You" : net.name}</span>
                <span className={`balance-row__amount ${net.net < -0.005 ? "owes" : net.net > 0.005 ? "owed" : ""}`}>
                  {net.net > 0.005 ? `+${money(net.net, currency)}` : net.net < -0.005 ? money(net.net, currency) : "Settled"}
                </span>
              </div>
            ))}
          </div>

          <div className="settle-block">
            <div className="settle-block__heading">
              <h3>Simplest way to settle</h3>
              <CheckCircle2 size={17} />
            </div>
            {debts.length === 0 ? (
              <p className="settle-empty">Everyone is square. The next round is on the group.</p>
            ) : (
              <div className="settle-list">
                {debts.map((debt) => (
                  <div className="settle-row" key={`${debt.from}-${debt.to}`}>
                    <span className="settle-row__text">
                      <strong>{memberName(debt.from)}</strong> {debt.from === currentUserId ? "pay" : "pays"} <strong>{memberName(debt.to)}</strong>
                    </span>
                    <span className="settle-row__amount">{money(debt.amount, currency)}</span>
                    <button
                      type="button"
                      className="text-link"
                      onClick={() => setPendingSettlement({ from: debt.from, to: debt.to, amount: debt.amount, currency })}
                      disabled={!store.canWrite}
                    >
                      Record
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>}
        </div>
      </div>

      {form && <ExpenseDialog {...form} onClose={() => setForm(null)} store={store} />}
      {receiptsFor && (
        <LinkedFilesDialog
          open
          onClose={() => setReceiptsFor(null)}
          store={store}
          title={`Receipts for ${receiptsFor.title}`}
          description={`${money(receiptsFor.amount, receiptsFor.currency || currency)} on ${fmtDate(receiptsFor.spent_at.slice(0, 10), { month: "short", day: "numeric" })}. Photos or PDFs of the bill.`}
          files={store.files.filter((file) => expenseIds(file).includes(receiptsFor.id))}
          links={{ expense_id: receiptsFor.id, kind: "receipt" }}
          addLabel="Add receipt"
          emptyLabel="No receipt on this expense yet."
        />
      )}

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={removeExpense}
        title="Remove this expense?"
        message={pendingDelete ? `${pendingDelete.title} will be removed from the ledger and everyone's balance will update.` : ""}
        confirmLabel="Remove expense"
        destructive
        busy={busy}
      />
      <ConfirmDialog
        open={Boolean(pendingSettlement)}
        onClose={() => setPendingSettlement(null)}
        onConfirm={recordPayment}
        title="Record this payment?"
        message={pendingSettlement ? `${memberName(pendingSettlement.from)} paid ${memberName(pendingSettlement.to)} ${money(pendingSettlement.amount, pendingSettlement.currency)}. This will update the balances.` : ""}
        confirmLabel="Record payment"
        busy={busy}
      />
    </div>
  );
}
