import { useCallback, useMemo } from "react";
import type { WandererApi } from "../lib/api";
import { isUnsupported, requestFeature, useCapability } from "../lib/capabilities";
import type { Attachment, AttachmentLinks, AttachmentPatch, Bundle } from "../types";

/** The Worker's upload cap (UPLOAD_LIMIT_BYTES in worker/src/index.ts). */
export const UPLOAD_LIMIT_BYTES = 10_000_000;

export interface TripFiles {
  /**
   * Files need an account and a Worker that returns attachments in the bundle.
   * False for guest plans and for older Workers, so file UI stays hidden.
   */
  filesAvailable: boolean;
  files: Attachment[];
  uploadFile: (file: File, links?: AttachmentLinks, options?: { reload?: boolean }) => Promise<Attachment>;
  updateFile: (id: string, patch: AttachmentPatch) => Promise<void>;
  deleteFile: (id: string) => Promise<void>;
  fileUrl: (id: string) => Promise<string>;
  readFile: (id: string, signal: AbortSignal) => Promise<Blob>;
  reloadFiles: () => Promise<void>;
}

/** The trip's file actions, composed into `useTripStore`. */
export function useTripFiles({
  api,
  tripId,
  isGuest,
  isSignedIn,
  offline,
  bundle,
  ensureWritable,
  afterMutation,
}: {
  api: WandererApi;
  tripId: string;
  isGuest: boolean;
  isSignedIn: boolean;
  offline: boolean;
  bundle: Bundle | null;
  ensureWritable: () => void;
  /** Re-fetches the bundle quietly. */
  afterMutation: () => Promise<void>;
}): TripFiles {
  const filesSupported = useCapability("files");
  const filesAvailable = !isGuest && isSignedIn && Boolean(bundle) && filesSupported;
  const files = useMemo(() => bundle?.attachments ?? [], [bundle?.attachments]);

  const requireFiles = useCallback(() => {
    if (isGuest) throw new Error("Files need an account. Sign in to attach them.");
    if (offline) throw new Error("You're offline. Reconnect to change files.");
  }, [isGuest, offline]);

  const uploadFile = useCallback(
    async (file: File, links: AttachmentLinks = {}, options: { reload?: boolean } = {}) => {
      requireFiles();
      ensureWritable();
      if (file.size > UPLOAD_LIMIT_BYTES) throw new Error(`${file.name} is larger than 10 MB.`);
      const created = await api.uploadAttachment(tripId, file, links);
      if (options.reload !== false) await afterMutation();
      return created;
    },
    [afterMutation, api, ensureWritable, requireFiles, tripId],
  );

  const updateFile = useCallback(
    async (id: string, patch: AttachmentPatch) => {
      requireFiles();
      ensureWritable();
      try {
        await requestFeature("fileEdits", () => api.updateAttachment(tripId, id, patch));
      } catch (caught) {
        if (isUnsupported(caught)) throw new Error("Editing files isn't available yet.");
        throw caught;
      }
      await afterMutation();
    },
    [afterMutation, api, ensureWritable, requireFiles, tripId],
  );

  const deleteFile = useCallback(
    async (id: string) => {
      requireFiles();
      ensureWritable();
      await api.deleteAttachment(tripId, id);
      await afterMutation();
    },
    [afterMutation, api, ensureWritable, requireFiles, tripId],
  );

  const fileUrl = useCallback(async (id: string) => {
    requireFiles();
    return (await api.attachmentUrl(tripId, id)).url;
  }, [api, requireFiles, tripId]);

  const readFile = useCallback(async (id: string, signal: AbortSignal) => {
    const url = await fileUrl(id);
    const response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
    if (!response.ok) throw new Error("Couldn't read this file.");
    return response.blob();
  }, [fileUrl]);

  const reloadFiles = useCallback(async () => {
    if (isGuest) return;
    await afterMutation();
  }, [afterMutation, isGuest]);

  return { filesAvailable, files, uploadFile, updateFile, deleteFile, fileUrl, readFile, reloadFiles };
}
