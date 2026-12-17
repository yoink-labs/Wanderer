import { expenseIds } from "../../../worker/shared/tripCosts";
import { PreviewButton } from "./FilePreview";
import { FileText, Image as ImageIcon, LoaderCircle, Paperclip, Trash2, Unlink } from "lucide-react";
import { useRef, useState } from "react";
import { Dialog } from "../components/Dialog";
import { useToast } from "../components/Toast";
import { shortInstant } from "../lib/dates";
import type { Attachment, AttachmentKind, AttachmentLinks } from "../types";
import type { TripStore } from "./useTripStore";

export const ATTACHMENT_KINDS: AttachmentKind[] = ["confirmation", "ticket", "boarding_pass", "receipt", "insurance", "id", "document"];

export const KIND_LABELS: Record<AttachmentKind, string> = {
  confirmation: "Confirmation",
  ticket: "Ticket",
  boarding_pass: "Boarding pass",
  receipt: "Receipt",
  insurance: "Insurance",
  id: "ID",
  document: "Document",
};

export function kindLabel(kind: string | null | undefined): string {
  return KIND_LABELS[(kind ?? "document") as AttachmentKind] ?? "Document";
}

export function formatBytes(size: number | null | undefined): string {
  if (!size || size <= 0) return "";
  if (size < 1000) return `${size} B`;
  if (size < 1_000_000) return `${Math.round(size / 1000)} KB`;
  return `${(size / 1_000_000).toFixed(1)} MB`;
}

/**
 * Photos, PDFs and booking documents. Not `image/*` (that admits SVG) and no
 * HTML: files the browser would run as a page don't belong in the picker.
 */
export const FILE_ACCEPT = [
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif", ".heic", ".heif",
  "application/pdf", ".pdf", ".eml", ".ics", ".pkpass", ".txt", ".md",
].join(",");

/** A button that opens the system file picker. Keyboard reachable, unlike a bare label. */
export function FilePickerButton({
  onPick,
  label,
  disabled,
  busy,
  multiple = true,
  className = "button button--secondary button--small",
}: {
  onPick: (files: File[]) => void;
  label: string;
  disabled?: boolean;
  busy?: boolean;
  multiple?: boolean;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className={className} onClick={() => input.current?.click()} disabled={disabled || busy}>
        {busy ? <LoaderCircle size={15} className="spin" /> : <Paperclip size={15} />}
        {busy ? "Uploading…" : label}
      </button>
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        accept={FILE_ACCEPT}
        multiple={multiple}
        onChange={(event) => {
          const picked = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (picked.length) onPick(picked);
        }}
      />
    </>
  );
}

