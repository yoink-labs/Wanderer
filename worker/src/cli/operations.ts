/**
 * Tool name -> handler. Every handler talks to Wanderer only through the REST
 * routes, run in-process as the authenticated caller (`Dispatch`), so a tool
 * gets exactly the trip permission checks, validation and token scope rules
 * the matching REST call would. Handlers add name resolution, local times,
 * previews for destructive changes and compact, readable results.
 */
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types";
import { serverTools } from "../../../cli/lib/catalog.mjs";
import { ApiError } from "../http";
import { flightReference } from "../flights";
import { fromLocal, localDate, toLocal, validTimeZone } from "../time";
import { pick, pickDay, pickMember, pickTrip, type Row } from "./resolve";
import type { Dispatch, DispatchInit, User } from "../index";

interface OpsEnv {
  MEDIA: R2Bucket;
  APP_SHARE_BASE_URL?: string;
}

const provider = new CfWorkerJsonSchemaValidator();
const validators = new Map(
  serverTools.map((tool) => [tool.name, provider.getValidator<Row>(tool.inputSchema as JsonSchemaType)]),
);
export const toolByName = new Map(serverTools.map((tool) => [tool.name, tool]));

const MAX_BASE64_BYTES = 4 * 1024 * 1024;
const MAX_FETCH_BYTES = 10_000_000;
const FETCH_TYPES = [
  "application/pdf", "image/jpeg", "image/png", "image/heic", "image/heif", "image/webp", "image/gif",
  "text/plain", "text/html", "text/calendar", "message/rfc822", "application/vnd.apple.pkpass", "application/json",
];
const EXTENSION_TYPES: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", heif: "image/heif",
  webp: "image/webp", gif: "image/gif", txt: "text/plain", md: "text/plain", html: "text/html", htm: "text/html",
  ics: "text/calendar", eml: "message/rfc822", pkpass: "application/vnd.apple.pkpass", json: "application/json",
};

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface Bundle {
  trip: Row;
  days: Row[];
  places: Row[];
  lists: Row[];
  reservations: Row[];
  expenses: Row[];
  expense_splits: Row[];
  settlements: Row[];
  checklist: Row[];
  members: Row[];
  personal: { overrides: Row[]; private_places: Row[]; private_reservations: Row[] };
  attachments: Row[];
}

class Ctx {
  plan: { method: string; path: string; body?: unknown; headers?: Record<string, string> }[] = [];
  private bundleCache: Bundle | null = null;
  private tripsCache: Row[] | null = null;

  constructor(
    readonly name: string,
    readonly a: Row,
    readonly env: OpsEnv,
    readonly user: User,
    readonly call: Dispatch,
  ) {}

  get dry(): boolean {
    return this.a.dry_run === true;
  }

  async request<T = any>(method: string, path: string, init: DispatchInit = {}): Promise<T> {
    const response = await this.call(method, path, init);
    const text = await response.text();
    let body: any = undefined;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const error = body?.error ?? {};
      const { code, message, ...details } = error;
      throw new ApiError(response.status, code ?? "request_failed", message ?? `Request failed (${response.status}).`, details);
    }
    return body as T;
  }

  get<T = any>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  /** A write. Under dry_run it is recorded, not sent. */
  async write<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    if (this.dry) {
      this.plan.push({ method, path, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) });
      return { id: "(dry-run)", ...(body && typeof body === "object" && !Array.isArray(body) ? body : {}) } as T;
    }
    this.bundleCache = null;
    return this.request<T>(method, path, { body, headers });
  }

  async trips(): Promise<Row[]> {
    this.tripsCache ??= await this.get<Row[]>("/v1/trips");
    return this.tripsCache;
  }

  async tripId(ref = this.a.trip): Promise<string> {
    if (typeof ref !== "string") throw new ApiError(400, "missing_trip", "Name a trip (or run `wanderer use TRIP`).");
    return String(pickTrip(await this.trips(), ref, new Date().toISOString().slice(0, 10)).id);
  }

  async bundle(): Promise<Bundle> {
    if (!this.bundleCache) {
      const id = await this.tripId();
      this.bundleCache = await this.get<Bundle>(`/v1/trips/${id}/bundle`);
      this.bundleCache.attachments ??= [];
    }
    return this.bundleCache;
  }

  base(b: Bundle): string {
    return `/v1/trips/${b.trip.id}`;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const tz = (b: Bundle) => validTimeZone(b.trip.timezone);
const clear = (value: unknown) => (value === "" ? null : value);
const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

function defined<T extends Row>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) as T;
}

function when(value: string | undefined, b: Bundle, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === "") return null;
  const parsed = fromLocal(value, tz(b));
  if (!parsed) throw new ApiError(400, "invalid_time", `"${field}" must look like 2026-12-20T14:30 or an ISO time.`);
  return parsed;
}

