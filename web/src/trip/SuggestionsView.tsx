import { useState } from "react";
import { Dialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { fmtDate } from "../lib/dates";
import { categoryLabels } from "../lib/format";
import { normalizeTags, suggestionFilters } from "../lib/suggestions";
import type { Place, PlaceCategory } from "../types";
import { PlaceDialog } from "./PlaceDialog";
import type { TripStore } from "./useTripStore";

const statuses = ["suggested", "maybe", "dismissed"] as const;

export function SuggestionsView({ store }: { store: TripStore }) {
  const [status, setStatus] = useState<typeof statuses[number]>("suggested");
  const [category, setCategory] = useState<PlaceCategory | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState<Place | null>(null);
  const [editing, setEditing] = useState<Place | null>(null);
  const [draft, setDraft] = useState("");
  const [day, setDay] = useState("");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  if (!store.bundle) return <p className="tool-page" role="status">Loading suggestions…</p>;
  const days = store.bundle.days;
  const { categories, counts, matches } = suggestionFilters(store.bundle.suggestions ?? [], status, category, tags, all);

  function reset() {
    setTags([]);
    setCategory(null);
  }

  async function run(action: () => Promise<void>, message: string) {
    setBusy(true);
    try {
      await action();
      setMoving(null);
      setEditing(null);
      toast(message, "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't update suggestion.", "error");
    } finally {
      setBusy(false);
    }
  }

  return <section className="tool-page suggestions">
    <header className="tool-heading">
      <h2>Suggestions</h2>
      {store.canWrite && <button className="button button--primary" onClick={() => setAdding(true)}>Add suggestion</button>}
    </header>
    <div className="segmented" aria-label="Suggestion status">
      {statuses.map(value => <button key={value} aria-pressed={status === value}
        className={status === value ? "is-active" : ""} onClick={() => { setStatus(value); reset(); }}>
        {value[0].toUpperCase() + value.slice(1)}
      </button>)}
    </div>
    <div className="suggestion-row">
      {categories.map(kind => <button className="suggestion-chip" key={kind} aria-pressed={category === kind}
        onClick={() => setCategory(category === kind ? null : kind)}>{categoryLabels[kind]}</button>)}
    </div>
    {counts.size > 0 && <div className="suggestion-row">
      <div className="segmented segmented--compact" aria-label="Match tags">
        {["Any", "All"].map((label, i) => <button key={label} className={all === Boolean(i) ? "is-active" : ""}
          aria-pressed={all === Boolean(i)} onClick={() => setAll(Boolean(i))}>{label}</button>)}
      </div>
      {[...counts.keys()].sort().map(tag => <button key={tag} className="suggestion-chip" aria-pressed={tags.includes(tag)}
        onClick={() => setTags(tags.includes(tag) ? tags.filter(t => t !== tag) : [...tags, tag])}>{tag} · {counts.get(tag)}</button>)}
    </div>}
    {(category || tags.length > 0) && <button className="button button--small" onClick={reset}>Clear filters</button>}
    {!matches.length && <p>{category || tags.length ? "No places match these filters." : `No ${status} places yet.`}</p>}
    {matches.map(place => <article key={place.id} className="suggestion-card">
      <div className="context-line">{[categoryLabels[place.category], ...(place.tags ?? [])].join(" · ")}</div>
      <h3>{place.name}</h3>
      {place.address && <p>{place.address}</p>}
      {place.notes && <p>{place.notes}</p>}
      {(place.source || place.recommended_by) && <small>{[place.recommended_by && `From ${place.recommended_by}`, place.source].filter(Boolean).join(" · ")}</small>}
      {store.canWrite && <fieldset disabled={busy} className="suggestion-row">
        {status === "dismissed" ?
          <button className="button button--secondary" onClick={() => run(() => store.setStatus(place, "suggested"), "Suggestion restored")}>Restore</button> :
          <>
            <button className="button button--primary button--small" disabled={!days.length}
              onClick={() => { setMoving(place); setDay(days[0].id); }}>Add to itinerary</button>
            <button className="button button--secondary button--small" onClick={() => run(() => store.promote(place, null), "Saved to Ideas")}>Save to Ideas</button>
            <button className="button button--secondary button--small" onClick={() => run(() => store.setStatus(place, status === "maybe" ? "suggested" : "maybe"), "Suggestion updated")}>
              {status === "maybe" ? "Move to suggested" : "Maybe"}
            </button>
            <button className="button button--small" onClick={() => { setEditing(place); setDraft((place.tags ?? []).join(", ")); }}>Edit tags</button>
            <button className="button button--small" onClick={() => run(() => store.setStatus(place, "dismissed"), "Suggestion dismissed")}>Dismiss</button>
          </>}
      </fieldset>}
    </article>)}
    {store.canWrite && <>
      {adding && <PlaceDialog open suggestion store={store} onClose={() => { setAdding(false); setStatus("suggested"); reset(); }} />}
      <Dialog open={!!moving} title="Add to itinerary" description={moving?.name} onClose={() => setMoving(null)}
        footer={<button className="button button--primary" disabled={busy || !day} onClick={() => moving && run(() => store.promote(moving, day), "Added to itinerary")}>Add to itinerary</button>}>
        <label className="field">Day<select value={day} onChange={e => setDay(e.target.value)}>
          {days.map(d => <option key={d.id} value={d.id}>Day {d.day_index + 1}{d.date && ` · ${fmtDate(d.date)}`}</option>)}
        </select></label>
      </Dialog>
      <Dialog open={!!editing} title="Edit tags" description={editing?.name} onClose={() => setEditing(null)}
        footer={<button className="button button--primary" disabled={busy} onClick={() => editing && run(() => store.setTags(editing, normalizeTags(draft.split(","))), "Tags saved")}>Save tags</button>}>
        <label className="field">Tags, separated by commas<input value={draft} onChange={e => setDraft(e.target.value)} /></label>
      </Dialog>
    </>}
  </section>;
}