/** Rows of files with View and an inline two-step Remove. */
export function FileRows({
  store,
  files,
  emptyLabel,
  showKind = true,
  links,
}: {
  store: TripStore;
  files: Attachment[];
  emptyLabel: string;
  showKind?: boolean;
  links: AttachmentLinks;
}) {
  const { toast } = useToast();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!files.length) return <p className="quiet-note">{emptyLabel}</p>;

  function shared(file: Attachment) {
    const count = expenseIds(file).length + Number(!!file.reservation_id) + Number(!!file.place_id);
    return count > 1;
  }

  async function remove(file: Attachment) {
    setBusyId(file.id);
    try {
      if (links.expense_id && shared(file)) {
        await store.updateFile(file.id, { expense_ids: expenseIds(file).filter(id => id !== links.expense_id) });
        toast("Receipt unlinked from this expense", "success");
      } else if (links.reservation_id && shared(file)) {
        await store.updateFile(file.id, { reservation_id: null });
        toast("File unlinked from this booking", "success");
      } else {
        await store.deleteFile(file.id);
        toast("File removed", "success");
      }
      setConfirmId(null);
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn't remove this file.", "error");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <ul className="file-rows">
      {files.map((file) => (
        <li className="file-row" key={file.id}>
          <span className="file-row__icon" aria-hidden="true">
            {file.mime_type?.startsWith("image/") ? <ImageIcon size={16} /> : <FileText size={16} />}
          </span>
          <span className="file-row__copy">
            <strong>{file.name}</strong>
            <small>
              {[showKind ? kindLabel(file.kind) : null, formatBytes(file.size_bytes), shortInstant(file.created_at)]
                .filter(Boolean)
                .join(" · ")}
            </small>
          </span>
          {confirmId === file.id ? (
            <span className="file-row__confirm">
              <button type="button" className="text-link danger-link" onClick={() => void remove(file)} disabled={busyId === file.id}>
                {busyId === file.id ? "Saving…" : shared(file) ? "Unlink" : "Remove"}
              </button>
              <button type="button" className="text-link muted-link" onClick={() => setConfirmId(null)} disabled={busyId === file.id}>
                Keep
              </button>
            </span>
          ) : (
            <span className="file-row__actions">
              <PreviewButton file={file} store={store} />
              <button
                type="button"
                className="icon-button icon-button--quiet is-danger"
                onClick={() => setConfirmId(file.id)}
                disabled={!store.canWrite}
                aria-label={`${shared(file) ? "Unlink" : "Remove"} ${file.name}`}
                title={shared(file) ? "Unlink here and keep the file on the trip" : "Remove"}
              >
                {shared(file) ? <Unlink size={15} /> : <Trash2 size={15} />}
              </button>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Upload several files in turn with the same links, then refresh the trip once. */
export async function uploadAll(store: TripStore, files: File[], links: AttachmentLinks): Promise<{ uploaded: number; failed: string[] }> {
  const failed: string[] = [];
  let uploaded = 0;
  for (const file of files) {
    try {
      await store.uploadFile(file, links, { reload: false });
      uploaded += 1;
    } catch (caught) {
      failed.push(`${file.name}: ${caught instanceof Error ? caught.message : "upload failed"}`);
    }
  }
  if (uploaded) await store.reloadFiles().catch(() => undefined);
  return { uploaded, failed };
}

/** Files linked to one booking or one expense: view, add, remove. */
export function LinkedFilesDialog({
  open,
  onClose,
  store,
  title,
  description,
  files,
  links,
  addLabel,
  emptyLabel,
}: {
  open: boolean;
  onClose: () => void;
  store: TripStore;
  title: string;
  description: string;
  files: Attachment[];
  links: AttachmentLinks;
  addLabel: string;
  emptyLabel: string;
}) {
  const { toast } = useToast();
  const [uploading, setUploading] = useState(false);

  const candidates = links.expense_id ? store.files.filter(file =>
    (file.kind === "receipt" || expenseIds(file).length) && !expenseIds(file).includes(links.expense_id!)) : [];

  async function attachExisting(id: string) {
    const file = candidates.find(item => item.id === id);
    if (!file || !links.expense_id) return;
    setUploading(true);
    try {
      await store.updateFile(id, { expense_ids: [...expenseIds(file), links.expense_id] });
      toast("Receipt attached", "success");
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : "Couldn’t attach receipt.", "error");
    } finally {
      setUploading(false);
    }
  }

  async function add(picked: File[]) {
    setUploading(true);
    try {
      const result = await uploadAll(store, picked, links);
      if (result.uploaded) toast(result.uploaded === 1 ? "File attached" : `${result.uploaded} files attached`, "success");
      if (result.failed.length) toast(result.failed.join(" "), "error");
    } finally {
      setUploading(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <FilePickerButton onPick={(picked) => void add(picked)} label={addLabel} disabled={!store.canWrite} busy={uploading} className="button button--secondary" />
          <button type="button" className="button button--primary" onClick={onClose}>
            Done
          </button>
        </>
      }
    >
      {store.canWrite && candidates.length > 0 && <label className="field">
        <span className="field__label">Use an existing receipt</span>
        <select value="" disabled={uploading} onChange={event => void attachExisting(event.target.value)}>
          <option value="" disabled>Choose a receipt…</option>
          {candidates.map(file => <option value={file.id} key={file.id}>{file.name}</option>)}
        </select>
      </label>}
      <FileRows store={store} links={links} files={files} emptyLabel={emptyLabel} showKind={links.kind !== "receipt"} />
      <p className="field__hint file-hint">Images, PDFs and booking emails up to 10 MB. Everyone on the trip can open them.</p>
    </Dialog>
  );
}
