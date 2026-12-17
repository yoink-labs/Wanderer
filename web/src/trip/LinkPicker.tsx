import { X } from "lucide-react";

/** Keep the native picker on phones. Selected links can be removed individually. */
export function LinkPicker({ label, options, ids, onChange }: {
  label: string;
  options: { id: string; label: string }[];
  ids: string[];
  onChange: (ids: string[]) => void;
}) {
  const available = options.filter(item => !ids.includes(item.id));
  return (
    <div className="field">
      <label className="field">
        <span className="field__label">{label}</span>
        <select value="" disabled={!available.length} onChange={event => onChange([...ids, event.target.value])}>
          <option value="" disabled>{ids.length ? available.length ? "Link another…" : "All linked" : "None"}</option>
          {available.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      {ids.map(id => {
        const name = options.find(item => item.id === id)?.label ?? id;
        return <button key={id} type="button" className="linked-item" aria-label={`Unlink ${name}`}
          onClick={() => onChange(ids.filter(value => value !== id))}>
          <span>{name}</span><X size={15} />
        </button>;
      })}
    </div>
  );
}
