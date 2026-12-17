import type {
  Attachment,
  AttachmentLinks,
  AttachmentPatch,
  Bundle,
  CreatedBotToken,
  DeviceReview,
  DeviceToken,
  TokenScope,
  UpdatesEnvelope,
  ChecklistItem,
  Expense,
  ExpenseInput,
  FlightsEnvelope,
  Guide,
  GuidePlace,
  Invite,
  Member,
  NewTripInput,
  PersonalLayer,
  PersonalOverride,
  Place,
  PlaceComment,
  PlaceInput,
  Profile,
  Reservation,
  ReservationInput,
  Settlement,
  Trip,
} from "../types";

export const USE_TEST_AUTH = import.meta.env.VITE_USE_TEST_AUTH === "1";
export const TEST_TOKEN = (import.meta.env.VITE_WANDERER_TEST_TOKEN as string | undefined) ?? "";
export const API_URL = (
  (import.meta.env.VITE_API_URL as string | undefined) ||
  (USE_TEST_AUTH ? "http://127.0.0.1:8787" : "https://api.yoinklabs.dev")
).replace(/\/$/, "");

/** Shown in setup snippets for the CLI and MCP clients (spec §12). The web app itself keeps API_URL. */
export const MCP_HOST = "https://wanderer-api.yoinklabs.dev";

export class ApiRequestError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 0, code = "network_error") {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

type TokenGetter = () => Promise<string | null>;

async function parseError(response: Response): Promise<ApiRequestError> {
  let message = `Request failed (${response.status}).`;
  let code = "request_failed";
  try {
    const body = (await response.json()) as { error?: { message?: string; code?: string } };
    if (body?.error?.message) message = body.error.message;
    if (body?.error?.code) code = body.error.code;
  } catch {
    // Not JSON; keep the generic message.
  }
  return new ApiRequestError(message, response.status, code);
}

export class WandererApi {
  private getToken: TokenGetter | null;

  constructor(getToken: TokenGetter | null = null) {
    this.getToken = getToken;
  }

  setTokenGetter(getToken: TokenGetter | null): void {
    this.getToken = getToken;
  }

  private async request<T>(path: string, init: RequestInit = {}, withAuth = true): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (withAuth) {
      const token = this.getToken ? await this.getToken() : USE_TEST_AUTH ? TEST_TOKEN : null;
      if (token) headers.set("Authorization", `Bearer ${token}`);
    }
    let response: Response;
    try {
      response = await fetch(`${API_URL}${path}`, { ...init, headers });
    } catch {
      throw new ApiRequestError("You appear to be offline.", 0, "offline");
    }
    if (!response.ok) throw await parseError(response);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  // Identity
  me(): Promise<Profile> {
    return this.request("/v1/me");
  }

  updateMe(patch: Partial<Profile>): Promise<Profile> {
    return this.request("/v1/me", { method: "PATCH", body: JSON.stringify(patch) });
  }

  deleteMe(): Promise<{ deleted: boolean }> {
    return this.request("/v1/me", { method: "DELETE", body: JSON.stringify({ confirm: "delete" }) });
  }

  claimInvites(): Promise<{ claimed: string[] }> {
    return this.request("/v1/invites/claim", { method: "POST" });
  }

  // Trips
  trips(): Promise<Trip[]> {
    return this.request("/v1/trips");
  }

  createTrip(input: NewTripInput): Promise<Trip> {
    return this.request("/v1/trips", { method: "POST", body: JSON.stringify(input) });
  }

  getTrip(id: string): Promise<Trip> {
    return this.request(`/v1/trips/${encodeURIComponent(id)}`);
  }

  updateTrip(id: string, patch: Partial<Trip>, expectedTravelers?: string[]): Promise<Trip> {
    return this.request(`/v1/trips/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ ...patch, expected_travelers: expectedTravelers }),
    });
  }

  deleteTrip(id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async bundle(id: string): Promise<Bundle> {
    const bundle = await this.request<Bundle>(`/v1/trips/${encodeURIComponent(id)}/bundle`);
    bundle.suggestions ??= [];
    for (const expense of bundle.expenses) if (expense.subcategory) expense.category = expense.subcategory;
    return bundle;
  }

  shareLink(id: string): Promise<{ share_token: string }> {
    return this.request(`/v1/trips/${encodeURIComponent(id)}/share-link`, { method: "POST" });
  }

  // Days
  addDay(tripId: string, body: { day_index: number; date: string; title?: string | null; notes?: string | null }): Promise<Bundle["days"][number]> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/days`, { method: "POST", body: JSON.stringify(body) });
  }

