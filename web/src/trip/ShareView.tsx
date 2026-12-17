import { Check, Copy, ExternalLink, Link2, Mail, RefreshCw, Send, Trash2, Ellipsis, UserPlus, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { useSession } from "../auth/session";
import { Avatar } from "../components/Avatar";
import { ConfirmDialog, Dialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { API_URL, ApiRequestError, shareUrl } from "../lib/api";
import { fmtDate } from "../lib/dates";
import type { Invite, Member } from "../types";
import type { TripStore } from "./useTripStore";

type Removal =
  | { kind: "invite"; invite: Invite }
  | { kind: "traveler"; name: string }
  | { kind: "member"; member: Member };

function memberName(member: Member) {
  return member.display_name?.trim() || member.email || `Trip member · ${member.user_id.slice(0, 6)}`;
}

function removalDetails(target: Removal) {
  switch (target.kind) {
    case "member": {
      const { member } = target;
      const name = memberName(member);
      const label = member.email && member.email !== name ? `${name} (${member.email})` : name;
      return {
        title: "Remove this member?",
        message: `${label} will lose access to this trip. The public link will still work.`,
        confirmLabel: "Remove member",
      };
    }
    case "traveler":
      return {
        title: "Remove this traveler?",
        message: `${target.name} will leave the traveler list.`,
        confirmLabel: "Remove traveler",
      };
    case "invite":
      return {
        title: "Withdraw this invite?",
        message: `${target.invite.email} won't be able to join with this invitation.`,
        confirmLabel: "Withdraw invite",
      };
  }
}

function taggedEntries(store: TripStore, target: Removal | null) {
  if (!store.bundle || !target || target.kind === "invite") return [];
  const id = target.kind === "member" ? target.member.user_id : null;
  const matches = (value?: string | null) =>
    target.kind === "traveler" && value?.trim().toLowerCase() === target.name.toLowerCase();
  const { expenses, expense_splits, settlements, members, trip } = store.bundle;
  const label = target.kind === "member" ? target.member.display_name?.trim().toLowerCase() : null;
  const unique = label && !members.some(m => m.user_id !== id && memberName(m).toLowerCase() === label)
    && !trip.travelers?.some(n => n.toLowerCase() === label);
  const rows: string[] = [];
  for (const e of expenses) {
    const roles = [];
    if ((id ? e.paid_by === id : matches(e.external_payer)) ||
      e.payers?.some(p => id ? p.user_id === id : matches(p.external_payer))) roles.push("Payer");
    if (e.passenger_id ? e.passenger_id === id : matches(e.passenger) ||
      (unique && e.passenger?.trim().toLowerCase() === label)) roles.push("Passenger");
    if (id && (e.split_with.includes(id) || expense_splits.some(s => s.expense_id === e.id && s.user_id === id))) roles.push("Split");
    if (roles.length) rows.push(`${e.title} · ${roles.join(", ")} · ${e.currency} ${e.amount.toFixed(2)}`);
  }
  for (const s of settlements) {
    if (id && [s.from_user, s.to_user].includes(id)) rows.push(`Settlement · ${s.settled_at.slice(0, 10)} · ${s.currency} ${s.amount.toFixed(2)}`);
  }
  return rows;
}

function EntryList({ rows }: { rows: string[] }) {
  return <div className="quiet-note">
    <strong>Tagged entries · {rows.length}</strong>
    {rows.map((row, i) => <div key={i}>{row}</div>)}
  </div>;
}

export function ShareView({ store }: { store: TripStore }) {
  const session = useSession();
  const { toast } = useToast();
  const trip = store.bundle?.trip;
  const members = store.bundle?.members ?? [];
  const guests = trip?.travelers ?? [];
  const [token, setToken] = useState(trip?.share_token ?? null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [invitesError, setInvitesError] = useState<string | null>(null);
  const [byName, setByName] = useState(store.isGuest);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"editor" | "viewer">("editor");
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<Removal | null>(null);
  const [destination, setDestination] = useState("keep");
  const [linkedTraveler, setLinkedTraveler] = useState("");
  const replacement = destination.startsWith("name:") ? destination.slice(5) : undefined;
  const preview = byName ? name.trim() : linkedTraveler;
  const entries = taggedEntries(store, pendingRemove);
  const [removing, setRemoving] = useState(false);

  const [refreshCount, setRefreshCount] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const { refresh, tripId, isGuest } = store;
  const canInvite = store.canWrite && !store.isGuest && session.isSignedIn;
  const busy = inviting || removing || refreshing;
  const activeEmails = new Set(members.map(member => member.email?.toLowerCase()));
  const pending = invites.filter(invite => !invite.accepted_at && !activeEmails.has(invite.email.toLowerCase())
    && (!invite.expires_at || Date.parse(invite.expires_at) > Date.now()));

  useEffect(() => {
    setToken(trip?.share_token ?? null);
  }, [trip?.share_token]);

  useEffect(() => {
    if (isGuest || !session.isSignedIn) return;
    const controller = new AbortController();
    const { signal } = controller;
    setInvitesError(null);
    setRefreshing(true);
    async function loadPeople() {
      if (canInvite) {
        try {
          const rows = await session.api.invites(tripId);
          if (!signal.aborted) setInvites(rows);
        } catch (caught) {
          if (!signal.aborted) setInvitesError(caught instanceof Error ? caught.message : "Invites couldn't load.");
        }
      }
      // Someone may have joined since the workspace opened. Load the roster
      // after invitations so an accepted invite never disappears between reads.
      if (signal.aborted) return;
      try {
        await refresh(signal);
      } catch (caught) {
        if (!signal.aborted) setInvitesError(caught instanceof Error ? caught.message : "People couldn't load.");
      } finally {
        if (!signal.aborted) setRefreshing(false);
      }
    }
    void loadPeople();
    return () => controller.abort();
  }, [canInvite, isGuest, refresh, refreshCount, session.api, session.isSignedIn, tripId]);

  const publicLink = shareUrl(token);
  const owner = canInvite && store.role === "owner";

  async function copy(text: string, message = "Link copied") {
    try {
      await navigator.clipboard.writeText(text);
      if (text === publicLink) setCopied(true);
      toast(message, "success");
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      toast("Couldn't copy automatically. Select the link and copy it.", "error");
    }
  }

  async function regenerate() {
    setRegenerating(true);
    try {
      const result = await session.api.shareLink(store.tripId);
      setToken(result.share_token);
      setRegenerateOpen(false);
      toast("New share link created. The old link no longer works.", "success");
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't create a new link.", "error");
    } finally {
      setRegenerating(false);
    }
  }

  async function addPerson(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !store.canWrite) return;
    setInviteError(null);
    if (byName) {
      const trimmed = name.trim();
      if (members.some(m => memberName(m).toLowerCase() === trimmed.toLowerCase())) {
        return setInviteError("That name is already on an account here. Use a different name or initial for another traveler.");
      }
      if (!trimmed) return setInviteError("Enter a traveler’s name.");
      setInviting(true);
      try {
        await store.updateTrip({ travelers: [...guests, trimmed] });
        setName("");
        toast(`${trimmed} added to the trip`, "success");
      } catch (caught) {
        setInviteError(caught instanceof Error ? caught.message : "Couldn't add this traveler.");
      } finally {
        setInviting(false);
      }
      return;
    }
    if (!canInvite) return;
    const clean = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
      setInviteError("Enter a valid email address.");
      return;
    }
    if (activeEmails.has(clean)) {
      return setInviteError("That person already has access to this trip.");
    }
    if (pending.some(invite => invite.email.toLowerCase() === clean)) {
      return setInviteError("An invitation is already pending for this address.");
    }
    setInviting(true);
    try {
      const created = await session.api.invite(store.tripId, clean, role, linkedTraveler || undefined);
      setLinkedTraveler("");
      setInvites((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      setEmail("");
      toast(created.email_delivered ? `Invite sent to ${clean}` : "Invite saved. Email wasn’t sent. Copy the invite link below to share it.", created.email_delivered ? "success" : "info");
    } catch (caught) {
      setInviteError(caught instanceof Error ? caught.message : "Couldn't send the invite.");
    } finally {
      setInviting(false);
    }
  }

  async function removePerson() {
    if (!pendingRemove || busy || !store.canWrite) return;
    setRemoving(true);
    try {
      if (destination !== "keep" && pendingRemove.kind !== "invite") {
        const source = pendingRemove.kind === "member" ? { member: pendingRemove.member.user_id } : { traveler: pendingRemove.name };
        await session.api.transferEntries(tripId, source, destination === "orphan" || replacement ? null : destination, replacement);
        setLinkedTraveler("");
        setRefreshCount(n => n + 1);
        toast("Trip updated", "success");
        return;
      }
      switch (pendingRemove.kind) {
        case "invite": {
          const { invite } = pendingRemove;
          await session.api.deleteInvite(store.tripId, invite.id);
          setInvites(current => current.filter(item => item.id !== invite.id));
          toast("Invite withdrawn", "success");
          break;
        }
        case "member": {
          const { member } = pendingRemove;
          await store.removeMember(member.user_id);
          setInvites(current => current.filter(item => item.email.toLowerCase() !== member.email?.toLowerCase()));
          toast("Member removed", "success");
          break;
        }
        case "traveler":
          await store.updateTrip({ travelers: guests.filter(item => item !== pendingRemove.name) });
          setLinkedTraveler("");
          setRefreshCount(n => n + 1);
          toast("Traveler removed", "success");
          break;
      }
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't remove this person.", "error");
      if (caught instanceof ApiRequestError && ["invite_not_pending", "member_not_found"].includes(caught.code)) {
        setRefreshCount(count => count + 1);
      }
    } finally {
      setDestination("keep");
      setPendingRemove(null);
      setRemoving(false);
    }
  }

  const count = members.length + guests.length;
  return (
    <div className="tool-page share-page">
      <header className="tool-heading">
        <div>
          <p className="context-line">{trip?.title}</p>
          <h1>Share this trip</h1>
        </div>
      </header>
      <div className="share-layout">
        <div className="share-main">
          {store.canWrite && (
            <section className="invite-card" aria-labelledby="invite-heading">
              <div className="section-heading section-heading--compact">
                <h2 id="invite-heading">{store.isGuest ? "Add a traveler" : "Add people"}</h2>
              </div>
              {canInvite && (
                <div className="segmented" role="group" aria-label="How to add people">
                  <button type="button" aria-pressed={!byName} className={!byName ? "is-active" : ""} onClick={() => { setByName(false); setInviteError(null); }} disabled={busy}>
                    <Mail size={16} /> Invite by email
                  </button>
                  <button type="button" aria-pressed={byName} className={byName ? "is-active" : ""} onClick={() => { setByName(true); setInviteError(null); }} disabled={busy}>
                    <UserPlus size={16} /> Add by name
                  </button>
                </div>
              )}
              <p className="quiet-note">{byName
                ? "Save a name for tickets and payments. This won’t send an email or give them access to the trip."
                : "They can join by signing in with this email, even if they don’t have an account yet."}</p>
              {!byName && guests.length > 0 && <label className="field">
                <span className="field__label">Link on acceptance</span>
                <select value={linkedTraveler} disabled={busy} onChange={event => setLinkedTraveler(event.target.value)}>
                  <option value="">New member</option>
                  {guests.map(g => <option key={g} value={g}>{g}</option>)}
                </select>
              </label>}
              {preview && <EntryList rows={taggedEntries(store, { kind: "traveler", name: preview })} />}
              <form className={byName ? "invite-form invite-form--name" : "invite-form"} onSubmit={addPerson}>
                {byName ? (
                  <label className="field">
                    <span className="field__label">Traveler name</span>
                    <input key="name" value={name} onChange={event => setName(event.target.value)} maxLength={100} placeholder="Alex Rivera" disabled={busy} required />
                  </label>
                ) : (
                  <>
                    <label className="field">
                      <span className="field__label">Email address</span>
                      <input type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="friend@example.com" disabled={busy} required />
                    </label>
                    <label className="field">
                      <span className="field__label">Access</span>
                      <select value={role} onChange={event => setRole(event.target.value as "editor" | "viewer")} disabled={busy}>
                        <option value="editor">Can edit</option>
                        <option value="viewer">View only</option>
                      </select>
                    </label>
                  </>
                )}
                <button type="submit" className="button button--primary" disabled={busy}>
                  {byName ? <UserPlus size={16} /> : <Send size={16} />}
                  {byName ? inviting ? "Adding…" : "Add traveler" : inviting ? "Inviting…" : "Send invite"}
                </button>
              </form>
              {inviteError && <p className="form-error" role="alert">{inviteError}</p>}
            </section>
          )}

          <section className="members-card" aria-labelledby="members-heading">
            <div className="section-heading section-heading--compact">
              <h2 id="members-heading">On this trip</h2>
              <span className="quiet-note">{count} {count === 1 ? "person" : "people"}</span>
            </div>
            <div className="member-list">
              {members.map(member => {
                const isYou = member.user_id === store.currentUserId;
                const name = memberName(member);
                const removable = owner && !isYou && member.role !== "owner" && member.user_id !== trip?.owner_id;
                return (
                  <PersonRow key={member.user_id} name={name} avatarName={memberName(member)} detail={[isYou && !isGuest && "Your account", member.email !== name && member.email].filter(Boolean).join(" · ")}
                    role={member.role} disabled={busy}
                    onRemove={removable ? () => setPendingRemove({ kind: "member", member }) : undefined} />
                );
              })}
              {guests.map(name => (
                <PersonRow key={`name-${name}`} name={name} role="traveler" detail={canInvite ? "Placeholder · Use … to link" : "Placeholder"} disabled={busy}
                  onRemove={store.canWrite ? () => setPendingRemove({ kind: "traveler", name }) : undefined} />
              ))}
            </div>
            {!store.canWrite && <p className="quiet-note">{store.offline ? "Reconnect to manage people." : "You have view-only access."}</p>}
          </section>

          {canInvite && pending.length > 0 && (
            <section className="pending-card" aria-labelledby="pending-heading">
              <div className="section-heading section-heading--compact">
                <div>
                  <h2 id="pending-heading">Pending invites</h2>
                  <p className="quiet-note">{pending.length} waiting for a response.</p>
                </div>
              </div>
              <div className="pending-list">
                {pending.map((invite) => {
                  const inviteLink = invite.token ? `${API_URL}/invite/${invite.token}` : null;
                  return (
                    <div className="pending-row" key={invite.id}>
                      <span className="pending-row__avatar"><Mail size={15} /></span>
                      <span className="pending-row__copy">
                        <strong>{invite.traveler && `${invite.traveler} · `}{invite.email}</strong>
                        <small>{invite.role === "viewer" ? "Can view" : "Can edit"} · Expires {invite.expires_at ? fmtDate(invite.expires_at.slice(0, 10)) : "later"}</small>
                      </span>
                      {inviteLink && (
                        <button type="button" className="text-link" onClick={() => void copy(inviteLink, "Invite link copied")}>
                          Copy invite link
                        </button>
                      )}
                      <button type="button" className="icon-button icon-button--quiet is-danger" disabled={busy} onClick={() => setPendingRemove({ kind: "invite", invite })} aria-label={`Withdraw invite for ${invite.email}`} title="Withdraw invite">
                        <Trash2 size={15} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {invitesError && <p className="inline-error" role="alert">
            {invitesError} <button type="button" className="text-link" disabled={busy}
              onClick={() => setRefreshCount(count => count + 1)}>Refresh people</button>
          </p>}
        </div>
        {store.isGuest ? (
          <div className="share-guest-card">
            <span className="share-guest-card__icon"><Users size={28} /></span>
            <p className="context-line">Guest plan</p>
            <h2>Sign in to invite the group</h2>
            <p>Your guest trip is safe on this device. Create a free account to copy it in, invite people, and use your private layer.</p>
            <div className="share-guest-card__actions">
              <button type="button" className="button button--primary" onClick={session.signIn}>Sign in or create an account</button>
              <button type="button" className="button button--secondary" onClick={() => window.print()}>Print the itinerary</button>
            </div>
            <p className="quiet-note">You can still print or export this guest trip from the Notes tab.</p>
          </div>
        ) : (
          <section className="share-link-card" aria-labelledby="share-link-heading">
            <div className="share-link-card__head">
              <span className="share-link-card__icon"><Link2 size={18} /></span>
              <div>
                <h2 id="share-link-heading">Public link</h2>
                <p>Anyone with this link can see the itinerary. They can't edit it.</p>
              </div>
            </div>
            {publicLink ? (
              <>
                <div className="copy-field">
                  <input readOnly value={publicLink} aria-label="Public trip link" onFocus={(event) => event.currentTarget.select()} />
                  <button type="button" className="button button--ink button--small" onClick={() => void copy(publicLink)}>
                    {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className="share-link-card__actions">
                  <a href={publicLink} target="_blank" rel="noreferrer" className="text-link"><ExternalLink size={14} /> Preview the public page</a>
                  {owner && (
                    <button type="button" className="text-link danger-link" onClick={() => setRegenerateOpen(true)}>
                      <RefreshCw size={14} /> Make a new link
                    </button>
                  )}
                </div>
                <p className="quiet-note">
                  {owner
                    ? "Making a new link turns the current one off for everyone who has it."
                    : "Only the trip owner can replace the public link."}
                </p>
              </>
            ) : (
              <p className="quiet-note">A public link hasn't been created for this trip yet.</p>
            )}
          </section>
        )}
      </div>

      <ConfirmDialog
        open={regenerateOpen}
        onClose={() => setRegenerateOpen(false)}
        onConfirm={regenerate}
        title="Make a new public link?"
        message="The current link will stop working for everyone who has it. Anyone you invite by email stays on the trip."
        confirmLabel="Make a new link"
        destructive
        busy={regenerating}
      />
      {pendingRemove && (
        <Dialog open title={pendingRemove.kind === "traveler" ? "Manage traveler" : removalDetails(pendingRemove).title}
          onClose={() => { if (!removing) { setPendingRemove(null); setDestination("keep"); } }}
          footer={<button type="button" className="button button--danger" disabled={busy} onClick={removePerson}>
            {replacement ? "Transfer and remove" : pendingRemove.kind === "traveler" && !["keep", "orphan"].includes(destination)
              ? "Link account" : removalDetails(pendingRemove).confirmLabel}
          </button>}>
          <p className="dialog__message">{removalDetails(pendingRemove).message}</p>
          {pendingRemove.kind !== "invite" && <>
            {pendingRemove.kind === "traveler" && pending.some(i => i.traveler === pendingRemove.name) &&
              <p>The invitation stays active unless you withdraw it.</p>}
            <EntryList rows={entries} />
            {!isGuest && <label className="field">
              <span className="field__label">What happens to these entries?</span>
              <select value={destination} disabled={busy} onChange={event => setDestination(event.target.value)}>
                <option value="keep">Keep history unchanged</option>
                {entries.length > 0 && <option value="orphan">Leave unassigned</option>}
                {pendingRemove.kind === "traveler" && entries.length > 0 && guests.filter(g => g !== pendingRemove.name)
                  .map(g => <option key={g} value={`name:${g}`}>Transfer to {g} · Placeholder</option>)}
                {members.filter(m => pendingRemove.kind !== "member" || m.user_id !== pendingRemove.member.user_id)
                  .map(m => <option key={m.user_id} value={m.user_id}>
                    {pendingRemove.kind === "traveler" ? "Link to" : "Transfer to"} {memberName(m)} {m.user_id === store.currentUserId ? "(your account)" : m.email}
                  </option>)}
              </select>
              <span className="field__hint">Unassigned payments stay in trip totals.</span>
            </label>}
          </>}
        </Dialog>
      )}
    </div>
  );
}

const roleLabels = { owner: "Owner", viewer: "View only", editor: "Editor", traveler: "No access" };

function PersonRow({ name, avatarName, detail, role, onRemove, disabled }: {
  name: string;
  avatarName?: string;
  detail?: string | null;
  role: keyof typeof roleLabels;
  onRemove?: () => void;
  disabled: boolean;
}) {
  return (
    <div className="member-row">
      <Avatar name={avatarName ?? name} size="sm" />
      <span className="member-row__copy">
        <strong>{name}</strong>
        {detail && <small>{detail}</small>}
      </span>
      <span className={`member-role member-role--${role}`}>{roleLabels[role]}</span>
      {onRemove && (
        <button type="button" className="icon-button icon-button--quiet is-danger" disabled={disabled}
          onClick={onRemove} aria-label={`Manage ${name}`} title="Manage traveler">
          <Ellipsis size={17} />
        </button>
      )}
    </div>
  );
}
