import { useEffect, useSyncExternalStore } from "react";
import type { Bundle } from "../types";
import { ApiRequestError } from "./api";

/**
 * Features that need Worker routes newer than some deployed Workers. This is
 * the one place that decides whether the Worker has them; the UI reads it and
 * hides a missing feature instead of showing an error.
 *
 * - files: the bundle carries `attachments`
 * - fileEdits: PATCH /v1/trips/:id/attachments/:id
 * - devices: /v1/device/* (connected computers and bot tokens)
 * - updates: GET /v1/updates
 *
 * Everything is assumed present until the Worker shows otherwise. A route
 * capability marked missing is forgotten when a screen using it mounts again
 * at least `REPROBE_AFTER_MS` later, so the next request probes the Worker
 * once more and a fresh deploy is picked up without a reload. `files` is
 * re-read from every bundle instead.
 */
export type Capability = "files" | "fileEdits" | "devices" | "updates";

/** When each capability was last marked missing. */
const missing = new Map<Capability, number>();
const REPROBE_AFTER_MS = 60_000;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function supports(capability: Capability): boolean {
  return !missing.has(capability);
}

export function setSupported(capability: Capability, supported: boolean): void {
  if (supports(capability) === supported) return;
  if (supported) missing.delete(capability);
  else missing.set(capability, Date.now());
  for (const listener of listeners) listener();
}

/** Assume a route is back if it was marked missing a while ago, so it is asked again. */
function reprobeIfStale(capability: Capability): void {
  if (capability === "files") return;
  const markedAt = missing.get(capability);
  if (markedAt !== undefined && Date.now() - markedAt >= REPROBE_AFTER_MS) setSupported(capability, true);
}

/** Whether the Worker has the feature. Mounting re-probes a stale "missing". */
export function useCapability(capability: Capability): boolean {
  useEffect(() => reprobeIfStale(capability), [capability]);
  return useSyncExternalStore(subscribe, () => supports(capability), () => true);
}

/** Thrown by `requestFeature` when the Worker has no route for the feature. */
export class UnsupportedFeatureError extends Error {
  constructor() {
    super("This isn't available yet.");
    this.name = "UnsupportedFeatureError";
  }
}

export function isUnsupported(error: unknown): error is UnsupportedFeatureError {
  return error instanceof UnsupportedFeatureError;
}

/**
 * The Worker answers "No such route." for unmatched paths. A 404 for a missing
 * record (a bad device code, a deleted file) is not this.
 */
function isMissingRoute(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 404 && error.message === "No such route.";
}

/**
 * Run a request that belongs to a feature. A missing route marks the feature
 * unsupported and throws `UnsupportedFeatureError`, which callers treat as
 * "hide it", never as an error to show.
 */
export async function requestFeature<T>(capability: Capability, request: () => Promise<T>): Promise<T> {
  try {
    const result = await request();
    setSupported(capability, true);
    return result;
  } catch (caught) {
    if (isMissingRoute(caught)) {
      setSupported(capability, false);
      throw new UnsupportedFeatureError();
    }
    throw caught;
  }
}

/** Older Workers send bundles without an `attachments` array. */
export function noteBundle(bundle: Bundle): void {
  setSupported("files", Array.isArray(bundle.attachments));
}
