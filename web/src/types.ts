import type { Payer } from "../../worker/shared/tripCosts";
export type PlaceCategory = "sight" | "food" | "lodging" | "activity" | "transport" | "shopping" | "note";
export type ReservationType = "flight" | "lodging" | "car" | "restaurant" | "train" | "other";
export type ExpenseCategory = "flights" | "food" | "lodging" | "transport" | "activities" | "shopping" | "other";
export type SplitMode = "equal" | "exact" | "percent" | "shares";
export type TripRole = "owner" | "editor" | "viewer";

export interface Profile {
  id: string;
  email: string | null;
  display_name: string | null;
  avatar_url: string | null;
  locale: string;
  currency: string;
  units: string;
}

interface TripReferences {
  ledgerly_id?: string | null;
  travelers?: string[];
}

export interface Trip extends TripReferences {
  id: string;
  owner_id: string;
  title: string;
  destination: string | null;
  start_date: string | null;
  end_date: string | null;
  currency: string;
  cover_url: string | null;
  cover_color: string | null;
  notes: string | null;
  timezone: string;
  share_token: string | null;
  created_at?: string;
  updated_at?: string;
  place_count?: number;
}

export interface TripDay {
  id: string;
  trip_id: string;
  day_index: number;
  date: string | null;
  title: string | null;
  notes: string | null;
}

export type PlaceStatus = "planned" | "suggested" | "maybe" | "dismissed";

interface Recommendation {
  status?: PlaceStatus;
  tags?: string[];
  source?: string | null;
  recommended_by?: string | null;
}

export interface PlaceComment {
  id: string;
  place_id: string;
  trip_id: string;
  user_id: string;
  author_name: string | null;
  author_email: string | null;
  author_avatar_url: string | null;
  body: string;
  created_at: string;
  updated_at: string;
}

export interface Place extends Recommendation {
  upvotes?: number;
  downvotes?: number;
  score?: number;
  my_vote?: -1 | 0 | 1;
  comment_count?: number;
  guestComments?: PlaceComment[];
  id: string;
  trip_id: string;
  day_id: string | null;
  list_id: string | null;
  name: string;
  address: string | null;
  lat: number | null;
  lng: number | null;
  category: PlaceCategory;
  notes: string | null;
  website: string | null;
  phone: string | null;
  description?: string | null;
  opening_hours?: string | null;
  photo_credit?: string | null;
  photo_source_url?: string | null;
  price_level: number | null;
  rating: number | null;
  photo_url: string | null;
  start_time: string | null;
  end_time: string | null;
  position: number;
  visited_at: string | null;
  created_by?: string | null;
  created_at?: string;
  /** Client-only: this stop comes from the personal layer. */
  _private?: boolean;
  /** Client-only: this shared stop has a personal override. */
  _overridden?: boolean;
}

export interface TripList {
  id: string;
  trip_id: string;
  title: string;
  position: number;
}

export interface Reservation {
  id: string;
  trip_id: string;
  type: ReservationType;
  title: string;
  provider: string | null;
  confirmation_code: string | null;
  start_at: string | null;
  end_at: string | null;
  start_location: string | null;
  end_location: string | null;
  cost: number | null;
  currency: string | null;
  notes: string | null;
  metadata: Record<string, unknown>;
  created_by?: string | null;
  created_at?: string;
  _private?: boolean;
  _overridden?: boolean;
}

export interface PaymentDetails {
  payers?: Payer[] | null;
  reservation_ids?: string[];
  external_payer?: string | null;
  card_label?: string | null;
  reimbursement?: "none" | "pending" | "reimbursed";
  reservation_id?: string | null;
  passenger?: string | null;
  passenger_id?: string | null;
  ticket_number?: string | null;
  exchanged_ticket_number?: string | null;
  credit_reference?: string | null;
  credit_applied?: number | null;
  credit_issued?: number | null;
}

export interface Expense extends PaymentDetails {
  subcategory?: "flights" | null;
  id: string;
  trip_id: string;
  title: string;
  amount: number;
  currency: string;
  category: ExpenseCategory;
  paid_by: string | null;
  split_with: string[];
  split_mode: SplitMode;
  spent_at: string;
  notes: string | null;
  place_id: string | null;
  created_by?: string | null;
  created_at?: string;
}

export interface ExpenseSplit {
  id: string;
  trip_id: string;
  expense_id: string;
  user_id: string;
  amount: number;
  weight: number | null;
}

export interface Settlement {
  id: string;
  trip_id: string;
  from_user: string;
  to_user: string;
  amount: number;
  currency: string;
  settled_at: string;
  note: string | null;
  created_by?: string | null;
  created_at?: string;
}

export interface ChecklistItem {
  id: string;
  trip_id: string;
  title: string;
  is_checked: boolean;
  position: number;
  created_by?: string | null;
  created_at?: string;
}

export interface Member {
  trip_id?: string;
  user_id: string;
  role: TripRole;
  profile_id?: string | null;
  display_name: string | null;
  email: string | null;
  joined_at?: string;
  profiles?: { id: string; display_name: string | null; email: string | null } | null;
}

export interface PersonalOverride {
  item_type: "place" | "reservation";
  item_id: string;
  hidden: boolean;
  data: Record<string, unknown>;
  updated_at?: string;
}

export interface PersonalLayer {
  overrides: PersonalOverride[];
  private_places: Place[];
  private_reservations: Reservation[];
}

export type AttachmentKind = "receipt" | "confirmation" | "ticket" | "boarding_pass" | "insurance" | "id" | "document";