async function revisionOf(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** Destructive tools: preview with a revision, then apply only when yes + the same revision come back. */
async function destructive(ctx: Ctx, action: string, before: unknown, apply: () => Promise<unknown>) {
  const revision = await revisionOf([ctx.name, before]);
  if (!ctx.a.yes || ctx.dry) {
    return { preview: true, action, before, revision, next: "Show this to the person, then resend with yes: true and this revision." };
  }
  if (ctx.a.revision !== revision) {
    throw new ApiError(409, "stale_preview", "The item changed or no revision was sent. Ask for a fresh preview and confirm that.");
  }
  await apply();
  return { applied: true, action };
}

const day = (b: Bundle, ref: string) => pickDay(b.days, ref);
const dayNumber = (b: Bundle, id: string | null | undefined) => {
  const found = b.days.find((d) => d.id === id);
  return found ? Number(found.day_index) + 1 : null;
};

function allPlaces(b: Bundle): Row[] {
  return [...b.places, ...b.personal.private_places.map((p) => ({ ...p, _private: true }))];
}
function allReservations(b: Bundle): Row[] {
  return [...b.reservations, ...b.personal.private_reservations.map((r) => ({ ...r, _private: true }))];
}
const placeRef = (b: Bundle, ref: string) => pick(allPlaces(b), ref, { what: "stop", names: (r) => [r.name] });
const reservationRef = (b: Bundle, ref: string) =>
  pick(allReservations(b), ref, {
    what: "booking",
    names: (r) => [r.title, r.confirmation_code, meta(r).flight_number],
    label: (r) => `${r.title}${r.start_at ? ` (${toLocal(r.start_at, tz(b))})` : ""}`,
  });
const expenseRef = (b: Bundle, ref: string) =>
  pick(b.expenses, ref, { what: "expense", names: (r) => [r.title], label: (r) => `${r.title} ${r.amount} ${r.currency}` });
const listRef = (b: Bundle, ref: string) => pick(b.lists, ref, { what: "list", names: (r) => [r.title] });
const fileRef = (b: Bundle, ref: string) => pick(b.attachments, ref, { what: "file", names: (r) => [r.name] });
const memberRef = (ctx: Ctx, b: Bundle, ref: string) => String(pickMember(b.members, ref, ctx.user.id).user_id);

function meta(row: Row): Row {
  if (row.metadata && typeof row.metadata === "object") return row.metadata;
  if (typeof row.metadata === "string") {
    try {
      return JSON.parse(row.metadata) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

function memberName(b: Bundle, id: string | null | undefined, me?: string): string | null {
  if (!id) return null;
  if (id === me) return "you";
  const member = b.members.find((m) => m.user_id === id);
  return member?.display_name ?? member?.email ?? "former member";
}

function hiddenSet(b: Bundle): Set<string> {
  return new Set(b.personal.overrides.filter((o) => o.hidden).map((o) => `${o.item_type}:${o.item_id}`));
}

// Shaped views ---------------------------------------------------------------

function placeView(b: Bundle, p: Row): Row {
  return defined({
    id: p.id,
    name: p.name,
    day: dayNumber(b, p.day_id),
    day_id: p.day_id ?? null,
    position: p.position,
    category: p.category,
    time_local: toLocal(p.start_time, tz(b)),
    end_local: toLocal(p.end_time, tz(b)) ?? undefined,
    start_time: p.start_time ?? null,
    address: p.address ?? undefined,
    lat: p.lat ?? undefined,
    lng: p.lng ?? undefined,
    notes: p.notes ?? undefined,
    list: b.lists.find((l) => l.id === p.list_id)?.title,
    visited_at: p.visited_at ?? undefined,
    private: p._private ? true : undefined,
    hidden_for_you: hiddenSet(b).has(`place:${p.id}`) ? true : undefined,
  });
}

function reservationView(b: Bundle, r: Row): Row {
  const files = b.attachments.filter((f) => f.reservation_id === r.id);
  return defined({
    id: r.id,
    type: r.type,
    title: r.title,
    provider: r.provider ?? undefined,
    confirmation_code: r.confirmation_code ?? undefined,
    start_at: r.start_at ?? null,
    start_local: toLocal(r.start_at, tz(b)),
    end_at: r.end_at ?? null,
    end_local: toLocal(r.end_at, tz(b)),
    start_location: r.start_location ?? undefined,
    end_location: r.end_location ?? undefined,
    cost: r.cost ?? undefined,
    currency: r.currency ?? undefined,
    notes: r.notes ?? undefined,
    metadata: Object.keys(meta(r)).length ? meta(r) : undefined,
    files: files.length || undefined,
    private: r._private ? true : undefined,
    hidden_for_you: hiddenSet(b).has(`reservation:${r.id}`) ? true : undefined,
  });
}

function fileView(b: Bundle, f: Row): Row {
  return defined({
    id: f.id,
    name: f.name,
    kind: f.kind ?? "document",
    mime_type: f.mime_type,
    size_bytes: f.size_bytes,
    note: f.note ?? undefined,
    reservation: f.reservation_id ? { id: f.reservation_id, title: allReservations(b).find((r) => r.id === f.reservation_id)?.title } : undefined,
    expense: f.expense_id ? { id: f.expense_id, title: b.expenses.find((e) => e.id === f.expense_id)?.title } : undefined,
    place: f.place_id ? { id: f.place_id, name: b.places.find((p) => p.id === f.place_id)?.name } : undefined,
    created_at: f.created_at,
  });
}

// Money (same rules as the web app's lib/money.ts) -----------------------------

function equalShares(amount: number, ids: string[]) {
  if (!ids.length) return [];
  const cents = Math.round(amount * 100);
  const base = Math.floor(cents / ids.length);
  const remainder = cents - base * ids.length;
  return ids.map((user_id, index) => ({ user_id, amount: (base + (index < remainder ? 1 : 0)) / 100 }));
}

function sharesFor(expense: Row, splits: Row[]) {
  const stored = splits.filter((s) => s.expense_id === expense.id);
  if (stored.length && stored.some((s) => s.amount > 0)) return stored.map((s) => ({ user_id: s.user_id, amount: s.amount }));
  const withIds: string[] = Array.isArray(expense.split_with) ? expense.split_with : [];
  return equalShares(Number(expense.amount), withIds);
}

function nets(b: Bundle) {
  const net = new Map<string, number>(b.members.map((m) => [m.user_id, 0]));
  for (const e of b.expenses) {
    if (e.paid_by) net.set(e.paid_by, (net.get(e.paid_by) ?? 0) + Number(e.amount));
    for (const s of sharesFor(e, b.expense_splits)) net.set(s.user_id, (net.get(s.user_id) ?? 0) - s.amount);
  }
  for (const s of b.settlements) {
    net.set(s.from_user, (net.get(s.from_user) ?? 0) + Number(s.amount));
    net.set(s.to_user, (net.get(s.to_user) ?? 0) - Number(s.amount));
  }
  return [...net.entries()].map(([user_id, value]) => ({ user_id, net: round(value) }));
}

function simplify(list: { user_id: string; net: number }[]) {
  const debtors = list.filter((n) => n.net < -0.005).map((n) => ({ id: n.user_id, amount: -n.net })).sort((x, y) => y.amount - x.amount);
  const creditors = list.filter((n) => n.net > 0.005).map((n) => ({ id: n.user_id, amount: n.net })).sort((x, y) => y.amount - x.amount);
  const payments: { from: string; to: string; amount: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amount = round(Math.min(debtors[i].amount, creditors[j].amount));
    if (amount > 0.005) payments.push({ from: debtors[i].id, to: creditors[j].id, amount });
    debtors[i].amount = round(debtors[i].amount - amount);
    creditors[j].amount = round(creditors[j].amount - amount);
    if (debtors[i].amount <= 0.005) i += 1;
    if (creditors[j].amount <= 0.005) j += 1;
  }
  return payments;
}

/** Splits for an expense body: [{user_id, amount, weight}]. */
function buildSplits(amount: number, mode: string, ids: string[], values?: number[]) {
  if (!ids.length) throw new ApiError(400, "invalid_split", "Split with at least one member.");
  if (mode === "equal") {
    if (values) throw new ApiError(400, "invalid_split", "An equal split takes no values.");
    return equalShares(amount, ids).map((s) => ({ ...s, weight: null }));
  }
  if (!values || values.length !== ids.length) {
    throw new ApiError(400, "invalid_split", `Send one value per member in "with" (${ids.length}).`);
  }
  if (mode === "exact") {
    const total = round(values.reduce((sum, v) => sum + v, 0));
    if (Math.abs(total - amount) > 0.005) throw new ApiError(400, "invalid_split", `Exact amounts add up to ${total}, not ${amount}.`);
    return ids.map((user_id, i) => ({ user_id, amount: round(values[i]), weight: null }));
  }
  const totalWeight = values.reduce((sum, v) => sum + v, 0);
  if (mode === "percent" && Math.abs(totalWeight - 100) > 0.01) throw new ApiError(400, "invalid_split", "Percentages must add up to 100.");
  if (totalWeight <= 0) throw new ApiError(400, "invalid_split", "Weights must add up to more than zero.");
  // Largest-remainder rounding to the cent so shares add up exactly.
  const cents = Math.round(amount * 100);
  const raw = values.map((v) => (cents * v) / totalWeight);
  const floors = raw.map(Math.floor);
  let left = cents - floors.reduce((s, v) => s + v, 0);
  const order = raw.map((v, i) => ({ i, r: v - Math.floor(v) })).sort((x, y) => y.r - x.r);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += 1;
    left -= 1;
  }
  return ids.map((user_id, i) => ({ user_id, amount: floors[i] / 100, weight: values[i] }));
}

async function rates(base: string, currencies: string[]): Promise<Record<string, number> | null> {
  const wanted = currencies.filter((c) => c !== base);
  if (!wanted.length) return {};
  try {
    const response = await fetch(`https://api.frankfurter.app/latest?from=${encodeURIComponent(base)}&to=${wanted.map(encodeURIComponent).join(",")}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { rates?: Record<string, number> };
    return body.rates ?? null;
  } catch {
    return null;
  }
}

// Files ----------------------------------------------------------------------

function privateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host.startsWith("[") || host.includes(":")) return true; // no IPv6 literals
  const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

function base64Bytes(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value.replace(/\s/g, ""));
  } catch {
    throw new ApiError(400, "invalid_file", "content_base64 is not valid base64.");
  }
  if (binary.length > MAX_BASE64_BYTES) throw new ApiError(413, "payload_too_large", "content_base64 is limited to 4 MiB. Use url, or the CLI with a path.");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function typeFor(name: string, given?: string): string {
  if (given) return given;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_TYPES[ext] ?? "application/octet-stream";
}

const asciiName = (name: string) =>
  name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "_").trim().slice(0, 180) || "file";

interface FileLinks {
  kind?: string;
  reservation_id?: string | null;
  expense_id?: string | null;
  place_id?: string | null;
  note?: string;
  name?: string;
}

/** Turns a fileInput into an attachment on the trip, via the REST upload route. */
async function uploadFile(ctx: Ctx, b: Bundle, file: Row, links: FileLinks): Promise<Row> {
  const sources = ["path", "content_base64", "url", "attachment_id"].filter((key) => file[key] !== undefined);
  if (sources.length !== 1) throw new ApiError(400, "invalid_file", "Give a file exactly one of path, content_base64, url or attachment_id.");
  const linkBody = defined({ kind: links.kind, reservation_id: links.reservation_id, expense_id: links.expense_id, place_id: links.place_id, note: links.note });

  if (file.attachment_id) {
    const existing = fileRef(b, String(file.attachment_id));
    if (!Object.keys(linkBody).length) return existing;
    return ctx.write("PATCH", `${ctx.base(b)}/attachments/${existing.id}`, linkBody);
  }
  if (file.path) {
    throw new ApiError(400, "local_path", "A local path only works through the wanderer CLI or `wanderer mcp`. Send content_base64 or url instead.");
  }
  let bytes: Uint8Array;
  let name = String(links.name ?? file.name ?? "");
  let type = file.mime_type as string | undefined;
  if (file.content_base64) {
    bytes = base64Bytes(String(file.content_base64));
    name ||= "file";
  } else {
    const url = new URL(String(file.url));
    if (url.protocol !== "https:" || url.username || url.password || privateHost(url.hostname) || (url.port && url.port !== "443")) {
      throw new ApiError(400, "invalid_url", "Only public https URLs can be fetched.");
    }
    name ||= decodeURIComponent(url.pathname.split("/").pop() || "") || "file";
    if (ctx.dry) {
      bytes = new Uint8Array();
    } else {
      let response: Response;
      try {
        response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { accept: FETCH_TYPES.join(", ") } });
      } catch {
        throw new ApiError(502, "fetch_failed", "That URL could not be fetched.");
      }
      if (!response.ok) throw new ApiError(502, "fetch_failed", `That URL answered ${response.status}${response.status >= 300 && response.status < 400 ? " (redirects are not followed)" : ""}.`);
      const fetchedType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (!FETCH_TYPES.includes(fetchedType)) throw new ApiError(415, "unsupported_media", `Files of type ${fetchedType || "unknown"} are not accepted.`);
      type ??= fetchedType;
      const length = Number(response.headers.get("content-length") ?? 0);
      if (length > MAX_FETCH_BYTES) throw new ApiError(413, "payload_too_large", "That file is larger than 10 MB.");
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > MAX_FETCH_BYTES) throw new ApiError(413, "payload_too_large", "That file is larger than 10 MB.");
      bytes = new Uint8Array(buffer);
    }
  }
  const headers = defined<Row>({
    "content-type": typeFor(name, type),
    "x-file-name": asciiName(name),
    "x-kind": links.kind,
    "x-reservation-id": links.reservation_id ?? undefined,
    "x-expense-id": links.expense_id ?? undefined,
    "x-place-id": links.place_id ?? undefined,
    "x-note": links.note ? asciiName(links.note) : undefined,
  }) as Record<string, string>;
  const path = `${ctx.base(b)}/attachments`;
  if (ctx.dry) {
    ctx.plan.push({ method: "POST", path, headers, body: `(${bytes.byteLength || "?"} bytes)` });
    return { id: "(dry-run)", name };
  }
  return ctx.request("POST", path, { raw: bytes, headers });
}

async function uploadAll(ctx: Ctx, b: Bundle, list: Row[] | undefined, links: FileLinks): Promise<Row[]> {
  const out: Row[] = [];
  for (const file of list ?? []) out.push(await uploadFile(ctx, b, file, links));
  return out;
}

// Reservations -----------------------------------------------------------------

function reservationBody(b: Bundle, a: Row, existing?: Row): Row {
  const metadata = a.metadata === undefined ? undefined : { ...(existing ? meta(existing) : {}), ...a.metadata };
  return defined({
    type: a.type,
    title: a.title,
    provider: clear(a.provider),
    confirmation_code: clear(a.confirmation),
    start_at: when(a.start, b, "start"),
    end_at: when(a.end, b, "end"),
    start_location: clear(a.from),
    end_location: clear(a.to),
    cost: a.cost,
    currency: a.currency?.toUpperCase() ?? (existing ? undefined : a.cost !== undefined ? b.trip.currency : undefined),
    notes: clear(a.notes),
    metadata,
  });
}

function flightTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const instant = Date.parse(value) || Date.parse(value.replace(" ", "T"));
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

// Places ------------------------------------------------------------------------

function placeTime(b: Bundle, value: string | undefined, dayId: string | null | undefined, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === "") return null;
  if (/^\d{1,2}:\d{2}$/.test(value)) {
    const date = b.days.find((d) => d.id === dayId)?.date;
    if (!date) throw new ApiError(400, "invalid_time", `"${field}" as HH:MM needs a stop on a dated day. Give a full time instead.`);
    return when(`${date}T${value.padStart(5, "0")}`, b, field);
  }
  return when(value, b, field);
}

function placeBody(ctx: Ctx, b: Bundle, a: Row, existing?: Row): Row {
  const dayId = a.day !== undefined ? (a.day === "none" ? null : day(b, a.day).id) : existing?.day_id;
  return defined({
    name: a.name,
    day_id: a.day !== undefined ? dayId : undefined,
    start_time: placeTime(b, a.time, dayId, "time"),
    end_time: placeTime(b, a.end_time, dayId, "end_time"),
    category: a.category,
    notes: clear(a.notes),
    address: clear(a.address),
    lat: a.lat,
    lng: a.lng,
    website: clear(a.website),
    phone: clear(a.phone),
    list_id: a.list !== undefined ? (a.list === "none" ? null : listRef(b, a.list).id) : undefined,
  });
}

const placePath = (ctx: Ctx, b: Bundle, p: Row) => `${ctx.base(b)}/${p._private ? "personal/places" : "places"}/${p.id}`;
const reservationPath = (ctx: Ctx, b: Bundle, r: Row) => `${ctx.base(b)}/${r._private ? "personal/reservations" : "reservations"}/${r.id}`;

// Days ----------------------------------------------------------------------------

const shiftDate = (value: string | null, days: number) =>
  value ? new Date(Date.parse(`${value}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10) : null;

// Exports -------------------------------------------------------------------------

function icsText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}
const icsTime = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

function exportTrip(b: Bundle, format: string) {
  const slug = String(b.trip.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";
  if (format === "json") {
    return { filename: `${slug}.json`, mime_type: "application/json", content: JSON.stringify(b, null, 2) + "\n" };
  }
  if (format === "ics") {
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Yoink Labs//Wanderer//EN", "CALSCALE:GREGORIAN"];
    const stamp = icsTime(new Date().toISOString());
    const event = (id: string, title: string, start: string, end: string | null, location?: string | null, notes?: string | null) => {
      lines.push("BEGIN:VEVENT", `UID:${id}@wanderer.yoinklabs.dev`, `DTSTAMP:${stamp}`, `DTSTART:${icsTime(start)}`,
        `DTEND:${icsTime(end && Date.parse(end) > Date.parse(start) ? end : new Date(Date.parse(start) + 3600_000).toISOString())}`,
        `SUMMARY:${icsText(title)}`);
      if (location) lines.push(`LOCATION:${icsText(location)}`);
      if (notes) lines.push(`DESCRIPTION:${icsText(notes)}`);
      lines.push("END:VEVENT");
    };
    for (const r of b.reservations) if (r.start_at) event(r.id, r.title, r.start_at, r.end_at, r.start_location, r.notes);
    for (const p of b.places) if (p.start_time) event(p.id, p.name, p.start_time, p.end_time, p.address, p.notes);
    lines.push("END:VCALENDAR");
    return { filename: `${slug}.ics`, mime_type: "text/calendar", content: lines.join("\r\n") + "\r\n" };
  }
  const zone = tz(b);
  const out: string[] = [`# ${b.trip.title}`, ""];
  const facts = [b.trip.destination, b.trip.start_date && `${b.trip.start_date} → ${b.trip.end_date ?? "?"}`, `times in ${zone}`].filter(Boolean);
  out.push(facts.join(" · "), "");
  if (b.trip.notes) out.push(b.trip.notes, "");
  for (const d of b.days) {
    out.push(`## Day ${Number(d.day_index) + 1}${d.date ? ` — ${d.date}` : ""}${d.title ? `: ${d.title}` : ""}`, "");
    if (d.notes) out.push(d.notes, "");
    for (const p of b.places.filter((x) => x.day_id === d.id).sort((x, y) => x.position - y.position)) {
      const at = toLocal(p.start_time, zone)?.slice(11);
      out.push(`- ${at ? `${at} ` : ""}**${p.name}**${p.address ? ` — ${p.address}` : ""}${p.notes ? `\n  ${p.notes}` : ""}`);
    }
    out.push("");
  }
  const unscheduled = b.places.filter((p) => !p.day_id);
  if (unscheduled.length) out.push("## Unscheduled", "", ...unscheduled.map((p) => `- ${p.name}`), "");
  if (b.reservations.length) {
    out.push("## Bookings", "");
    for (const r of b.reservations) {
      out.push(`- **${r.title}** (${r.type})${r.start_at ? ` ${toLocal(r.start_at, zone)?.replace("T", " ")}` : ""}${r.confirmation_code ? ` · ${r.confirmation_code}` : ""}`);
    }
    out.push("");
  }
  if (b.checklist.length) out.push("## Checklist", "", ...b.checklist.map((c) => `- [${c.is_checked ? "x" : " "}] ${c.title}`), "");
  return { filename: `${slug}.md`, mime_type: "text/markdown", content: out.join("\n") };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

type Handler = (ctx: Ctx, a: Row) => Promise<unknown>;

async function personalItem(ctx: Ctx, a: Row) {
  const b = await ctx.bundle();
  if (!!a.place === !!a.reservation) throw new ApiError(400, "invalid_item", "Name either a place or a reservation.");
  const row = a.place ? pick(b.places, a.place, { what: "shared stop", names: (r) => [r.name] }) : pick(b.reservations, a.reservation, { what: "shared booking", names: (r) => [r.title, r.confirmation_code] });
  const itemType = a.place ? "place" : "reservation";
  const existing = b.personal.overrides.find((o) => o.item_type === itemType && o.item_id === row.id);
  return { b, row, itemType, existing, path: `${ctx.base(b)}/personal/overrides/${itemType}/${row.id}` };
}

const handlers: Record<string, Handler> = {
  // Session -------------------------------------------------------------------
  async whoami(ctx) {
    const [status, me] = await Promise.all([ctx.get("/v1/device/status"), ctx.get("/v1/me")]);
    return {
      user_id: status.user_id,
      email: status.email,
      display_name: me.display_name,
      token: status.device_id ? { id: status.device_id, name: status.name, kind: status.kind, scope: status.scope } : null,
    };
  },
  profile_show: (ctx) => ctx.get("/v1/me"),
  profile_update: (ctx, a) =>
    ctx.write("PATCH", "/v1/me", defined({ display_name: a.display_name, currency: a.currency?.toUpperCase(), units: a.units, locale: a.locale })),

  // Trips ---------------------------------------------------------------------
  async trips_list(ctx, a) {
    const today = new Date().toISOString().slice(0, 10);
    const filter = a.when ?? "all";
    return (await ctx.trips())
      .filter((t) => {
        const start = t.start_date ?? "";
        const end = t.end_date ?? t.start_date ?? "";
        if (filter === "upcoming") return start > today;
        if (filter === "current") return start && start <= today && end >= today;
        if (filter === "past") return end && end < today;
        return true;
      })
      .sort((x, y) => String(x.start_date ?? "9999").localeCompare(String(y.start_date ?? "9999")))
      .map((t) => defined({
        id: t.id, title: t.title, destination: t.destination ?? undefined, start_date: t.start_date, end_date: t.end_date,
        timezone: t.timezone, currency: t.currency, stops: t.place_count, owner: t.owner_id === ctx.user.id,
      }));
  },
  async trips_show(ctx) {
    const b = await ctx.bundle();
    const base = ctx.env.APP_SHARE_BASE_URL ?? "https://api.yoinklabs.dev";
    return {
      ...b.trip,
      share_url: b.trip.share_token ? `${base}/s/${b.trip.share_token}` : null,
      role: b.members.find((m) => m.user_id === ctx.user.id)?.role ?? (b.trip.owner_id === ctx.user.id ? "owner" : null),
      days: b.days.map((d) => ({ day: Number(d.day_index) + 1, id: d.id, date: d.date, title: d.title, stops: b.places.filter((p) => p.day_id === d.id).length })),
    };
  },
  async trips_context(ctx) {
    const b = await ctx.bundle();
    const flights = await ctx.get(`${ctx.base(b)}/flights`).catch(() => ({ flights: {} }));
    const places = allPlaces(b);
    const net = nets(b);
    const spent = round(b.expenses.reduce((sum, e) => sum + Number(e.amount), 0));
    return {
      trip: defined({ id: b.trip.id, title: b.trip.title, destination: b.trip.destination, start_date: b.trip.start_date, end_date: b.trip.end_date, timezone: tz(b), currency: b.trip.currency, budget: b.trip.budget ?? undefined, notes: b.trip.notes || undefined }),
      you: { user_id: ctx.user.id, role: b.members.find((m) => m.user_id === ctx.user.id)?.role ?? "owner" },
      members: b.members.map((m) => ({ user_id: m.user_id, name: m.display_name ?? m.email, email: m.email, role: m.role })),
      days: b.days.map((d) => defined({
        day: Number(d.day_index) + 1, id: d.id, date: d.date, title: d.title ?? undefined, notes: d.notes || undefined,
        stops: places.filter((p) => p.day_id === d.id).sort((x, y) => x.position - y.position).map((p) => placeView(b, p)),
      })),
      unscheduled: places.filter((p) => !p.day_id).map((p) => placeView(b, p)),
      lists: b.lists.map((l) => ({ id: l.id, title: l.title })),
      reservations: allReservations(b).map((r) => {
        const live = flights.flights?.[r.id]?.flight;
        return defined({
          ...reservationView(b, r),
          files: b.attachments.filter((f) => f.reservation_id === r.id).map((f) => ({ id: f.id, name: f.name, kind: f.kind })),
          flight_status: live ? { status: live.status_label, departure: live.departure, arrival: live.arrival } : undefined,
        });
      }),
      money: {
        currency: b.trip.currency,
        spent,
        budget: b.trip.budget ?? null,
        expenses: b.expenses.length,
        balances: net.map((n) => ({ ...n, name: memberName(b, n.user_id, ctx.user.id) })),
        settle: simplify(net).map((p) => ({ ...p, from_name: memberName(b, p.from, ctx.user.id), to_name: memberName(b, p.to, ctx.user.id) })),
      },
      checklist: b.checklist.map((c) => ({ id: c.id, title: c.title, done: c.is_checked })),
      files: b.attachments.length,
      personal: { hidden: b.personal.overrides.filter((o) => o.hidden).length, overrides: b.personal.overrides.filter((o) => !o.hidden).length },
    };
  },
  trips_create: (ctx, a) =>
    ctx.write("POST", "/v1/trips", defined({
      title: a.title, destination: a.destination, start_date: a.start, end_date: a.end, currency: a.currency?.toUpperCase(),
      timezone: a.timezone ? validTimeZone(a.timezone) === a.timezone ? a.timezone : (() => { throw new ApiError(400, "invalid_timezone", "Use an IANA timezone such as Europe/Lisbon."); })() : undefined,
      notes: a.notes, budget: a.budget,
    })),
  async trips_update(ctx, a) {
    const b = await ctx.bundle();
    if (a.timezone && validTimeZone(a.timezone) !== a.timezone) throw new ApiError(400, "invalid_timezone", "Use an IANA timezone such as Europe/Lisbon.");
    const body = defined({
      title: a.title, destination: clear(a.destination), currency: a.currency?.toUpperCase(), timezone: a.timezone, notes: clear(a.notes),
      budget: a.budget === undefined ? undefined : a.budget === 0 ? null : a.budget,
      // Days follow the dates only when both are sent.
      start_date: a.start ?? (a.end ? b.trip.start_date : undefined),
      end_date: a.end ?? (a.start ? b.trip.end_date : undefined),
    });
    return ctx.write("PATCH", ctx.base(b), body);
  },
  async trips_delete(ctx) {
    const b = await ctx.bundle();
    return destructive(ctx, `Delete the trip "${b.trip.title}" and everything in it`, {
      id: b.trip.id, title: b.trip.title, days: b.days.length, stops: b.places.length, bookings: b.reservations.length, expenses: b.expenses.length, files: b.attachments.length,
    }, () => ctx.write("DELETE", ctx.base(b)));
  },
  async trips_export(ctx, a) {
    return exportTrip(await ctx.bundle(), a.format ?? "markdown");
  },

  // Days ------------------------------------------------------------------------
  async days_list(ctx) {
    const b = await ctx.bundle();
    return b.days.map((d) => defined({ day: Number(d.day_index) + 1, id: d.id, date: d.date, title: d.title ?? undefined, notes: d.notes || undefined, stops: allPlaces(b).filter((p) => p.day_id === d.id).length }));
  },
  async days_add(ctx, a) {
    const b = await ctx.bundle();
    const sorted = [...b.days].sort((x, y) => x.day_index - y.day_index);
    const after = a.after ? day(b, a.after) : sorted.at(-1);
    const index = after ? Number(after.day_index) + 1 : 0;
    const date = after ? shiftDate(after.date, 1) : b.trip.start_date ?? null;
    for (const d of sorted.filter((x) => x.day_index >= index).reverse()) {
      await ctx.write("PATCH", `${ctx.base(b)}/days/${d.id}`, defined({ day_index: Number(d.day_index) + 1, date: d.date ? shiftDate(d.date, 1) : undefined }));
    }
    const created = await ctx.write("POST", `${ctx.base(b)}/days`, defined({ day_index: index, date: date ?? undefined, title: a.title, notes: a.notes }));
    if (b.trip.end_date && date) await ctx.write("PATCH", ctx.base(b), { end_date: shiftDate(b.trip.end_date, 1) });
    return { ...created, day: index + 1 };
  },
  async days_update(ctx, a) {
    const b = await ctx.bundle();
    const d = day(b, a.day);
    return ctx.write("PATCH", `${ctx.base(b)}/days/${d.id}`, defined({ title: clear(a.title), notes: clear(a.notes) }));
  },
  async days_remove(ctx, a) {
    const b = await ctx.bundle();
    const d = day(b, a.day);
    const stops = allPlaces(b).filter((p) => p.day_id === d.id);
    return destructive(ctx, `Remove day ${Number(d.day_index) + 1}${d.date ? ` (${d.date})` : ""}; its ${stops.length} stop(s) become unscheduled`, {
      id: d.id, day: Number(d.day_index) + 1, date: d.date, title: d.title, stops: stops.map((p) => p.name),
    }, async () => {
      for (const p of stops) await ctx.write("PATCH", placePath(ctx, b, p), { day_id: null });
      await ctx.write("DELETE", `${ctx.base(b)}/days/${d.id}`);
      for (const later of [...b.days].filter((x) => x.day_index > d.day_index).sort((x, y) => x.day_index - y.day_index)) {
        await ctx.write("PATCH", `${ctx.base(b)}/days/${later.id}`, defined({ day_index: Number(later.day_index) - 1, date: later.date ? shiftDate(later.date, -1) : undefined }));
      }
      if (b.trip.end_date && d.date) await ctx.write("PATCH", ctx.base(b), { end_date: shiftDate(b.trip.end_date, -1) });
    });
  },

  // Places ------------------------------------------------------------------------
  async places_search(ctx, a) {
    let query = String(a.query);
    if (a.trip) {
      const destination = (await ctx.bundle()).trip.destination;
      if (destination && !query.toLowerCase().includes(String(destination).toLowerCase())) query = `${query}, ${destination}`;
    }
    const results = await ctx.get<Row[]>(`/v1/places/search?q=${encodeURIComponent(query.slice(0, 180))}`);
    return (Array.isArray(results) ? results : []).map((r) => defined({
      name: r.name || String(r.display_name ?? "").split(",")[0], address: r.display_name, lat: Number(r.lat), lng: Number(r.lon), kind: r.type,
    }));
  },
  async places_list(ctx, a) {
    const b = await ctx.bundle();
    let rows = allPlaces(b);
    if (a.day) rows = rows.filter((p) => p.day_id === day(b, a.day).id);
    if (a.list) rows = rows.filter((p) => p.list_id === listRef(b, a.list).id);
    if (a.unscheduled) rows = rows.filter((p) => !p.day_id);
    const order = (p: Row) => (dayNumber(b, p.day_id) ?? 9999) * 100_000 + Number(p.position ?? 0);
    return rows.sort((x, y) => order(x) - order(y)).map((p) => placeView(b, p));
  },
  async places_add(ctx, a) {
    const b = await ctx.bundle();
    const body = placeBody(ctx, b, a);
    if (a.lookup && body.lat === undefined) {
      const [first] = (await handlers.places_search(ctx, { query: a.name, trip: a.trip })) as Row[];
      if (first) Object.assign(body, defined({ address: body.address ?? first.address, lat: first.lat, lng: first.lng }));
    }
    const siblings = allPlaces(b).filter((p) => (p.day_id ?? null) === (body.day_id ?? null));
    body.position = siblings.reduce((max, p) => Math.max(max, Number(p.position ?? 0)), -1) + 1;
    const row = await ctx.write("POST", `${ctx.base(b)}/${a.private ? "personal/places" : "places"}`, body);
    return { ...row, day: dayNumber(b, row.day_id), time_local: toLocal(row.start_time, tz(b)), private: a.private || undefined };
  },
  async places_update(ctx, a) {
    const b = await ctx.bundle();
    const p = placeRef(b, a.place);
    const body = placeBody(ctx, b, a, p);
    return ctx.write("PATCH", placePath(ctx, b, p), body);
  },
  async places_move(ctx, a) {
    const b = await ctx.bundle();
    const p = placeRef(b, a.place);
    const target = a.day === undefined ? p.day_id ?? null : a.day === "none" ? null : day(b, a.day).id;
    const pool: Row[] = (p._private ? b.personal.private_places.map((x) => ({ ...x, _private: true })) : b.places)
      .filter((x) => (x.day_id ?? null) === target && x.id !== p.id)
      .sort((x, y) => x.position - y.position);
    const at = Math.min(pool.length, Math.max(0, (a.position ?? pool.length + 1) - 1));
    pool.splice(at, 0, p);
    for (const [position, row] of pool.entries()) {
      const body = defined({ position: row.position !== position ? position : undefined, day_id: row.id === p.id && (p.day_id ?? null) !== target ? target : undefined });
      if (Object.keys(body).length) await ctx.write("PATCH", placePath(ctx, b, row), body);
    }
    return { id: p.id, name: p.name, day: dayNumber(b, target), position: at + 1 };
  },
  async places_visit(ctx, a) {
    const b = await ctx.bundle();
    const p = placeRef(b, a.place);
    const visited = a.visited !== false;
    const row = await ctx.write("PATCH", placePath(ctx, b, p), { visited_at: visited ? new Date().toISOString() : null });
    let expense: Row | undefined;
    if (a.cost !== undefined && visited) {
      const category = ({ food: "food", lodging: "lodging", transport: "transport", shopping: "shopping" } as Record<string, string>)[p.category] ?? "activities";
      expense = (await handlers.expenses_add(ctx, {
        trip: a.trip, title: p.name, amount: a.cost, currency: a.currency, category, payer: a.payer, ...(p._private ? {} : { place: p.id }), dry_run: a.dry_run,
      })) as Row;
    }
    return defined({ id: row.id ?? p.id, name: p.name, visited_at: row.visited_at, expense });
  },
  async places_remove(ctx, a) {
    const b = await ctx.bundle();
    const p = placeRef(b, a.place);
    return destructive(ctx, `Delete the stop "${p.name}"`, placeView(b, p), () => ctx.write("DELETE", placePath(ctx, b, p)));
  },

  // Lists --------------------------------------------------------------------------
  async lists_list(ctx) {
    const b = await ctx.bundle();
    return b.lists.map((l) => ({ id: l.id, title: l.title, stops: allPlaces(b).filter((p) => p.list_id === l.id).length }));
  },
  async lists_create(ctx, a) {
    const b = await ctx.bundle();
    return ctx.write("POST", `${ctx.base(b)}/lists`, { title: a.title, position: b.lists.length });
  },
  async lists_delete(ctx, a) {
    const b = await ctx.bundle();
    const l = listRef(b, a.list);
    return destructive(ctx, `Delete the list "${l.title}" (its stops stay on the trip)`, { id: l.id, title: l.title, stops: b.places.filter((p) => p.list_id === l.id).map((p) => p.name) },
      () => ctx.write("DELETE", `${ctx.base(b)}/lists/${l.id}`));
  },

  // Reservations -----------------------------------------------------------------------
  async reservations_list(ctx, a) {
    const b = await ctx.bundle();
    return allReservations(b)
      .filter((r) => !a.type || r.type === a.type)
      .sort((x, y) => String(x.start_at ?? "9999").localeCompare(String(y.start_at ?? "9999")))
      .map((r) => reservationView(b, r));
  },
  async reservations_show(ctx, a) {
    const b = await ctx.bundle();
    const r = reservationRef(b, a.reservation);
    let flight: unknown;
    if (r.type === "flight" && !r._private) {
      flight = (await ctx.get(`${ctx.base(b)}/flights`).catch(() => ({ flights: {} }))).flights?.[r.id];
    }
    return defined({ ...reservationView(b, r), files: b.attachments.filter((f) => f.reservation_id === r.id).map((f) => fileView(b, f)), flight });
  },
  async reservations_add(ctx, a) {
    const b = await ctx.bundle();
    const body = reservationBody(b, a);
    body.type ??= "other";
    if (a.private && a.files) throw new ApiError(400, "invalid_files", "Files can be attached to shared bookings only.");
    const row = await ctx.write("POST", `${ctx.base(b)}/${a.private ? "personal/reservations" : "reservations"}`, body);
    const files = await uploadAll(ctx, b, a.files, { kind: "confirmation", reservation_id: row.id === "(dry-run)" ? undefined : row.id });
    return defined({ ...reservationView(b, { ...row, _private: a.private }), files: files.length ? files.map((f) => ({ id: f.id, name: f.name })) : undefined });
  },
  async reservations_update(ctx, a) {
    const b = await ctx.bundle();
    const r = reservationRef(b, a.reservation);
    const row = await ctx.write("PATCH", reservationPath(ctx, b, r), reservationBody(b, a, r));
    return reservationView(b, { ...r, ...row });
  },
  async reservations_remove(ctx, a) {
    const b = await ctx.bundle();
    const r = reservationRef(b, a.reservation);
    return destructive(ctx, `Delete the booking "${r.title}"`, reservationView(b, r), () => ctx.write("DELETE", reservationPath(ctx, b, r)));
  },
  async reservations_import(ctx, a) {
    const b = await ctx.bundle();
    const items = (a.items as Row[]).map((item) => {
      const body = reservationBody(b, item);
      body.type ??= "other";
      return body;
    });
    const path = `${ctx.base(b)}/reservations/import`;
    if (!a.yes || ctx.dry) {
      // Preview: the server runs the same dedupe without writing.
      const preview = await ctx.request("POST", path, { body: { items, dry_run: true } });
      return {
        preview: true,
        would_create: preview.created.map((r: Row) => reservationView(b, r)),
        duplicates: preview.skipped,
        file: a.file ? (a.file.path ?? a.file.url ?? a.file.name ?? "attached file") : undefined,
        next: "Check these with the person, then resend with yes: true to create them.",
      };
    }
    let attachment: Row | undefined;
    if (a.file) attachment = await uploadFile(ctx, b, a.file, { kind: a.kind ?? "confirmation" });
    const result = await ctx.write("POST", path, defined({ items, attachment_id: attachment?.id }));
    return {
      created: result.created.map((r: Row) => reservationView(b, r)),
      skipped: result.skipped,
      file: attachment ? { id: attachment.id, name: attachment.name } : undefined,
    };
  },

  // Flights -----------------------------------------------------------------------------
  flights_status: (ctx, a) => ctx.get(`/v1/flights/${encodeURIComponent(String(a.number).replace(/[\s-]/g, "").toUpperCase())}/${a.date}`),
  async flights_list(ctx) {
    const b = await ctx.bundle();
    const result = await ctx.get(`${ctx.base(b)}/flights`);
    return {
      ...result,
      flights: Object.entries(result.flights ?? {}).map(([id, lookup]) => ({ reservation_id: id, title: b.reservations.find((r) => r.id === id)?.title, ...(lookup as Row) })),
    };
  },
  async flights_track(ctx, a) {
    const b = await ctx.bundle();
    const number = String(a.number).replace(/[\s-]/g, "").toUpperCase();
    let lookup: Row | null = null;
    let warning: string | undefined;
    try {
      lookup = (await ctx.get(`/v1/flights/${encodeURIComponent(number)}/${a.date}`)).flight;
      if (!lookup) warning = "Flight status is not available right now (budget or cache); saved the number and date only.";
    } catch (error) {
      warning = `Could not look the flight up (${error instanceof Error ? error.message : "unknown"}); saved the number and date only.`;
    }
    const dep = lookup?.departure ?? {};
    const arr = lookup?.arrival ?? {};
    const route = dep.airport && arr.airport ? ` ${dep.airport} → ${arr.airport}` : "";
    const body = defined({
      type: "flight",
      title: `${number}${route}`,
      provider: lookup?.airline?.name ?? undefined,
      confirmation_code: clear(a.confirmation),
      start_at: flightTime(dep.scheduled) ?? fromLocal(`${a.date}T12:00`, tz(b)),
      end_at: flightTime(arr.scheduled) ?? undefined,
      start_location: dep.airport ? `${dep.airport_name ?? dep.airport} (${dep.airport})` : undefined,
      end_location: arr.airport ? `${arr.airport_name ?? arr.airport} (${arr.airport})` : undefined,
      metadata: defined({ flight_number: number, flight_date: a.date, airline: lookup?.airline?.name ?? undefined, terminal: dep.terminal ?? undefined, gate: dep.gate ?? undefined, seat: a.seat, source: "flights_track" }),
    });
    const row = await ctx.write("POST", `${ctx.base(b)}/${a.private ? "personal/reservations" : "reservations"}`, body);
    return defined({ ...reservationView(b, { ...row, _private: a.private }), status: lookup?.status_label, warning });
  },

  // Money ----------------------------------------------------------------------------------
  async expenses_list(ctx, a) {
    const b = await ctx.bundle();
    const payer = a.payer ? memberRef(ctx, b, a.payer) : undefined;
    return b.expenses
      .filter((e) => (!a.category || e.category === a.category) && (!payer || e.paid_by === payer))
      .map((e) => defined({
        id: e.id, title: e.title, amount: e.amount, currency: e.currency, category: e.category, spent_at: e.spent_at,
        payer: memberName(b, e.paid_by, ctx.user.id), split: e.split_mode,
        with: (Array.isArray(e.split_with) ? e.split_with : []).map((id: string) => memberName(b, id, ctx.user.id)),
        receipts: b.attachments.filter((f) => f.expense_id === e.id).length || undefined,
        place: e.place_id ? b.places.find((p) => p.id === e.place_id)?.name : undefined,
      }));
  },
  async expenses_show(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    return {
      ...e,
      payer: memberName(b, e.paid_by, ctx.user.id),
      shares: sharesFor(e, b.expense_splits).map((s) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })),
      receipts: b.attachments.filter((f) => f.expense_id === e.id).map((f) => fileView(b, f)),
    };
  },
  async expenses_add(ctx, a) {
    const b = await ctx.bundle();
    const paidBy = a.payer ? memberRef(ctx, b, a.payer) : ctx.user.id;
    const ids = a.with ? [...new Set((a.with as string[]).map((ref) => memberRef(ctx, b, ref)))] : b.members.map((m) => String(m.user_id));
    const mode = a.split ?? "equal";
    const amount = round(Number(a.amount));
    const splits = buildSplits(amount, mode, ids, a.values);
    const body = defined({
      title: a.title, amount, currency: (a.currency ?? b.trip.currency).toUpperCase(), category: a.category ?? "other", paid_by: paidBy,
      split_with: ids, split_mode: mode, spent_at: a.date ? when(a.date, b, "date") : new Date().toISOString(), notes: clear(a.notes),
      place_id: a.place ? pick(b.places, a.place, { what: "shared stop", names: (r) => [r.name] }).id : undefined,
      splits,
    });
    const row = await ctx.write("POST", `${ctx.base(b)}/expenses`, body);
    const receipts = await uploadAll(ctx, b, a.files, { kind: "receipt", expense_id: row.id === "(dry-run)" ? undefined : row.id });
    return defined({ ...row, splits: undefined, payer: memberName(b, paidBy, ctx.user.id), shares: splits.map((s) => ({ ...s, name: memberName(b, s.user_id, ctx.user.id) })), receipts: receipts.length ? receipts.map((f) => ({ id: f.id, name: f.name })) : undefined });
  },
  async expenses_update(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    const body: Row = defined({
      title: a.title, currency: a.currency?.toUpperCase(), category: a.category, notes: clear(a.notes),
      paid_by: a.payer ? memberRef(ctx, b, a.payer) : undefined,
      spent_at: a.date ? when(a.date, b, "date") : undefined,
      place_id: a.place === undefined ? undefined : a.place === "none" ? null : pick(b.places, a.place, { what: "shared stop", names: (r) => [r.name] }).id,
    });
    if (a.amount !== undefined || a.split || a.with || a.values) {
      const amount = round(Number(a.amount ?? e.amount));
      const mode = a.split ?? e.split_mode ?? "equal";
      const ids = a.with ? [...new Set((a.with as string[]).map((ref) => memberRef(ctx, b, ref)))] : (Array.isArray(e.split_with) && e.split_with.length ? e.split_with : b.members.map((m) => m.user_id));
      let values = a.values as number[] | undefined;
      if (!values && mode !== "equal" && !a.with && mode === e.split_mode) {
        const stored = b.expense_splits.filter((s) => s.expense_id === e.id);
        if (mode === "exact" && a.amount !== undefined) throw new ApiError(400, "invalid_split", "Send values with the new exact amounts.");
        values = ids.map((id: string) => Number(stored.find((s) => s.user_id === id)?.[mode === "exact" ? "amount" : "weight"] ?? 0));
      }
      Object.assign(body, { amount, split_mode: mode, split_with: ids, splits: buildSplits(amount, mode, ids, mode === "equal" ? undefined : values) });
    }
    return ctx.write("PATCH", `${ctx.base(b)}/expenses/${e.id}`, body);
  },
  async expenses_remove(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    return destructive(ctx, `Delete the expense "${e.title}" (${e.amount} ${e.currency})`, { id: e.id, title: e.title, amount: e.amount, currency: e.currency, payer: memberName(b, e.paid_by, ctx.user.id), spent_at: e.spent_at },
      () => ctx.write("DELETE", `${ctx.base(b)}/expenses/${e.id}`));
  },
  async balances(ctx) {
    const b = await ctx.bundle();
    const net = nets(b);
    return {
      currency: b.trip.currency,
      note: "Positive = is owed money. Amounts are summed as recorded, like the app.",
      balances: net.map((n) => ({ ...n, name: memberName(b, n.user_id, ctx.user.id) })),
      payments: simplify(net).map((p) => ({ ...p, from_name: memberName(b, p.from, ctx.user.id), to_name: memberName(b, p.to, ctx.user.id) })),
    };
  },
  async settle_up(ctx, a) {
    const b = await ctx.bundle();
    const from = memberRef(ctx, b, a.from);
    const to = memberRef(ctx, b, a.to);
    if (from === to) throw new ApiError(400, "invalid_settlement", "Pick two different people.");
    return ctx.write("POST", `${ctx.base(b)}/settlements`, defined({
      from_user: from, to_user: to, amount: round(Number(a.amount)), currency: (a.currency ?? b.trip.currency).toUpperCase(),
      settled_at: a.date ? when(a.date, b, "date") : new Date().toISOString(), note: a.note,
    }));
  },
  async settlements_list(ctx) {
    const b = await ctx.bundle();
    return b.settlements.map((s) => ({ ...s, from_name: memberName(b, s.from_user, ctx.user.id), to_name: memberName(b, s.to_user, ctx.user.id) }));
  },
  async budget_show(ctx) {
    const summary = (await handlers.spend_summary(ctx, { trip: ctx.a.trip, by: "category" })) as Row;
    const b = await ctx.bundle();
    const budget = b.trip.budget ?? null;
    return { currency: b.trip.currency, budget, spent: summary.total, left: budget === null ? null : round(budget - summary.total), by_category: summary.groups, unconverted: summary.unconverted };
  },
  async budget_set(ctx, a) {
    const b = await ctx.bundle();
    const row = await ctx.write("PATCH", ctx.base(b), { budget: Number(a.amount) === 0 ? null : Number(a.amount) });
    return { budget: row.budget ?? null, currency: b.trip.currency };
  },
  async spend_summary(ctx, a) {
    const b = await ctx.bundle();
    const base = String(b.trip.currency).toUpperCase();
    const currencies = [...new Set(b.expenses.map((e) => String(e.currency).toUpperCase()))];
    const fx = await rates(base, currencies);
    const unconverted: string[] = [];
    const groups = new Map<string, number>();
    let total = 0;
    for (const e of b.expenses) {
      const cur = String(e.currency).toUpperCase();
      let value = Number(e.amount);
      if (cur !== base) {
        const rate = fx?.[cur];
        if (!rate) {
          if (!unconverted.includes(cur)) unconverted.push(cur);
          continue;
        }
        value = value / rate;
      }
      const shares = a.by === "person" ? sharesFor(e, b.expense_splits).map((s) => ({ key: memberName(b, s.user_id, ctx.user.id) ?? "?", part: Number(e.amount) ? s.amount / Number(e.amount) : 0 })) : null;
      if (shares) for (const s of shares) groups.set(s.key, (groups.get(s.key) ?? 0) + value * s.part);
      else {
        const key = a.by === "day" ? (e.spent_at ? localDate(Date.parse(e.spent_at), tz(b)) : "undated") : e.category;
        groups.set(key, (groups.get(key) ?? 0) + value);
      }
      total += value;
    }
    return {
      currency: base,
      by: a.by ?? "category",
      total: round(total),
      groups: [...groups.entries()].map(([key, amount]) => ({ key, amount: round(amount) })).sort((x, y) => (a.by === "day" ? x.key.localeCompare(y.key) : y.amount - x.amount)),
      unconverted: unconverted.length ? unconverted : undefined,
      rates: currencies.length > 1 ? "Frankfurter (ECB reference rates), today" : undefined,
    };
  },

  // Files ---------------------------------------------------------------------------------------
  async files_list(ctx, a) {
    const b = await ctx.bundle();
    const reservation = a.reservation ? reservationRef(b, a.reservation).id : undefined;
    const expense = a.expense ? expenseRef(b, a.expense).id : undefined;
    const place = a.place ? placeRef(b, a.place).id : undefined;
    return b.attachments
      .filter((f) => (!a.kind || f.kind === a.kind) && (!reservation || f.reservation_id === reservation) && (!expense || f.expense_id === expense) && (!place || f.place_id === place))
      .map((f) => fileView(b, f));
  },
  async files_add(ctx, a) {
    const b = await ctx.bundle();
    const row = await uploadFile(ctx, b, a.file, {
      kind: a.kind, name: a.name, note: a.note,
      reservation_id: a.reservation ? reservationRef(b, a.reservation).id : undefined,
      expense_id: a.expense ? expenseRef(b, a.expense).id : undefined,
      place_id: a.place ? pick(b.places, a.place, { what: "shared stop", names: (r) => [r.name] }).id : undefined,
    });
    return row.trip_id ? fileView(b, row) : row;
  },
  async files_update(ctx, a) {
    const b = await ctx.bundle();
    const f = fileRef(b, a.file);
    const link = (ref: string | undefined, resolve: (ref: string) => Row) => (ref === undefined ? undefined : ref === "none" ? null : resolve(ref).id);
    const body = defined({
      kind: a.kind, name: a.name, note: a.note === undefined ? undefined : clear(a.note),
      reservation_id: link(a.reservation, (ref) => pick(b.reservations, ref, { what: "shared booking", names: (r) => [r.title, r.confirmation_code] })),
      expense_id: link(a.expense, (ref) => expenseRef(b, ref)),
      place_id: link(a.place, (ref) => pick(b.places, ref, { what: "shared stop", names: (r) => [r.name] })),
    });
    const row = await ctx.write("PATCH", `${ctx.base(b)}/attachments/${f.id}`, body);
    return row.trip_id ? fileView(b, row) : row;
  },
  async files_get(ctx, a) {
    const b = await ctx.bundle();
    const f = fileRef(b, a.file);
    const { url } = await ctx.get(`${ctx.base(b)}/attachments/${f.id}/url`);
    const result: Row = { ...fileView(b, f), url, url_expires_in: 3600 };
    if (String(f.mime_type ?? "").startsWith("image/") && Number(f.size_bytes ?? 0) <= MAX_BASE64_BYTES) {
      // Access was checked by the REST call above; read the bytes for image content.
      const object = await ctx.env.MEDIA.get(f.storage_path);
      if (object) {
        const bytes = new Uint8Array(await object.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        result.data_base64 = btoa(binary);
      }
    }
    return result;
  },
  async files_remove(ctx, a) {
    const b = await ctx.bundle();
    const f = fileRef(b, a.file);
    return destructive(ctx, `Delete the file "${f.name}"`, fileView(b, f), () => ctx.write("DELETE", `${ctx.base(b)}/attachments/${f.id}`));
  },
  async receipts_add(ctx, a) {
    const b = await ctx.bundle();
    const e = expenseRef(b, a.expense);
    const rows = await uploadAll(ctx, b, a.files, { kind: "receipt", expense_id: e.id });
    return { expense: { id: e.id, title: e.title }, attached: rows.map((f) => ({ id: f.id, name: f.name })) };
  },
  async receipts_list(ctx, a) {
    const b = await ctx.bundle();
    const expense = a.expense ? expenseRef(b, a.expense).id : undefined;
    return b.attachments.filter((f) => (expense ? f.expense_id === expense : f.kind === "receipt" || f.expense_id)).map((f) => fileView(b, f));
  },

  // Checklist -----------------------------------------------------------------------------------
  async checklist_list(ctx) {
    const b = await ctx.bundle();
    return b.checklist.map((c) => ({ id: c.id, title: c.title, done: c.is_checked }));
  },
  async checklist_add(ctx, a) {
    const b = await ctx.bundle();
    const start = b.checklist.reduce((max, c) => Math.max(max, Number(c.position ?? 0)), -1) + 1;
    const rows = await ctx.write("POST", `${ctx.base(b)}/checklist`, (a.titles as string[]).map((title, i) => ({ title, position: start + i })));
    return Array.isArray(rows) ? rows.map((c) => ({ id: c.id, title: c.title, done: c.is_checked })) : rows;
  },
  async checklist_check(ctx, a) {
    const b = await ctx.bundle();
    const c = pick(b.checklist, a.item, { what: "checklist item", names: (r) => [r.title] });
    const row = await ctx.write("PATCH", `${ctx.base(b)}/checklist/${c.id}`, { is_checked: a.done !== false });
    return { id: c.id, title: c.title, done: row.is_checked ?? a.done !== false };
  },
  async checklist_remove(ctx, a) {
    const b = await ctx.bundle();
    const c = pick(b.checklist, a.item, { what: "checklist item", names: (r) => [r.title] });
    return destructive(ctx, `Delete the checklist item "${c.title}"`, { id: c.id, title: c.title }, () => ctx.write("DELETE", `${ctx.base(b)}/checklist/${c.id}`));
  },

  // Notes -----------------------------------------------------------------------------------------
  async notes_show(ctx, a) {
    const b = await ctx.bundle();
    if (a.day) {
      const d = day(b, a.day);
      return { day: Number(d.day_index) + 1, date: d.date, notes: d.notes ?? "" };
    }
    return { trip: b.trip.title, notes: b.trip.notes ?? "" };
  },
  async notes_set(ctx, a) {
    const b = await ctx.bundle();
    const target = a.day ? day(b, a.day) : null;
    const current = String((target ? target.notes : b.trip.notes) ?? "");
    const notes = a.append && current ? `${current}\n${a.text}` : String(a.text);
    const path = target ? `${ctx.base(b)}/days/${target.id}` : ctx.base(b);
    await ctx.write("PATCH", path, { notes: notes || null });
    return { ...(target ? { day: Number(target.day_index) + 1 } : { trip: b.trip.title }), notes };
  },

  // People ------------------------------------------------------------------------------------------
  async members_list(ctx) {
    const b = await ctx.bundle();
    return b.members.map((m) => ({ user_id: m.user_id, name: m.display_name, email: m.email, role: m.role, you: m.user_id === ctx.user.id || undefined }));
  },
  async invites_list(ctx) {
    return ctx.get(`/v1/trips/${await ctx.tripId()}/invites`);
  },
  async invites_create(ctx, a) {
    const tripId = await ctx.tripId();
    const row = await ctx.write("POST", `/v1/trips/${tripId}/invites`, { email: a.email, role: a.role ?? "editor" });
    const base = ctx.env.APP_SHARE_BASE_URL ?? "https://api.yoinklabs.dev";
    return defined({ ...row, token: undefined, link: row.token ? `${base}/invite/${row.token}` : undefined });
  },
  async invites_revoke(ctx, a) {
    const tripId = await ctx.tripId();
    const invites = await ctx.get<Row[]>(`/v1/trips/${tripId}/invites`);
    const invite = pick(invites, a.invite, { what: "invite", names: (r) => [r.email] });
    return destructive(ctx, `Revoke the invite for ${invite.email}`, { id: invite.id, email: invite.email, role: invite.role },
      () => ctx.write("DELETE", `/v1/trips/${tripId}/invites/${invite.id}`));
  },
  async share_link(ctx, a) {
    const b = await ctx.bundle();
    let token = b.trip.share_token;
    if (a.rotate) token = (await ctx.write("POST", `${ctx.base(b)}/share-link`)).share_token;
    const base = ctx.env.APP_SHARE_BASE_URL ?? "https://api.yoinklabs.dev";
    return { url: token ? `${base}/s/${token}` : null, rotated: Boolean(a.rotate) };
  },

  // Only you ------------------------------------------------------------------------------------------
  async personal_list(ctx) {
    const b = await ctx.bundle();
    const label = (o: Row) => (o.item_type === "place" ? b.places.find((p) => p.id === o.item_id)?.name : b.reservations.find((r) => r.id === o.item_id)?.title);
    return {
      hidden: b.personal.overrides.filter((o) => o.hidden).map((o) => ({ type: o.item_type, id: o.item_id, title: label(o) })),
      overrides: b.personal.overrides.filter((o) => Object.keys(o.data ?? {}).length).map((o) => ({ type: o.item_type, id: o.item_id, title: label(o), fields: o.data })),
      private_places: b.personal.private_places.map((p) => placeView(b, { ...p, _private: true })),
      private_reservations: b.personal.private_reservations.map((r) => reservationView(b, { ...r, _private: true })),
    };
  },
  async personal_hide(ctx, a) {
    const { row, existing, path } = await personalItem(ctx, a);
    return ctx.write("PUT", path, { hidden: a.hidden !== false, data: existing?.data ?? {} }).then((r) => ({ ...r, title: row.title ?? row.name }));
  },
  async personal_override(ctx, a) {
    const { row, existing, path } = await personalItem(ctx, a);
    return ctx.write("PUT", path, { hidden: existing?.hidden ?? false, data: { ...(existing?.data ?? {}), ...a.fields } }).then((r) => ({ ...r, title: row.title ?? row.name }));
  },
  async personal_restore(ctx, a) {
    const { row, path } = await personalItem(ctx, a);
    await ctx.write("DELETE", path);
    return { restored: true, title: row.title ?? row.name };
  },

  // Guides ------------------------------------------------------------------------------------------------
  guides_search: (ctx, a) => ctx.get(`/v1/guides${a.query ? `?q=${encodeURIComponent(a.query)}` : ""}`),
  async guides_show(ctx, a) {
    const guide = pick(await ctx.get<Row[]>("/v1/guides"), a.guide, { what: "guide", names: (r) => [r.title] });
    return { ...guide, places: await ctx.get(`/v1/guides/${guide.id}/places`) };
  },
  async guides_copy(ctx, a) {
    const guide = (await handlers.guides_show(ctx, a)) as Row;
    const b = await ctx.bundle();
    const target = a.day ? day(b, a.day) : null;
    let listId: string | undefined;
    if (!target) listId = (await ctx.write("POST", `${ctx.base(b)}/lists`, { title: guide.title, position: b.lists.length })).id;
    const start = allPlaces(b).filter((p) => (p.day_id ?? null) === (target?.id ?? null)).length;
    const places = (guide.places as Row[]).map((p, i) => defined({
      name: p.name, address: p.address ?? undefined, lat: p.lat ?? undefined, lng: p.lng ?? undefined, notes: p.notes ?? undefined, photo_url: p.photo_url ?? undefined,
      day_id: target?.id, list_id: listId === "(dry-run)" ? undefined : listId, position: start + i,
    }));
    if (!places.length) return { copied: 0 };
    const rows = await ctx.write("POST", `${ctx.base(b)}/places`, places);
    return { copied: places.length, guide: guide.title, day: target ? Number(target.day_index) + 1 : undefined, list: target ? undefined : guide.title, places: Array.isArray(rows) ? rows.map((p) => ({ id: p.id, name: p.name })) : undefined };
  },

  // History -------------------------------------------------------------------------------------------------
  visited_list: (ctx) => ctx.get("/v1/visited"),
  visited_add: (ctx, a) => ctx.write("POST", "/v1/visited", defined({ country_code: String(a.country).toUpperCase(), city: a.city, year: a.year })),
  async visited_remove(ctx, a) {
    const rows = await ctx.get<Row[]>("/v1/visited");
    const ref = String(a.visited);
    const matches = rows.filter((r) => r.id === ref || (r.country_code === ref.toUpperCase() && (!a.city || String(r.city ?? "").toLowerCase() === String(a.city).toLowerCase())));
    const row = matches.length === 1 ? matches[0] : pick(matches.length ? matches : rows, ref, { what: "visited place", names: (r) => [r.country_code, r.city], label: (r) => `${r.country_code}${r.city ? ` ${r.city}` : ""}${r.year ? ` ${r.year}` : ""}` });
    return destructive(ctx, `Remove ${row.country_code}${row.city ? ` (${row.city})` : ""} from your visited places`, row, () => ctx.write("DELETE", `/v1/visited/${row.id}`));
  },

  // Feed -------------------------------------------------------------------------------------------------------
  async updates(ctx, a) {
    const query = new URLSearchParams(defined<Row>({ since: a.since, limit: a.limit ? String(a.limit) : undefined }) as Record<string, string>);
    if (a.trip) query.set("trip", await ctx.tripId());
    return ctx.get(`/v1/updates?${query}`);
  },
  async agenda(ctx, a) {
    const query = new URLSearchParams(defined<Row>({ days: a.days ? String(a.days) : undefined }) as Record<string, string>);
    if (a.trip) query.set("trip", await ctx.tripId());
    return ctx.get(`/v1/agenda?${query}`);
  },
};

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function substitute(value: unknown, results: unknown[]): unknown {
  if (typeof value === "string") {
    const match = value.match(/^\$(\d+)((?:\.[\w-]+)*)$/);
    if (!match) return value;
    let current: any = results[Number(match[1]) - 1];
    if (current === undefined) throw new ApiError(400, "invalid_reference", `${value} refers to a step that has not run.`);
    for (const key of match[2].split(".").filter(Boolean)) current = current?.[key];
    if (current === undefined || current === null) throw new ApiError(400, "invalid_reference", `${value} is empty.`);
    return current;
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, results));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, results)]));
  return value;
}

