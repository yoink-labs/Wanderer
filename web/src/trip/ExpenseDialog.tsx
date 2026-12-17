import { Check, FileText, LoaderCircle, X } from "lucide-react";
import { useState } from "react";
import { asPaid, memberAmount, participantsFor, payersFor, reservationIds } from "../../../worker/shared/tripCosts";
import { Dialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { categoryLabels, money, summaryName } from "../lib/format";
import { PayerEditor, contributions, type PayerDraft } from "./PayerEditor";
import { LinkPicker } from "./LinkPicker";
import { equalShares, roundMoney } from "../lib/money";
import { todayKey } from "../lib/dates";
import type { Expense, ExpenseCategory, ExpenseInput, Reservation, SplitMode } from "../types";
import { FilePickerButton, formatBytes, uploadAll } from "./Attachments";
import { UPLOAD_LIMIT_BYTES } from "./useTripFiles";
import type { TripStore } from "./useTripStore";

const CATEGORIES: ExpenseCategory[] = ["food", "flights", "lodging", "transport", "activities", "shopping", "other"];

function bookingCategory(booking?: Reservation): ExpenseCategory {
  switch (booking?.type) {
    case "flight": return "flights";
    case "lodging": return "lodging";
    case "restaurant": return "food";
    case "car": case "train": return "transport";
    default: return booking ? "other" : "food";
  }
}

interface Props {
  onClose: () => void;
  store: TripStore;
  expense?: Expense;
  booking?: Reservation;
}

export function ExpenseDialog({ onClose, store, expense, booking }: Props) {
  const { toast } = useToast();
  const bundle = store.bundle!;
  const members = bundle.members;
  const active = new Set(members.map(member => member.user_id));
  const formerPayer = expense && payersFor(expense).some(p => p.user_id && !active.has(p.user_id));
  const historical = !!expense && (!!formerPayer || expense.split_with?.some(id => !active.has(id))
    || bundle.expense_splits.some(row => row.expense_id === expense.id && !active.has(row.user_id)));
  const currentUserId = store.currentUserId ?? members[0]?.user_id;
  const [bookings, setBookings] = useState(() => expense ? reservationIds(expense) : booking ? [booking.id] : []);
  const [currency, setCurrency] = useState(expense?.currency || booking?.currency || bundle.trip.currency);
  const [title, setTitle] = useState(expense?.title ?? booking?.title ?? "");
  const hasPayment = (id?: string) => Boolean(id && bundle.expenses.some(e => reservationIds(e).includes(id)));
  const estimate = (r?: Reservation) => hasPayment(r?.id) ? "" : String(r?.cost ?? "");
  const [amount, setAmount] = useState(String(expense?.amount ?? estimate(booking)));
  const [category, setCategory] = useState<ExpenseCategory>(expense?.category ?? bookingCategory(booking));
  const [rows, setRows] = useState<PayerDraft[]>(() => expense ? payersFor(expense).map(p => ({
    id: p.external_payer ? "external" : p.user_id ?? "", name: p.external_payer ?? "", amount: String(p.amount),
  })) : [{ id: currentUserId ?? "", name: "", amount: "" }]);
  const [card, setCard] = useState(expense?.card_label ?? "");
  const [reimbursement, setReimbursement] = useState(expense?.reimbursement ?? "none");
  const [passenger, setPassenger] = useState(expense?.passenger ?? "");
  const [ticket, setTicket] = useState(expense?.ticket_number ?? "");
  const [previous, setPrevious] = useState(expense?.exchanged_ticket_number ?? "");
  const [reference, setReference] = useState(expense?.credit_reference ?? "");
  const [applied, setApplied] = useState(String(expense?.credit_applied ?? ""));
  const [issued, setIssued] = useState(String(expense?.credit_issued ?? ""));
  const [splitMode, setSplitMode] = useState<SplitMode | "as_paid">(() =>
    expense && asPaid(expense, bundle.expense_splits) ? "as_paid" : expense?.split_mode ?? "equal");
  const [participants, setParticipants] = useState(() => {
    const existing = expense && participantsFor(expense, bundle.expense_splits);
    return existing?.length ? existing : members.map(m => m.user_id);
  });
  const [exactAmounts, setExactAmounts] = useState<Record<string, string>>(() =>
    Object.fromEntries(bundle.expense_splits.filter(s => s.expense_id === expense?.id).map(s => [s.user_id, String(s.amount)])));
  const [spentAt, setSpentAt] = useState(expense?.spent_at.slice(0, 10) ?? todayKey());
  const [notes, setNotes] = useState(expense?.notes ?? "");
  const [receipts, setReceipts] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const covered = rows.every(row => row.id === "external") || reimbursement !== "none";
  const weighted = splitMode === "percent" || splitMode === "shares";
  const total = Number(amount);
  const payments = contributions(rows, total || 0);
  const due = memberAmount({ payers: payments });
  const shares = equalShares(Math.max(0, due), participants);

  function link(ids: string[]) {
    setBookings(ids);
    const item = bundle.reservations.find(r => r.id === ids[0]);
    if (!item || expense || bookings.length) return;
    if (!title) setTitle(item.title);
    if (!amount) {
      setCurrency(item.currency || bundle.trip.currency);
      setAmount(estimate(item));
    }
    setCategory(bookingCategory(item));
  }

  function toggleParticipant(userId: string) {
    setParticipants((current) =>
      current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId],
    );
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (!title.trim()) {
      setError("Name this expense.");
      return;
    }
    if (!amount.trim() || !Number.isFinite(total) || total < 0 || (!total && !Number(applied) && !Number(issued))) {
      setError("Enter the cash paid. Zero is allowed for a credit.");
      return;
    }
    if (!historical && rows.length > 1 && roundMoney(total) !== total) {
      setError("Use up to two decimal places for the total.");
      return;
    }
    if (!historical && payments.some(p => !p.user_id && !p.external_payer)) {
      setError("Choose or name each payer.");
      return;
    }
    if (!historical && rows.length > 1 && payments.some(p => !Number.isFinite(p.amount) || p.amount <= 0)) {
      setError("Each payer needs a positive amount. Check the remainder.");
      return;
    }
    if (!historical && new Set(payments.map(p => p.user_id ?? p.external_payer?.toLowerCase())).size !== rows.length) {
      setError("Combine payments from the same payer.");
      return;
    }
    if (/(?:\d[ -]*){12}/.test(card)) {
      setError("Use a card nickname or last four digits only.");
      return;
    }
    const noSplit = covered || splitMode === "as_paid";
    const ids = noSplit ? [] : participants;
    if (!historical && !noSplit && !ids.length) {
      setError("Choose at least one person to split with.");
      return;
    }
    let splits: Array<{ user_id: string; amount: number }> | undefined;
    if (historical || (!covered && weighted)) {
      if (!historical && expense && due !== memberAmount(expense)) {
        setError("Choose equal or exact shares before changing the amount.");
        return;
      }
      // Keep the original weighted rows when editing other details.
    } else if (!covered && splitMode === "exact") {
      splits = ids.map(user_id => ({ user_id, amount: roundMoney(Number(exactAmounts[user_id] || 0)) }));
      const sum = roundMoney(splits.reduce((value, split) => value + split.amount, 0));
      if (splits.some(s => !Number.isFinite(s.amount) || s.amount < 0) || sum !== due) {
        setError(`Enter non-negative shares totaling ${money(due, currency)}.`);
        return;
      }
    } else {
      splits = equalShares(due, ids);
    }
    const tooLarge = receipts.find((file) => file.size > UPLOAD_LIMIT_BYTES);
    if (tooLarge) {
      setError(`${tooLarge.name} is larger than 10 MB.`);
      return;
    }
    setSaving(true);
    try {
      const details = {
        title: title.trim(),
        category,
        card_label: card.trim() || null,
        reservation_ids: bookings,
        passenger: passenger.trim() || null, ticket_number: ticket.trim() || null,
        exchanged_ticket_number: previous.trim() || null, credit_reference: reference.trim() || null,
        credit_applied: applied ? Number(applied) : null, credit_issued: issued ? Number(issued) : null,
        spent_at: expense?.spent_at.slice(0, 10) === spentAt ? expense.spent_at : spentAt,
        notes: expense && expense.notes === notes ? notes : notes.trim() || null,
      };
      const input: ExpenseInput = {
        ...details, amount: roundMoney(total), currency, reimbursement,
        paid_by: payments.length === 1 ? payments[0].user_id ?? null : null,
        external_payer: payments.length === 1 ? payments[0].external_payer ?? null : null,
        payers: payments.length > 1 ? payments : undefined,
        split_with: ids,
        split_mode: noSplit ? "equal" : splitMode,
        splits,
      };
      const created = expense
        ? await store.saveExpense(historical ? details : input, expense.id)
        : await store.saveExpense(input);
      if (created && receipts.length) {
        const result = await uploadAll(store, receipts, { expense_id: created.id, kind: "receipt" });
        if (result.failed.length) {
          toast(`Expense saved, but a receipt didn't upload. ${result.failed.join(" ")}`, "error");
        } else {
          toast(receipts.length === 1 ? "Expense saved with its receipt" : `Expense saved with ${receipts.length} receipts`, "success");
        }
      } else {
        toast(expense ? "Expense updated" : "Expense added", "success");
      }
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn't add this expense.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={expense ? "Edit expense" : "Add an expense"}
      description="Payment and ticket details are shared with trip members."
      wide
      footer={
        <>
          <button type="button" className="button button--secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" form="expense-form" className="button button--primary" disabled={saving || !store.canWrite}>
            {saving ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}
            {saving ? "Saving…" : expense ? "Save changes" : "Add expense"}
          </button>
        </>
      }
    >
      <form id="expense-form" className="dialog-form" onSubmit={submit}>
        <div className="field-row">
          <label className="field field--grow">
            <span className="field__label">What was it?</span>
            <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Dinner at the night market" />
          </label>
          <label className="field field--amount">
            <span className="field__label">Amount</span>
            <div className="money-input">
              <span>{currency}</span>
              <input disabled={historical} inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="0.00" />
            </div>
          </label>
        </div>

        <div className="field-row">
          <label className="field">
            <span className="field__label">Category</span>
            <select value={category} onChange={e => setCategory(e.target.value as ExpenseCategory)}>
              {CATEGORIES.map(item => <option value={item} key={item}>{categoryLabels[item]}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field__label">Date</span>
            <input type="date" required value={spentAt} onChange={event => setSpentAt(event.target.value)} />
          </label>
        </div>
        {bundle.reservations.length > 0 && <LinkPicker label="Bookings" ids={bookings} onChange={link}
          options={bundle.reservations.map(r => ({ id: r.id, label: [r.title, r.confirmation_code].filter(Boolean).join(" · ") }))} />}
        {!expense && bookings.some(hasPayment) && (
          <p className="quiet-note">A linked booking already has a payment. Enter only the new charge.</p>
        )}
        <PayerEditor rows={rows} onChange={setRows} members={members} currentUser={currentUserId}
          disabled={historical} currency={currency} remainder={payments[0].amount} />
        <datalist id="trip-travelers">
          {[...new Set([...(bundle.trip.travelers ?? []), ...members.map(m => summaryName(m.display_name, m.email))])].map(name => <option key={name} value={name} />)}
        </datalist>
        <div className="field-row">
          <label className="field">
            <span className="field__label">Card nickname or last four</span>
            <input autoComplete="off" maxLength={100} value={card} onChange={e => setCard(e.target.value)} placeholder="Visa •1234" />
          </label>
          <label className="field">
            <span className="field__label">Reimbursement</span>
            <select disabled={historical} value={reimbursement} onChange={e => setReimbursement(e.target.value as typeof reimbursement)}>
              <option value="none">None</option>
              <option value="pending">Pending</option>
              <option value="reimbursed">Reimbursed</option>
            </select>
          </label>
        </div>
        {historical ? (
          <p className="field__hint">This payment includes a former member. Its amount, payer and split are preserved.</p>
        ) : covered ? <p className="field__hint">Covered outside the group. No split or settlement.</p> : members.length > 1 && (
        <fieldset className="field field--fieldset">
          <legend className="field__label">Split {money(Math.max(0, due), currency)} between members</legend>
          <div className="segmented">
            <button type="button" className={splitMode === "equal" ? "is-active" : ""} onClick={() => setSplitMode("equal")}>
              Equally
            </button>
            <button type="button" className={splitMode === "exact" ? "is-active" : ""} onClick={() => setSplitMode("exact")}>
              Exact amounts
            </button>
            <button type="button" className={splitMode === "as_paid" ? "is-active" : ""} onClick={() => setSplitMode("as_paid")}>
              As paid
            </button>
          </div>
          {splitMode === "as_paid" ? <p className="field__hint">Each payer covers what they paid. Nobody owes a balance.</p> : weighted ? <p className="field__hint">Keeping existing weighted shares.</p> : <div className="split-list">
            {members.map((member) => {
              const chosen = participants.includes(member.user_id);
              const equalShare = shares.find((share) => share.user_id === member.user_id)?.amount ?? 0;
              return (
                <div className={`split-row ${chosen ? "is-chosen" : ""}`} key={member.user_id}>
                  <label className="split-row__person">
                    <input type="checkbox" checked={chosen} onChange={() => toggleParticipant(member.user_id)} />
                    <span>{member.user_id === currentUserId ? "You" : summaryName(member.display_name, member.email)}</span>
                  </label>
                  {chosen && (
                    splitMode === "equal" ? (
                      <span className="split-row__amount">{money(equalShare, currency)}</span>
                    ) : (
                      <label className="split-row__input">
                        <span className="sr-only">Exact amount for {summaryName(member.display_name, member.email)}</span>
                        <input
                          inputMode="decimal"
                          value={exactAmounts[member.user_id] ?? ""}
                          onChange={(event) => setExactAmounts((current) => ({ ...current, [member.user_id]: event.target.value }))}
                          placeholder="0.00"
                        />
                      </label>
                    )
                  )}
                </div>
              );
            })}
          </div>}
        </fieldset>
        )}
        <details className="record-details" open={category === "flights" || Boolean(passenger || ticket || previous || reference || applied || issued)}>
          <summary>Ticket &amp; exchange</summary>
          <div className="field-row">
            <label className="field"><span className="field__label">Passenger</span>
              <input list="trip-travelers" maxLength={100} value={passenger} onChange={e => setPassenger(e.target.value)} />
            </label>
            <label className="field"><span className="field__label">Ticket number</span>
              <input maxLength={100} value={ticket} onChange={e => setTicket(e.target.value)} />
            </label>
          </div>
          <div className="field-row">
            <label className="field"><span className="field__label">Previous ticket number</span>
              <input maxLength={100} value={previous} onChange={e => setPrevious(e.target.value)} />
            </label>
            <label className="field"><span className="field__label">eCredit reference</span>
              <input maxLength={100} value={reference} onChange={e => setReference(e.target.value)} />
            </label>
          </div>
          <div className="field-row">
            <label className="field"><span className="field__label">Credit applied ({currency})</span>
              <input type="number" min="0" step="0.01" value={applied} onChange={e => setApplied(e.target.value)} />
            </label>
            <label className="field"><span className="field__label">Credit issued ({currency})</span>
              <input type="number" min="0" step="0.01" value={issued} onChange={e => setIssued(e.target.value)} />
            </label>
          </div>
          <p className="field__hint">Enter only the new charge in Amount. Credits stay on the ticket and don’t count as cash.</p>
        </details>

        <details className="record-details">
          <summary>Notes</summary>
        <label className="field">
          <span className="field__label">Notes <span className="field__optional">optional</span></span>
          <input value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Cash, shared taxi, who had the extra glass…" />
        </label>

        </details>
        {store.filesAvailable && (
          <div className="field">
            <span className="field__label">Receipt <span className="field__optional">optional</span></span>
            {receipts.length > 0 && (
              <ul className="file-rows file-rows--pending">
                {receipts.map((file, index) => (
                  <li className="file-row" key={`${file.name}-${index}`}>
                    <span className="file-row__icon" aria-hidden="true"><FileText size={16} /></span>
                    <span className="file-row__copy">
                      <strong>{file.name}</strong>
                      <small>{formatBytes(file.size)}</small>
                    </span>
                    <button
                      type="button"
                      className="icon-button icon-button--quiet"
                      onClick={() => setReceipts((current) => current.filter((_, position) => position !== index))}
                      aria-label={`Don't attach ${file.name}`}
                      title="Remove"
                    >
                      <X size={15} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div>
              <FilePickerButton
                onPick={(picked) => setReceipts((current) => [...current, ...picked])}
                label={receipts.length ? "Add another" : "Attach receipt"}
                disabled={saving || !store.canWrite}
              />
            </div>
            <span className="field__hint">A photo or PDF of the bill, up to 10 MB. It uploads when you add the expense.</span>
          </div>
        )}

        {error && <p className="form-error" role="alert">{error}</p>}
        {store.offline && <p className="form-error">You're offline. Reconnect to add an expense.</p>}
      </form>
    </Dialog>
  );
}
