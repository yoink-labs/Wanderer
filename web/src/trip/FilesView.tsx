import { ExternalLink, FileText, FolderOpen, Image as ImageIcon, Link2, Pencil, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { useSession } from "../auth/session";
import { ConfirmDialog, Dialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { useCapability } from "../lib/capabilities";
import { shortInstant } from "../lib/dates";
import { money } from "../lib/format";
import type { Attachment, AttachmentKind, AttachmentPatch } from "../types";
import { ATTACHMENT_KINDS, FilePickerButton, KIND_LABELS, formatBytes, kindLabel, uploadAll } from "./Attachments";
import type { TripStore } from "./useTripStore";

export function FilesView({ store }: { store: TripStore }) {
  const session = useSession();
  const { toast } = useToast();
  const canEditFiles = useCapability("fileEdits");
  const [filter, setFilter] = useState<AttachmentKind | "all">("all");
  const [uploadKind, setUploadKind] = useState<AttachmentKind>("document");
  const [uploading, setUploading] = useState(false);
  const [editing, setEditing] = useState<Attachment | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Attachment | null>(null);
  const [deleting, setDeleting] = useState(false);
  const filterId = useId();
  const kindId = useId();

  const linkLabel = useLinkLabels(store);
  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const file of store.files) {
      const kind = file.kind ?? "document";
      result.set(kind, (result.get(kind) ?? 0) + 1);
    }
    return result;
  }, [store.files]);
  const shown = filter === "all" ? store.files : store.files.filter((file) => (file.kind ?? "document") === filter);

  if (!store.filesAvailable) {
    return (
      <div className="tool-page files-page">
        <header className="tool-heading">
          <div>
            <p className="context-line">Tickets, receipts & documents</p>
            <h1>Files</h1>
          </div>
        </header>
        <div className="tool-empty">
          <span><FolderOpen size={24} /></span>
          {store.isGuest ? (
            <>
              <h2>Files need an account</h2>
              <p>Guest plans stay on this device. Sign in to keep confirmations, tickets and receipts with the trip.</p>
              <button type="button" className="button button--primary" onClick={session.signIn}>Sign in</button>
            </>
          ) : (
            <>
              <h2>Files aren't here yet</h2>
              <p>Trip files will show up here once they're available for your account.</p>
            </>
          )}
        </div>
      </div>
    );
  }

  async function upload(picked: File[]) {
    setUploading(true);
    try {
      const result = await uploadAll(store, picked, { kind: uploadKind });
      if (result.uploaded) toast(result.uploaded === 1 ? "File added" : `${result.uploaded} files added`, "success");
      if (result.failed.length) toast(result.failed.join(" "), "error");
    } finally {
      setUploading(false);
    }
  }

  async function remove() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await store.deleteFile(pendingDelete.id);
      toast("File removed", "success");
      setPendingDelete(null);
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't remove this file.", "error");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="tool-page files-page">
      <header className="tool-heading">
        <div>
          <p className="context-line">Tickets, receipts & documents</p>
          <h1>Files</h1>
          <p>Everything attached to this trip, from booking confirmations to receipts. Link a file to the booking, expense or place it belongs to.</p>
        </div>
        <div className="files-upload">
          <label className="field files-upload__kind" htmlFor={kindId}>
            <span className="field__label">Add as</span>
            <select id={kindId} value={uploadKind} onChange={(event) => setUploadKind(event.target.value as AttachmentKind)} disabled={!store.canWrite}>
              {ATTACHMENT_KINDS.map((kind) => <option value={kind} key={kind}>{KIND_LABELS[kind]}</option>)}
            </select>
          </label>
          <FilePickerButton onPick={(picked) => void upload(picked)} label="Add files" disabled={!store.canWrite} busy={uploading} className="button button--primary" />
        </div>
      </header>

      <section className="booking-section" aria-labelledby="files-heading">
        <div className="section-heading section-heading--compact files-toolbar">
          <h2 id="files-heading">All files</h2>
          <label className="files-filter" htmlFor={filterId}>
            <span className="field__label">Kind</span>
            <select id={filterId} value={filter} onChange={(event) => setFilter(event.target.value as AttachmentKind | "all")}>
              <option value="all">All kinds ({store.files.length})</option>
              {ATTACHMENT_KINDS.filter((kind) => counts.get(kind)).map((kind) => (
                <option value={kind} key={kind}>{KIND_LABELS[kind]} ({counts.get(kind)})</option>
              ))}
            </select>
          </label>
        </div>

        {store.files.length === 0 ? (
          <div className="tool-empty tool-empty--inline">
            <span><FolderOpen size={22} /></span>
            <h3>No files yet</h3>
            <p>Add a booking confirmation, a boarding pass or a receipt photo. Files you attach to bookings and expenses show up here too.</p>
          </div>
        ) : shown.length === 0 ? (
          <p className="quiet-note">No files of this kind.</p>
        ) : (
          <ul className="file-rows file-rows--table">
            {shown.map((file) => {
              const links = linkLabel(file);
              return (
                <li className="file-row" key={file.id}>
                  <span className="file-row__icon" aria-hidden="true">
                    {file.mime_type?.startsWith("image/") ? <ImageIcon size={16} /> : <FileText size={16} />}
                  </span>
                  <span className="file-row__copy">
                    <strong>{file.name}</strong>
                    <small>{[formatBytes(file.size_bytes), shortInstant(file.created_at)].filter(Boolean).join(" · ")}</small>
                    <small className="file-row__links">
                      <Link2 size={12} aria-hidden="true" />
                      {links.length ? links.join(" · ") : "Not linked"}
                    </small>
                    {file.note && <small>{file.note}</small>}
                  </span>
                  <span className="status-chip status-chip--past file-row__kind">{kindLabel(file.kind)}</span>
                  <span className="file-row__actions">
                    <button
                      type="button"
                      className="icon-button icon-button--quiet"
                      onClick={() => void store.openFile(file.id).catch((caught) => toast(caught instanceof Error ? caught.message : "Couldn't open this file.", "error"))}
                      aria-label={`Open ${file.name}`}
                      title="Open"
                    >
                      <ExternalLink size={15} />
                    </button>
                    {canEditFiles && (
                      <button
                        type="button"
                        className="icon-button icon-button--quiet"
                        onClick={() => setEditing(file)}
                        disabled={!store.canWrite}
                        aria-label={`Edit ${file.name}`}
                        title="Kind and links"
                      >
                        <Pencil size={15} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-button icon-button--quiet is-danger"
                      onClick={() => setPendingDelete(file)}
                      disabled={!store.canWrite}
                      aria-label={`Remove ${file.name}`}
                      title="Remove"
                    >
                      <Trash2 size={15} />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <FileEditDialog file={editing} onClose={() => setEditing(null)} store={store} />
      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={remove}
        title="Remove this file?"
        message={pendingDelete ? `${pendingDelete.name} will be deleted for everyone on the trip.` : ""}
        confirmLabel="Remove file"
        destructive
        busy={deleting}
      />
    </div>
  );
}

function useLinkLabels(store: TripStore) {
  return useMemo(() => {
    const reservations = new Map((store.bundle?.reservations ?? []).map((item) => [item.id, item.title]));
    const expenses = new Map((store.bundle?.expenses ?? []).map((item) => [item.id, item.title]));
    const places = new Map((store.bundle?.places ?? []).map((item) => [item.id, item.name]));
    return (file: Attachment): string[] => {
      const labels: string[] = [];
      if (file.reservation_id) labels.push(`Booking: ${reservations.get(file.reservation_id) ?? "removed booking"}`);
      if (file.expense_id) labels.push(`Expense: ${expenses.get(file.expense_id) ?? "removed expense"}`);
      if (file.place_id) labels.push(`Place: ${places.get(file.place_id) ?? "removed place"}`);
      return labels;
    };
  }, [store.bundle?.expenses, store.bundle?.places, store.bundle?.reservations]);
}

function FileEditDialog({ file, onClose, store }: { file: Attachment | null; onClose: () => void; store: TripStore }) {
  const { toast } = useToast();
  const formId = useId();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<AttachmentKind>("document");
  const [reservationId, setReservationId] = useState("");
  const [expenseId, setExpenseId] = useState("");
  const [placeId, setPlaceId] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const currency = store.bundle?.trip.currency ?? "USD";

  useEffect(() => {
    if (!file) return;
    setName(file.name);
    setKind(ATTACHMENT_KINDS.includes(file.kind as AttachmentKind) ? (file.kind as AttachmentKind) : "document");
    setReservationId(file.reservation_id ?? "");
    setExpenseId(file.expense_id ?? "");
    setPlaceId(file.place_id ?? "");
    setNote(file.note ?? "");
    setError(null);
  }, [file]);

  if (!file) return null;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!file) return;
    setError(null);
    if (!name.trim()) {
      setError("The file needs a name.");
      return;
    }
    const patch: AttachmentPatch = {};
    if (name.trim() !== file.name) patch.name = name.trim();
    if (kind !== (file.kind ?? "document")) patch.kind = kind;
    if ((reservationId || null) !== (file.reservation_id ?? null)) patch.reservation_id = reservationId || null;
    if ((expenseId || null) !== (file.expense_id ?? null)) patch.expense_id = expenseId || null;
    if ((placeId || null) !== (file.place_id ?? null)) patch.place_id = placeId || null;
    if ((note.trim() || null) !== (file.note ?? null)) patch.note = note.trim() || null;
    if (!Object.keys(patch).length) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      await store.updateFile(file.id, patch);
      toast("File updated", "success");
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn't update this file.");
    } finally {
      setSaving(false);
    }
  }

  // Only shared bookings can carry files; private ones live in the personal layer.
  const reservations = store.bundle?.reservations ?? [];
  const expenses = store.bundle?.expenses ?? [];
  const places = store.bundle?.places ?? [];

  return (
    <Dialog
      open
      onClose={onClose}
      title="File details"
      description="Change what kind of file this is and what it belongs to."
      footer={
        <>
          <button type="button" className="button button--secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" form={`file-form-${formId}`} className="button button--primary" disabled={saving || !store.canWrite}>
            {saving ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <form id={`file-form-${formId}`} className="dialog-form" onSubmit={save}>
        <label className="field">
          <span className="field__label">Name</span>
          <input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="field">
          <span className="field__label">Kind</span>
          <select value={kind} onChange={(event) => setKind(event.target.value as AttachmentKind)}>
            {ATTACHMENT_KINDS.map((item) => <option value={item} key={item}>{KIND_LABELS[item]}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="field__label">Booking</span>
          <select value={reservationId} onChange={(event) => setReservationId(event.target.value)}>
            <option value="">Not linked</option>
            {reservations.map((item) => <option value={item.id} key={item.id}>{item.title}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="field__label">Expense</span>
          <select value={expenseId} onChange={(event) => setExpenseId(event.target.value)}>
            <option value="">Not linked</option>
            {expenses.map((item) => (
              <option value={item.id} key={item.id}>{item.title} · {money(item.amount, item.currency || currency)}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label">Place</span>
          <select value={placeId} onChange={(event) => setPlaceId(event.target.value)}>
            <option value="">Not linked</option>
            {places.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="field__label">Note <span className="field__optional">optional</span></span>
          <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Seat 14A, printed copy in the blue folder…" />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}