async function applySteps(a: Row, env: OpsEnv, user: User, call: Dispatch) {
  const results: unknown[] = [];
  const steps: Row[] = [];
  for (const [index, step] of (a.steps as Row[]).entries()) {
    if (step.tool === "apply") throw new ApiError(400, "invalid_step", "apply cannot contain apply.");
    try {
      const args = substitute(step.arguments ?? {}, results) as Row;
      if (a.dry_run && toolByName.get(step.tool)?.annotations.readOnlyHint === false) args.dry_run = true;
      const result = await operate(step.tool, args, env, user, call);
      results.push(result);
      steps.push({ step: index + 1, tool: step.tool, ok: true, result });
    } catch (error) {
      const failure = error instanceof ApiError
        ? { code: error.code, message: error.message, ...error.details }
        : { code: "internal_error", message: "Something went wrong." };
      steps.push({ step: index + 1, tool: step.tool, ok: false, error: failure });
      return { completed: index, failed_step: index + 1, steps };
    }
  }
  return { completed: steps.length, steps };
}

/** Validates, checks token scope, then runs one tool. */
export async function operate(name: string, input: unknown, env: OpsEnv, user: User, call: Dispatch): Promise<unknown> {
  const tool = toolByName.get(name);
  const validate = validators.get(name);
  if (!tool || !validate) throw new ApiError(404, "unknown_tool", `Unknown Wanderer tool "${name}".`);
  const checked = validate(input ?? {});
  if (!checked.valid) throw new ApiError(400, "invalid_arguments", checked.errorMessage ?? "Invalid arguments.");
  // apply checks each step on its own, so a read token can batch reads.
  if (user.device?.scope === "read" && !tool.annotations.readOnlyHint && name !== "apply") {
    throw new ApiError(403, "read_only_token", "This token is read-only. Ask the owner for a write token.");
  }
  const a = checked.data;
  if (name === "apply") return applySteps(a, env, user, call);
  const ctx = new Ctx(name, a, env, user, call);
  const result = await handlers[name](ctx, a);
  if (ctx.dry) return { dry_run: true, requests: ctx.plan, result };
  return result;
}

/** Every catalog tool except local-only ones must have a handler. */
export const missingHandlers = serverTools.map((tool) => tool.name).filter((name) => name !== "apply" && !handlers[name]);
