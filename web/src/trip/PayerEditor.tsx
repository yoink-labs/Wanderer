import { Plus, X } from "lucide-react";
import type { Payer } from "../../../worker/shared/tripCosts";
import { money, summaryName } from "../lib/format";
import { formerMemberName, roundMoney } from "../lib/money";
import type { Member } from "../types";

export type PayerDraft = { id: string; name: string; amount: string };

/** The first person pays the remainder, so editing the total never leaves a stray cent. */
export function contributions(rows: PayerDraft[], total: number): Payer[] {
  const remainder = roundMoney(total - rows.slice(1).reduce((sum, row) => sum + Number(row.amount), 0));
  return rows.map(({ id, name, amount }, index) => ({
    ...(id === "external" ? { external_payer: name.trim() } : { user_id: id }),
    amount: index ? Number(amount) : remainder,
  }));
}

export function PayerEditor({ rows, onChange, members, currentUser, disabled, currency, remainder }: {
  rows: PayerDraft[];
  onChange: (rows: PayerDraft[]) => void;
  members: Member[];
  currentUser?: string;
  disabled: boolean;
  currency: string;
  remainder: number;
}) {
  const update = (index: number, patch: Partial<PayerDraft>) =>
    onChange(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  const available = members.find(m => !rows.some(row => row.id === m.user_id));
  return <fieldset className="field field--fieldset" disabled={disabled}>
    <legend className="field__label">Paid by</legend>
    {rows.map((row, i) => (
      <div className="payer-row" key={i}>
        <div className="field">
          <select aria-label={`Payer ${i + 1}`} value={row.id} onChange={e => update(i, { id: e.target.value })}>
            {!row.id && <option value="">Choose a payer</option>}
            {row.id && row.id !== "external" && !members.some(m => m.user_id === row.id) &&
              <option value={row.id}>{formerMemberName(row.id)}</option>}
            {members.map(member => (
              <option key={member.user_id} value={member.user_id}
                disabled={rows.some((r, index) => index !== i && r.id === member.user_id)}>
                {member.user_id === currentUser ? "You" : summaryName(member.display_name, member.email)}
              </option>
            ))}
            <option value="external">Someone else…</option>
          </select>
          {row.id === "external" && <input aria-label={`Outside payer ${i + 1}`} list="trip-travelers" maxLength={100}
            placeholder="Name or organization" value={row.name} onChange={e => update(i, { name: e.target.value })} />}
        </div>
        {rows.length > 1 && <>
          {i === 0 ? <output className="payer-remainder">Remainder<strong>{money(remainder, currency)}</strong></output>
            : <input type="number" aria-label={`Amount paid by payer ${i + 1} (${currency})`} required min="0.01" step="0.01"
                value={row.amount} placeholder="0.00" onChange={e => update(i, { amount: e.target.value })} />}
          <button type="button" className="icon-button icon-button--quiet" aria-label={`Remove payer ${i + 1}`}
            onClick={() => onChange(rows.filter((_, index) => index !== i))}><X size={16} /></button>
        </>}
      </div>
    ))}
    {!disabled && rows.length < 50 && <button type="button" className="text-link add-payer"
      onClick={() => onChange([...rows, { id: available?.user_id ?? "external", name: "", amount: "" }])}>
      <Plus size={15} /> Add payer
    </button>}
  </fieldset>;
}
