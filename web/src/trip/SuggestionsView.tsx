import { ThumbsUp, ThumbsDown, MessageCircle, MapPin, Plus, Search, SlidersHorizontal, X } from "lucide-react";
import { Menu } from "../components/Menu";
import { PlaceCategoryIcon } from "../components/TripBits";
import { hasCoordinates } from "../lib/route";
import { LocationSearch } from "./MapLocations";
import { useState } from "react";
import { Dialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { fmtDate } from "../lib/dates";
import { categoryLabels, safeUrl } from "../lib/format";
import { topVoted, initialFilters, normalizeTags, suggestionPhoto, type SuggestionFilters, type suggestionFilters } from "../lib/suggestions";
import type { Place, PlaceComment } from "../types";
import { PlaceDialog } from "./PlaceDialog";
import type { TripStore } from "./useTripStore";

const statuses = ["suggested", "maybe", "dismissed"] as const;

function Thumbnail({ place }: { place: Place }) {
  const [failed, setFailed] = useState(false);
  const photo = place.photo_url?.startsWith("/images/") ? place.photo_url : safeUrl(place.photo_url);
  const credit = safeUrl(place.photo_source_url);
  return <div className="suggestion-image" data-category={place.category}>
    {photo && !failed ? <>
      <img src={photo} loading="lazy" referrerPolicy="no-referrer" alt="" onError={() => setFailed(true)} />
      {place.photo_credit && (credit ?
        <a href={credit} target="_blank" rel="noreferrer">{place.photo_credit}</a> : <span>{place.photo_credit}</span>)}
    </> : <PlaceCategoryIcon category={place.category} size={34} />}
  </div>;
}

export function SuggestionsView({ store, filters, results, setFilters, onLocate }: {
  store: TripStore;
  filters: SuggestionFilters;
  results: ReturnType<typeof suggestionFilters>;
  setFilters: (next: SuggestionFilters) => void;
  onLocate: (id: string) => void;
}) {
  const { status, category, tags, all, query } = filters;
  const { categories, counts, matches } = results;
  const [top, setTop] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [tagQuery, setTagQuery] = useState("");
  const [locating, setLocating] = useState<Place | null>(null);
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState<Place | null>(null);
  const [editing, setEditing] = useState<Place | null>(null);
  const [draft, setDraft] = useState("");
  const [day, setDay] = useState("");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  if (!store.bundle) return <p className="tool-page" role="status">Loading suggestions…</p>;
  const days = store.bundle.days;
  const active = tags.length + Number(!!category);
  const shownTags = !filtering ? [] : [...counts.keys()].filter(tag => tag.toLowerCase().includes(tagQuery.trim().toLowerCase()))
    .sort((a, b) => Number(tags.includes(b)) - Number(tags.includes(a)) ||
      counts.get(b)! - counts.get(a)! || a.localeCompare(b));

  function toggle(tag: string) {
    setFilters({ ...filters, tags: tags.includes(tag) ? tags.filter(t => t !== tag) : [...tags, tag] });
  }

  async function run(action: () => Promise<void>, message: string) {
    setBusy(true);
    try {
      await action();
      setMoving(null);
      setEditing(null);
      setLocating(null);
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
      {store.canWrite && <button className="button button--primary" onClick={() => setAdding(true)}><Plus size={16} /> Add suggestion</button>}
    </header>
    <div className="segmented" aria-label="Suggestion status">
      {statuses.map(value => <button key={value} aria-pressed={status === value}
        className={status === value ? "is-active" : ""} onClick={() => { setFilters({ ...initialFilters, status: value }); }}>
        {value[0].toUpperCase() + value.slice(1)}
      </button>)}
    </div>
    <div className="suggestion-tools">
      <label><Search size={17} /><input type="search" placeholder="Search places or tags"
        aria-label="Search suggestions" value={query} onChange={e => setFilters({ ...filters, query: e.target.value })} /></label>
      <button className="button button--secondary" onClick={() => { setTagQuery(""); setFiltering(true); }}>
        <SlidersHorizontal size={16} /> Filters{active ? " · " + active : ""}
      </button>
    </div>
    <div className="segmented segmented--compact" aria-label="Sort suggestions">
      {["Default", "Top voted"].map((label, i) => <button key={label} aria-pressed={top === Boolean(i)}
        className={top === Boolean(i) ? "is-active" : ""} onClick={() => setTop(Boolean(i))}>{label}</button>)}
    </div>
    {!!active && <div className="suggestion-row">
      {category && <button className="suggestion-chip" onClick={() => setFilters({ ...filters, category: null })}>{categoryLabels[category]} <X size={13} /></button>}
      {tags.slice(0, 2).map(tag => <button className="suggestion-chip" key={tag} onClick={() => toggle(tag)}>{tag} <X size={13} /></button>)}
      {tags.length > 2 && <span>+{tags.length - 2}</span>}
      <button className="text-link" onClick={() => setFilters({ ...initialFilters, status, query })}>Clear filters</button>
    </div>}
    {filtering && <Dialog open className="suggestion-filters" title="Filter suggestions" onClose={() => setFiltering(false)}
      footer={<>
        <button className="button" onClick={() => { setFilters({ ...initialFilters, status, query }); setTagQuery(""); }}>Reset</button>
        <button className="button button--primary" onClick={() => setFiltering(false)}>Show results ({matches.length})</button>
      </>}>
      <div className="suggestion-row">
        {categories.map(kind => <button className="suggestion-chip" key={kind} aria-pressed={category === kind}
          onClick={() => setFilters({ ...filters, category: category === kind ? null : kind })}>{categoryLabels[kind]}</button>)}
      </div>
      {!!counts.size && <>
        <label className="field">Tags<input type="search" placeholder="Find a tag" value={tagQuery} onChange={e => setTagQuery(e.target.value)} /></label>
        {tags.length > 1 && <div className="segmented segmented--compact" aria-label="Match tags">
          {["Match any", "Match all"].map((label, i) => <button key={label} className={all === Boolean(i) ? "is-active" : ""}
            aria-pressed={all === Boolean(i)} onClick={() => setFilters({ ...filters, all: Boolean(i) })}>{label}</button>)}
        </div>}
        <div className="tag-options">
          {shownTags.map(tag => <label key={tag}><input type="checkbox" checked={tags.includes(tag)} onChange={() => toggle(tag)} />
            {tag}<small>{counts.get(tag)}</small></label>)}
          {!shownTags.length && <p>No matching tags.</p>}
        </div>
      </>}
    </Dialog>}
    {!matches.length && <p>{active || query ? "No places match these filters." : `No ${status} places yet.`}</p>}
    {(top ? [...matches].sort(topVoted) : matches).map(place => <article key={place.id} id={"suggestion-" + place.id} tabIndex={-1} className="suggestion-card">
      <div className="suggestion-summary">
        <Thumbnail key={place.photo_url} place={place} />
        <div>
          <div className="context-line">{categoryLabels[place.category]}</div>
          <h3>{place.name}</h3>
          {hasCoordinates(place) ?
            <button className="suggestion-address" title="Show on map" onClick={() => onLocate(place.id)}>
              <MapPin size={15} /><span>{place.address?.trim() || "Show on map"}</span>
            </button> : <>
              {place.address && <p>{place.address}</p>}
              {store.canWrite ? <button className="text-link" disabled={busy} onClick={() => setLocating(place)}><MapPin size={15} /> Add location</button> : <small>No pin yet</small>}
            </>}
        </div>
      </div>
      {place.notes && <p>{place.notes}</p>}
      {(place.source || place.recommended_by) && <small>{[place.recommended_by && `From ${place.recommended_by}`, place.source].filter(Boolean).join(" · ")}</small>}
      {!!place.tags?.length && <div className="suggestion-row card-tags">
        {place.tags.slice(0, 3).map(tag => <button key={tag} className="suggestion-chip" aria-pressed={tags.includes(tag)} onClick={() => toggle(tag)}>{tag}</button>)}
        {place.tags.length > 3 && <details><summary>+{place.tags.length - 3} more</summary>{place.tags.slice(3).join(" · ")}</details>}
      </div>}
      <Discussion store={store} place={place} />
      {store.canWrite && <fieldset disabled={busy} className="suggestion-row">
        {status === "dismissed" ?
          <button className="button button--secondary" onClick={() => run(() => store.setStatus(place, "suggested"), "Suggestion restored")}>Restore</button> :
          <>
            <button className="button button--primary button--small" disabled={!days.length}
              onClick={() => { setMoving(place); setDay(days[0].id); }}>Add to itinerary</button>
            <button className="button button--secondary button--small" onClick={() => run(() => store.promote(place, null), "Saved to Ideas")}>Save to Ideas</button>
            <Menu label={"More actions for " + place.name} entries={[
              { label: status === "maybe" ? "Move to suggested" : "Maybe", onSelect: () => run(() => store.setStatus(place, status === "maybe" ? "suggested" : "maybe"), "Suggestion updated") },
              { label: "Edit tags", onSelect: () => { setEditing(place); setDraft((place.tags ?? []).join(", ")); } },
              { label: hasCoordinates(place) ? "Change location" : "Add location", onSelect: () => setLocating(place) },
              { label: "Dismiss", danger: true, onSelect: () => run(() => store.setStatus(place, "dismissed"), "Suggestion dismissed") },
            ]} />
          </>}
      </fieldset>}
    </article>)}
    {store.canWrite && <>
      {locating && <Dialog open title={locating.name} description="Choose a place to save its pin for everyone on the trip." onClose={() => setLocating(null)}>
        <LocationSearch initial={locating.address || [locating.name, store.bundle.trip.destination].filter(Boolean).join(", ")}
          saving={busy} onChoose={(point, address, extra) => run(() => store.updatePlace(locating, {
            ...point, address: address ?? locating.address, ...(!locating.photo_url && suggestionPhoto(extra)),
          }), "Location saved")} />
      </Dialog>}
      {adding && <PlaceDialog open suggestion store={store} onClose={() => setAdding(false)} onSaved={() => setFilters(initialFilters)} />}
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

function Discussion({ store, place }: { store: TripStore; place: Place }) {
  const [comments, setComments] = useState<PlaceComment[] | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't update discussion.", "error");
    } finally {
      setBusy(false);
    }
  }

  const tooLong = [...draft.trim()].length > 2000;
  return <fieldset className="discussion" disabled={!store.canInteract || busy || (!store.isGuest && place.upvotes == null)}>
    <div className="suggestion-row">
      {([1, -1] as const).map(value => {
        const active = place.my_vote === value;
        const Icon = value === 1 ? ThumbsUp : ThumbsDown;
        return <button key={value} className="suggestion-chip" aria-pressed={active}
          aria-label={value === 1 ? "Upvote" : "Downvote"}
          onClick={() => run(() => store.voteSuggestion(place, active ? 0 : value))}>
          <Icon size={16} />{(value === 1 ? place.upvotes : place.downvotes) ?? 0}
        </button>;
      })}
      <small>Score {place.score ?? 0}</small>
      <button className="suggestion-chip" aria-expanded={!!comments}
        onClick={() => run(async () => setComments(comments ? null : await store.loadComments(place.id)))}>
        <MessageCircle size={16} /> Comments <strong>{place.comment_count ?? 0}</strong>
      </button>
    </div>
    {comments && <>
      {comments.map(row => <div className="discussion-comment" key={row.id}>
        <strong>{row.author_name || row.author_email || "Traveler"}</strong>{" "}
        <small><time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString()}</time></small>
        <p>{row.body}</p>
        {(store.isOwner || store.currentUserId === row.user_id) &&
          <button className="text-link" onClick={() => run(async () => {
            await store.deleteComment(place.id, row.id);
            setComments(comments.filter(c => c.id !== row.id));
          })}>Delete</button>}
      </div>)}
      <form onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          const row = await store.addComment(place.id, draft);
          setComments([...comments, row]);
          setDraft("");
        });
      }}>
        <label className="field">Add a comment
          <textarea rows={2} aria-invalid={tooLong} value={draft} onChange={e => setDraft(e.target.value)} />
        </label>
        {tooLong && <small role="alert">Keep your comment to 2000 characters or fewer.</small>}
        <button className="button button--primary button--small" disabled={tooLong || !draft.trim()}>Post comment</button>
      </form>
    </>}
  </fieldset>;
}