/** A file stored with a trip. `kind`, `expense_id` and `note` arrive with the CLI/MCP migration. */
export interface Attachment {
  id: string;
  trip_id: string;
  reservation_id: string | null;
  place_id: string | null;
  expense_id?: string | null;
  expense_ids?: string[];
  kind?: AttachmentKind | string | null;
  note?: string | null;
  name: string;
  mime_type: string | null;
  size_bytes: number | null;
  created_by?: string | null;
  created_at?: string;
}

export interface AttachmentLinks {
  reservation_id?: string | null;
  place_id?: string | null;
  expense_id?: string | null;
  expense_ids?: string[];
  kind?: AttachmentKind;
  note?: string | null;
}

export interface AttachmentPatch extends AttachmentLinks {
  name?: string;
}

/** What changed on a flight, from the flight watcher (worker/src/flightWatch.ts). */
export type FlightUpdateKind = "status" | "delay" | "gate" | "terminal" | "time" | "cancelled" | "diverted" | "landed";

export interface TripUpdate {
  id: string;
  /** "flight" for a flight change; "starts_soon" and "checkout" are reminders. */
  type: "flight" | "starts_soon" | "checkout" | (string & {});
  /** Set for flight changes only. */
  kind?: FlightUpdateKind;
  trip_id: string | null;
  trip_title: string | null;
  reservation_id: string | null;
  title: string;
  summary: string | null;
  changes?: Array<{ field: string; from: unknown; to: unknown }> | null;
  created_at: string;
}

/** Without `since`: the newest updates of the last week, newest first, `has_more` false. */
export interface UpdatesEnvelope {
  updates: TripUpdate[];
  cursor: string | null;
  /** Only meaningful when paging with `since`. Older Workers omit it. */
  has_more?: boolean;
}

export type TokenScope = "read" | "write";

export interface DeviceToken {
  id: string;
  name: string;
  kind: "device" | "bot";
  scope: TokenScope;
  created_at: number | string;
  last_used: number | string | null;
}

export interface DeviceReview {
  name: string;
  scope: TokenScope;
}

export interface CreatedBotToken {
  id: string;
  name: string;
  kind: "bot";
  scope: TokenScope;
  token: string;
}

export interface Bundle {
  trip: Trip;
  days: TripDay[];
  places: Place[];
  suggestions: Place[];
  lists: TripList[];
  reservations: Reservation[];
  expenses: Expense[];
  expense_splits: ExpenseSplit[];
  settlements: Settlement[];
  checklist: ChecklistItem[];
  members: Member[];
  personal: PersonalLayer;
  /** Present once the Worker ships attachment links; absent on older Workers. */
  attachments?: Attachment[];
}

export interface Invite {
  traveler?: string | null;
  id: string;
  trip_id: string;
  email: string;
  role: TripRole;
  token?: string;
  expires_at: string | null;
  accepted_at: string | null;
  created_at?: string;
  email_delivered?: boolean;
}

export interface FlightEnd {
  airport: string | null;
  airport_name: string | null;
  city: string | null;
  terminal: string | null;
  gate: string | null;
  scheduled: string | null;
  estimated: string | null;
  actual: string | null;
  delay_minutes: number | null;
}

export interface FlightStatus {
  flight_number: string;
  date: string;
  status: string;
  status_label: string;
  airline: { name: string | null; iata: string | null } | null;
  aircraft: string | null;
  departure: FlightEnd;
  arrival: FlightEnd;
  great_circle_km: number | null;
  updated_at: string;
  source: string;
  attribution: string;
}

export interface FlightLookup {
  flight: FlightStatus | null;
  cached: boolean;
  stale: boolean;
  fetched_at?: string | null;
  attribution: string;
  budget_exhausted: boolean;
}

export interface FlightBudget {
  units_used: number;
  requests_used: number;
  units_cap: number;
  requests_cap: number;
}

export interface FlightsEnvelope {
  flights: Record<string, FlightLookup>;
  refreshed?: number;
  attribution: string;
  budget: FlightBudget;
}

export interface Guide {
  id: string;
  title: string;
  summary: string | null;
  destination: string | null;
  cover_url: string | null;
  is_published?: boolean;
}

export interface GuidePlace {
  id: string;
  guide_id: string;
  name: string;
  address: string | null;
  lat: number | null;
  lng: number | null;
  notes: string | null;
  photo_url: string | null;
  position: number;
}

export interface NewTripInput extends TripReferences {
  title: string;
  destination: string;
  start_date: string;
  end_date: string;
  currency: string;
  timezone: string;
}

export interface PlaceInput extends Recommendation {
  day_id?: string | null;
  list_id?: string | null;
  name: string;
  address?: string | null;
  lat?: number | null;
  lng?: number | null;
  category?: PlaceCategory;
  notes?: string | null;
  website?: string | null;
  phone?: string | null;
  description?: string | null;
  opening_hours?: string | null;
  photo_credit?: string | null;
  photo_source_url?: string | null;
  price_level?: number | null;
  rating?: number | null;
  photo_url?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  position?: number;
  visited_at?: string | null;
}

export interface ReservationInput {
  type: ReservationType;
  title: string;
  provider?: string | null;
  confirmation_code?: string | null;
  start_at?: string | null;
  end_at?: string | null;
  start_location?: string | null;
  end_location?: string | null;
  cost?: number | null;
  currency?: string | null;
  notes?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ExpenseInput extends PaymentDetails {
  title: string;
  amount: number;
  currency: string;
  category: ExpenseCategory;
  paid_by: string | null;
  split_with: string[];
  split_mode: SplitMode;
  spent_at: string;
  notes?: string | null;
  place_id?: string | null;
  splits?: Array<{ user_id: string; amount: number; weight?: number | null }>;
}

export interface ApiErrorShape {
  error?: { code?: string; message?: string };
}
