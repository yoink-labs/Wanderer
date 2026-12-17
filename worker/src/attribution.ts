import { equalShares, memberAmount, type Payer } from "../shared/tripCosts";
import { ApiError } from "./http";
import type { Env } from "./index";

type Source = { traveler: string } | { member: string };
type Share = { user_id: string; amount: number; weight: number | null };
type Entry = {
  id: string; amount: number; paid_by: string | null; external_payer: string | null;
  passenger: string | null; passenger_id: string | null; payers: Payer[] | null; split_with: string[]; splits: Share[];
};

// Read only attribution fields. Recheck the same snapshot inside the batch so a
// concurrent payment edit can never be overwritten by a stale transfer.
const entries = `SELECT json_group_array(json_object(
  'id',id,'amount',amount,'paid_by',paid_by,'external_payer',external_payer,
  'passenger',passenger,'passenger_id',passenger_id,'payers',json(payers),'split_with',json(split_with),'split_mode',split_mode,
  'splits',(SELECT json_group_array(json_object('user_id',user_id,'amount',amount,'weight',weight) ORDER BY id)
            FROM expense_splits WHERE expense_id=e.id AND trip_id=e.trip_id)
  ) ORDER BY id) FROM expenses e WHERE trip_id=?1`;

function conflict(message: string): never {
  throw new ApiError(409, "people_changed", message);
}

export function requireUniqueTraveler(names: string[], traveler: string) {
  if (!names.includes(traveler) || names.some(n => n !== traveler && n.toLowerCase() === traveler.toLowerCase())) {
    conflict("Refresh the trip and make sure each traveler has a distinct name before linking.");
  }
}