  updateDay(tripId: string, dayId: string, patch: Partial<Bundle["days"][number]>): Promise<Bundle["days"][number]> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/days/${encodeURIComponent(dayId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deleteDay(tripId: string, dayId: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/days/${encodeURIComponent(dayId)}`, { method: "DELETE" });
  }

  // Places
  private suggestionPath(tripId: string, id: string) {
    return `/v1/trips/${encodeURIComponent(tripId)}/places/${encodeURIComponent(id)}`;
  }

  votePlace(tripId: string, id: string, value: -1 | 0 | 1): Promise<{
    place_id: string; upvotes: number; downvotes: number; score: number; my_vote: -1 | 0 | 1;
  }> {
    return this.request(this.suggestionPath(tripId, id) + "/vote", { method: "PUT", body: JSON.stringify({ value }) });
  }

  listPlaceComments(tripId: string, id: string): Promise<PlaceComment[]> {
    return this.request(this.suggestionPath(tripId, id) + "/comments");
  }

  addPlaceComment(tripId: string, id: string, body: string): Promise<PlaceComment> {
    return this.request(this.suggestionPath(tripId, id) + "/comments", { method: "POST", body: JSON.stringify({ body }) });
  }

  deletePlaceComment(tripId: string, id: string, commentId: string): Promise<{ deleted: boolean }> {
    return this.request(this.suggestionPath(tripId, id) + "/comments/" + encodeURIComponent(commentId), { method: "DELETE" });
  }

  addList(tripId:string,title:string,position:number):Promise<Bundle["lists"][number]> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/lists`,{method:'POST',body:JSON.stringify({title,position})});
  }

  addSuggestions(tripId: string, inputs: PlaceInput[]): Promise<Place[]> {
    const rows = inputs.map(input => ({ ...input, status: "suggested", day_id: null }));
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/places`, { method: "POST", body: JSON.stringify(rows) });
  }

  addPlace(tripId: string, body: PlaceInput): Promise<Place> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/places`, { method: "POST", body: JSON.stringify(body) });
  }

  updatePlace(tripId: string, id: string, patch: Partial<PlaceInput & Place>): Promise<Place> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/places/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deletePlace(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/places/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // Reservations
  addReservation(tripId: string, body: ReservationInput): Promise<Reservation> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/reservations`, { method: "POST", body: JSON.stringify(body) });
  }

  updateReservation(tripId: string, id: string, patch: Partial<ReservationInput>): Promise<Reservation> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/reservations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deleteReservation(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/reservations/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // Money
  addExpense(tripId: string, body: ExpenseInput): Promise<Expense> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/expenses`, { method: "POST", body: JSON.stringify(body) });
  }