export async function attributionChanges(
  env: Env, tripId: string, source: Source, destination: string | null,
  authorization: { actor: string; replacement?: string } | { token: string; email: string; now: string },
) {
  const member = "member" in source ? source.member : null;
  const traveler = "traveler" in source ? source.traveler : null;
  const db = env.DB;
  const state = await db.prepare(`SELECT travelers, (${entries}) AS entries FROM trips WHERE id=?1`)
    .bind(tripId).first<{ travelers: string; entries: string }>();
  if (!state) throw new ApiError(404, "trip_not_found", "Trip not found.");
  const names: string[] = JSON.parse(state.travelers);
  if (traveler) requireUniqueTraveler(names, traveler);
  const replacement = "actor" in authorization ? authorization.replacement : undefined;
  if (replacement !== undefined && (!traveler || destination || replacement === traveler || !names.includes(replacement))) {
    conflict("Choose another placeholder on this trip.");
  }
  if (replacement) requireUniqueTraveler(names, replacement);
  const target = destination ? await db.prepare(
    `SELECT coalesce(nullif(trim(display_name),''),email,'Traveler') AS name FROM profiles WHERE id=?`,
  ).bind(destination).first<{ name: string }>() : null;
  if (destination && (!target || member === destination)) conflict("Choose another trip member.");

  const guard: string[] = ["travelers=?2", `(${entries})=?3`];
  const args = [tripId, state.travelers, state.entries];
  if ("actor" in authorization) {
    args.push(authorization.actor);
    guard.push(member ? "owner_id=?4" : `EXISTS (SELECT 1 FROM trip_members WHERE trip_id=?1 AND user_id=?4 AND role IN ('owner','editor'))`);
    if (destination) {
      args.push(destination);
      guard.push("EXISTS (SELECT 1 FROM trip_members WHERE trip_id=?1 AND user_id=?5)");
    }
  } else {
    args.push(authorization.token, authorization.email, authorization.now, traveler!);
    guard.push(`EXISTS (SELECT 1 FROM trip_invites WHERE trip_id=?1 AND token=?4 AND lower(email)=?5
      AND accepted_at IS NULL AND (expires_at IS NULL OR expires_at>?6) AND traveler=?7)`);
  }
  if (member) {
    args.push(member);
    guard.push(`EXISTS (SELECT 1 FROM trip_members WHERE trip_id=?1 AND user_id=?${args.length} AND role!='owner')`);
  }
  args.push(JSON.stringify(names.filter(name => name !== traveler)));
  // A failed precondition violates travelers NOT NULL, rolling back the entire D1 batch.
  const changes = [db.prepare(`UPDATE trips SET travelers=CASE WHEN ${guard.join(" AND ")}
    THEN ?${args.length} ELSE NULL END WHERE id=?1`).bind(...args)];

  // Anonymous ledger identities carry non-null shares and settlement endpoints
  // without a login, membership or access to the trip.
  // Reserve a UUIDv8 namespace for anonymous shares, distinct from UUIDv4 accounts.
  const id = destination ?? crypto.randomUUID().replace(/^.{8}-(....)-./, "00000000-$1-8");
  if (member && !destination) {
    changes.push(db.prepare("INSERT INTO profiles (id,display_name,anonymous_trip) VALUES (?,'Unassigned',?)").bind(id, tripId));
  }
  const updates = [];
  const newShares = [];
  // Older tickets used only a passenger label. Match an account label only
  // when no other account or placeholder has the same name.
  let passengerLabel = traveler;
  if (member) {
    const roster = await db.prepare(`SELECT m.user_id,p.display_name FROM trip_members m JOIN profiles p ON m.user_id=p.id
      WHERE m.trip_id=?`).bind(tripId).all<{ user_id: string; display_name: string | null }>();
    const label = roster.results.find(m => m.user_id === member)?.display_name?.trim().toLowerCase();
    if (label && !names.some(n => n.toLowerCase() === label) &&
        !roster.results.some(m => m.user_id !== member && m.display_name?.trim().toLowerCase() === label)) passengerLabel = label;
  }
  const matches = (value?: string | null, name = traveler) => !!name && value?.trim().toLowerCase() === name.toLowerCase();
  for (const e of JSON.parse(state.entries) as Entry[]) {
    const paid = member ? e.paid_by === member : matches(e.external_payer);
    const passenger = e.passenger_id ? e.passenger_id === member : matches(e.passenger, passengerLabel);
    const shared = e.payers?.some(p => member ? p.user_id === member : matches(p.external_payer));
    const split = member && (e.split_with.includes(member) || e.splits.some(s => s.user_id === member));
    if (!paid && !passenger && !shared && !split) continue;
    if (passenger) {
      e.passenger = target?.name ?? replacement ?? null;
      e.passenger_id = destination;
    }
    if (paid) {
      e.paid_by = member || destination ? id : null;
      e.external_payer = e.paid_by ? null : replacement ?? "Unassigned";
    }
    const before = memberAmount(e);
    if (shared && e.payers) {
      const merged = new Map<string, Payer>();
      for (let p of e.payers) {
        if (member ? p.user_id === member : matches(p.external_payer)) {
          const { amount, payment_method } = p;
          p = member || destination ? { user_id: id, amount, payment_method }
            : { external_payer: replacement ?? "Unassigned", amount, payment_method };
        }
        const key = p.user_id ?? "outside:" + p.external_payer?.toLowerCase();
        const prior = merged.get(key);
        if (prior) {
          if (prior.payment_method && p.payment_method && prior.payment_method !== p.payment_method) {
            conflict("The same payer would have two payment methods. Review those payments before transferring.");
          }
          prior.payment_method ??= p.payment_method;
          prior.amount = Math.round((prior.amount + p.amount) * 100) / 100;
        } else merged.set(key, p);
      }
      e.payers = [...merged.values()];
    }
    const added = Math.round((memberAmount(e) - before) * 100) / 100;
    // If two shares collapse, or an outside contribution becomes a member's,
    // freeze exact cents so nobody else's debt changes.
    const collision = split && (e.split_with.includes(id) || e.splits.some(s => s.user_id === id));
    const exact = (collision || added > 0) && (e.splits.length > 0 || e.split_with.length > 0);
    if (exact) {
      const shares = e.splits.some(s => s.amount > 0) ? e.splits : equalShares(before, e.split_with);
      const cents = new Map<string, number>();
      for (const s of shares) {
        const user = s.user_id === member ? id : s.user_id;
        cents.set(user, (cents.get(user) ?? 0) + Math.round(s.amount * 100));
      }
      if (added > 0) cents.set(id, (cents.get(id) ?? 0) + Math.round(added * 100));
      for (const [user, amount] of cents) {
        newShares.push({ id: crypto.randomUUID(), expense: e.id, user, amount: amount / 100 });
      }
      e.split_with = [...cents.keys()];
    } else if (split) {
      e.split_with = e.split_with.map(user => user === member ? id : user);
    }
    updates.push({ ...e, splits: undefined, exact: !!exact });
  }

  // Bulk writes keep the number of D1 statements independent of trip length.
  if (updates.length) {
    changes.push(db.prepare(`UPDATE expenses SET
      paid_by=u.value->>'paid_by', external_payer=u.value->>'external_payer',
      passenger=u.value->>'passenger', passenger_id=u.value->>'passenger_id',
      payers=u.value->>'payers', split_with=u.value->>'split_with',
      split_mode=CASE WHEN u.value->>'exact' THEN 'exact' ELSE split_mode END
      FROM json_each(?) u WHERE expenses.trip_id=? AND expenses.id=u.value->>'id'`)
      .bind(JSON.stringify(updates), tripId));
  }
  if (newShares.length) {
    const data = JSON.stringify(newShares);
    changes.push(db.prepare(`DELETE FROM expense_splits WHERE trip_id=? AND expense_id IN
      (SELECT value->>'expense' FROM json_each(?))`).bind(tripId, data));
    changes.push(db.prepare(`INSERT INTO expense_splits (id,trip_id,expense_id,user_id,amount)
      SELECT value->>'id',?,value->>'expense',value->>'user',value->>'amount' FROM json_each(?)`).bind(tripId, data));
  }
  if (member) {
    changes.push(db.prepare("UPDATE expense_splits SET user_id=? WHERE trip_id=? AND user_id=?").bind(id, tripId, member));
    changes.push(db.prepare(`UPDATE settlements SET
      from_user=CASE WHEN from_user=?2 THEN ?3 ELSE from_user END,
      to_user=CASE WHEN to_user=?2 THEN ?3 ELSE to_user END
      WHERE trip_id=?1 AND (from_user=?2 OR to_user=?2) AND from_user!=?3 AND to_user!=?3`).bind(tripId, member, id));
    // Never turn a historical settlement into a payment to oneself.
    changes.push(db.prepare(`UPDATE trips SET travelers=NULL WHERE id=?1 AND EXISTS
      (SELECT 1 FROM settlements WHERE trip_id=?1 AND (from_user=?2 OR to_user=?2))`).bind(tripId, member));
    if (await db.prepare(`SELECT 1 FROM settlements WHERE trip_id=?1 AND
      ((from_user=?2 AND to_user=?3) OR (from_user=?3 AND to_user=?2))`).bind(tripId, member, id).first()) {
      conflict("These people settled a payment with each other. Keep the history or choose another person.");
    }
  }
  return changes;
}

export function checkAttributionError(error: unknown): never {
  if (String(error).includes("NOT NULL constraint failed: trips.travelers")) {
    conflict("The people or payments changed. Refresh the trip and try again.");
  }
  throw error;
}