  updateExpense(tripId: string, id: string, patch: Partial<ExpenseInput>): Promise<Expense> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/expenses/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deleteExpense(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/expenses/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  addSettlement(tripId: string, body: { from_user: string; to_user: string; amount: number; currency: string; settled_at?: string; note?: string | null }): Promise<Settlement> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/settlements`, { method: "POST", body: JSON.stringify(body) });
  }

  // Checklist
  addChecklistItem(tripId: string, title: string, position: number): Promise<ChecklistItem> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/checklist`, {
      method: "POST",
      body: JSON.stringify({ title, is_checked: false, position }),
    });
  }

  updateChecklistItem(tripId: string, id: string, patch: Partial<ChecklistItem>): Promise<ChecklistItem> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/checklist/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deleteChecklistItem(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/checklist/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // Personal layer
  personal(tripId: string): Promise<PersonalLayer> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal`);
  }

  putOverride(tripId: string, itemType: "place" | "reservation", itemId: string, hidden: boolean, data: Record<string, unknown>): Promise<PersonalOverride> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/overrides/${itemType}/${encodeURIComponent(itemId)}`, {
      method: "PUT",
      body: JSON.stringify({ hidden, data }),
    });
  }

  deleteOverride(tripId: string, itemType: "place" | "reservation", itemId: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/overrides/${itemType}/${encodeURIComponent(itemId)}`, {
      method: "DELETE",
    });
  }

  addPrivatePlace(tripId: string, body: PlaceInput): Promise<Place> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/places`, { method: "POST", body: JSON.stringify(body) });
  }

  updatePrivatePlace(tripId: string, id: string, patch: Partial<PlaceInput>): Promise<Place> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/places/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deletePrivatePlace(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/places/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  addPrivateReservation(tripId: string, body: ReservationInput): Promise<Reservation> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/reservations`, { method: "POST", body: JSON.stringify(body) });
  }

  updatePrivateReservation(tripId: string, id: string, patch: Partial<ReservationInput>): Promise<Reservation> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/reservations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deletePrivateReservation(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/personal/reservations/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  searchPlaces(query: string): Promise<Array<{place_id:number;display_name:string;name?:string;lat:string;lon:string;extratags?:Record<string,string>}>> {
    return this.request(`/v1/places/search?q=${encodeURIComponent(query)}`, {}, false);
  }

  // Flights
  flights(tripId: string): Promise<FlightsEnvelope> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/flights`);
  }

  // People
  members(tripId: string): Promise<Member[]> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/members`);
  }

  transferEntries(tripId: string, source: { member: string } | { traveler: string }, destination: string | null, replacement?: string) {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/attribution`, {
      method: "POST", body: JSON.stringify({ ...source, destination, replacement }),
    });
  }

  removeMember(tripId: string, userId: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
  }

  invites(tripId: string): Promise<Invite[]> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/invites`);
  }

  invite(tripId: string, email: string, role: "editor" | "viewer", traveler?: string): Promise<Invite> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/invites`, {
      method: "POST",
      body: JSON.stringify({ email, role, traveler }),
    });
  }

  deleteInvite(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/invites/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // Files
  attachments(tripId: string, filters: { reservation_id?: string; expense_id?: string; place_id?: string; kind?: string } = {}): Promise<Attachment[]> {
    const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => Boolean(value)) as Array<[string, string]>).toString();
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/attachments${query ? `?${query}` : ""}`);
  }

  uploadAttachment(tripId: string, file: File, links: AttachmentLinks = {}): Promise<Attachment> {
    const headers: Record<string, string> = {
      "Content-Type": file.type || "application/octet-stream",
      "x-file-name": headerSafeFileName(file.name),
    };
    if (links.reservation_id) headers["x-reservation-id"] = links.reservation_id;
    if (links.place_id) headers["x-place-id"] = links.place_id;
    if (links.expense_ids?.length) headers["x-expense-ids"] = links.expense_ids.join(",");
    else if (links.expense_id) headers["x-expense-id"] = links.expense_id;
    if (links.kind) headers["x-kind"] = links.kind;
    if (links.note) headers["x-note"] = encodeURIComponent(links.note);
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/attachments`, { method: "POST", body: file, headers });
  }

  updateAttachment(tripId: string, id: string, patch: AttachmentPatch): Promise<Attachment> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/attachments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  attachmentUrl(tripId: string, id: string): Promise<{ url: string }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/attachments/${encodeURIComponent(id)}/url`);
  }

  deleteAttachment(tripId: string, id: string): Promise<{ deleted: boolean }> {
    return this.request(`/v1/trips/${encodeURIComponent(tripId)}/attachments/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // Updates feed
  updates(options: { trip?: string; since?: string; limit?: number } = {}): Promise<UpdatesEnvelope> {
    const query = new URLSearchParams();
    if (options.trip) query.set("trip", options.trip);
    if (options.since) query.set("since", options.since);
    if (options.limit) query.set("limit", String(options.limit));
    const text = query.toString();
    return this.request(`/v1/updates${text ? `?${text}` : ""}`);
  }

  // Connected computers and bot tokens
  reviewDevice(code: string): Promise<DeviceReview> {
    return this.request("/v1/device/review", { method: "POST", body: JSON.stringify({ code }) });
  }

  approveDevice(code: string): Promise<DeviceReview> {
    return this.request("/v1/device/approve", { method: "POST", body: JSON.stringify({ code }) });
  }

  deviceTokens(): Promise<DeviceToken[]> {
    return this.request("/v1/device/tokens");
  }

  createBotToken(name: string, scope: TokenScope): Promise<CreatedBotToken> {
    return this.request("/v1/device/tokens", { method: "POST", body: JSON.stringify({ name, scope }) });
  }

  revokeToken(id: string): Promise<{ revoked: boolean }> {
    return this.request("/v1/device/revoke", { method: "POST", body: JSON.stringify({ id }) });
  }

  // Public guides
  guides(query = ""): Promise<Guide[]> {
    const q = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
    return this.request(`/v1/guides${q}`, {}, false);
  }

  guide(id: string): Promise<Guide> {
    return this.request(`/v1/guides/${encodeURIComponent(id)}`, {}, false);
  }

  guidePlaces(id: string): Promise<GuidePlace[]> {
    return this.request(`/v1/guides/${encodeURIComponent(id)}/places`, {}, false);
  }
}

/**
 * Header values must be ISO-8859-1. Keep accents readable by stripping marks,
 * then replace anything still outside printable ASCII.
 */
export function headerSafeFileName(name: string): string {
  const cleaned = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim();
  return cleaned || "file";
}

export function shareUrl(token: string | null): string | null {
  if (!token) return null;
  return `${API_URL}/s/${encodeURIComponent(token)}`;
}
