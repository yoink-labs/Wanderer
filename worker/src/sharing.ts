import { ApiError, normalizeId, optionalText } from "./http";
import { attributionChanges, checkAttributionError, requireUniqueTraveler } from "./attribution";
import type { Env } from "./index";

export function tripGuests(env: Env, tripId: string) {
  return env.DB.prepare("SELECT id AS user_id, display_name FROM profiles WHERE guest_trip_id = ? ORDER BY created_at").bind(tripId);
}

export async function addGuest(env: Env, tripId: string, value: unknown) {
  const name = optionalText(value, "name", 100)?.trim();
  if (!name || /^(me|you)$/i.test(name)) throw new ApiError(400, "invalid_guest", "Choose a guest name other than me or you.");
  const guest = await env.DB.prepare(
    `INSERT INTO profiles (id, guest_trip_id, display_name)
     SELECT ?, ?2, ?3 WHERE (SELECT count(*) FROM profiles WHERE guest_trip_id = ?2) < 100
     ON CONFLICT DO NOTHING RETURNING id AS user_id, display_name AS name`,
  ).bind(crypto.randomUUID(), tripId, name).first();
  if (!guest) throw new ApiError(409, "invalid_guest", "That guest already exists or the trip has 100 guests.");
  return guest;
}

export function tripMembers(env: Env, tripId: string) {
  return env.DB.prepare(
    `SELECT m.trip_id, m.user_id, m.role, m.joined_at, p.id AS profile_id, p.display_name, p.email
       FROM trip_members m LEFT JOIN profiles p ON p.id = m.user_id
      WHERE m.trip_id = ?
      ORDER BY m.role = 'owner' DESC, m.joined_at ASC`,
  ).bind(tripId);
}

export async function transferEntries(env: Env, tripId: string, actor: string, ownerId: string, body: Record<string, unknown>) {
  const member = typeof body.member === "string" && normalizeId(body.member);
  const traveler = typeof body.traveler === "string" && body.traveler.trim();
  if (!!member === !!traveler || !(body.destination === null || (typeof body.destination === "string" && body.destination))) {
    throw new ApiError(400, "invalid_transfer", "Choose one person and a destination.");
  }
  const destination = body.destination && normalizeId(body.destination);
  if (member && (actor !== ownerId || member === ownerId)) {
    throw new ApiError(403, "owner_only", "Only the owner can remove another member.");
  }
  const changes = await attributionChanges(env, tripId, member ? { member } : { traveler: String(traveler) },
    destination, { actor: actor, replacement: typeof body.replacement === "string" ? body.replacement : undefined });
  if (member) await revokeMembership(env, tripId, member, changes);
  else await env.DB.batch(changes).catch(checkAttributionError);
}

export async function revokeMembership(env: Env, tripId: string, id: string, changes: D1PreparedStatement[] = []) {
  // Revoke any outstanding invitation in the same transaction. Keep the
  // account and all historical expenses, splits and payments intact.
  const results = await env.DB.batch([
    ...changes,
    env.DB.prepare(
      `DELETE FROM trip_invites WHERE trip_id = ?1 AND accepted_at IS NULL
         AND lower(email) = (SELECT lower(i.email) FROM identities i
           JOIN trip_members m ON m.user_id = i.profile_id WHERE m.trip_id = ?1 AND m.user_id = ?2)`,
    ).bind(tripId, id),
    env.DB.prepare("DELETE FROM place_votes WHERE trip_id = ? AND user_id = ?").bind(tripId, id),
    env.DB.prepare("DELETE FROM trip_members WHERE trip_id = ? AND user_id = ?").bind(tripId, id),
  ]).catch(checkAttributionError);
  if (!results.at(-1)!.meta.changes) throw new ApiError(404, "member_not_found", "This person is no longer on the trip.");
}

// An owner can revoke the inviting editor while their request is in flight.
// Check both people at the time of the write, before sending anything.
export async function saveInvite(env: Env, tripId: string, inviterId: string, email: string, role: string, token: string, traveler: string | null = null) {
  if (traveler) {
    const names = await env.DB.prepare("SELECT travelers FROM trips WHERE id=?").bind(tripId).first<string>("travelers");
    requireUniqueTraveler(JSON.parse(names ?? "[]"), traveler);
  }
  const inviteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  return env.DB.prepare(
    `INSERT INTO trip_invites (id, trip_id, email, role, token, expires_at, traveler)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8
     WHERE EXISTS (SELECT 1 FROM trips t WHERE t.id = ?2 AND
                   (t.owner_id = ?7 OR EXISTS (SELECT 1 FROM trip_members
                     WHERE trip_id = t.id AND user_id = ?7 AND role = 'editor')))
       AND (?8 IS NULL OR (EXISTS (SELECT 1 FROM trips,json_each(travelers) WHERE trips.id=?2 AND value=?8)
         AND NOT EXISTS (SELECT 1 FROM trip_invites WHERE trip_id=?2 AND traveler=?8 AND email!=?3
           AND accepted_at IS NULL AND (expires_at IS NULL OR expires_at>?9))))
       AND NOT EXISTS (SELECT 1 FROM trip_members m JOIN identities i ON i.profile_id = m.user_id
                       WHERE m.trip_id = ?2 AND lower(i.email) = ?3)
     ON CONFLICT (trip_id, email) DO UPDATE SET traveler = excluded.traveler, role = excluded.role, token = excluded.token, expires_at = excluded.expires_at, accepted_at = NULL
     RETURNING id, trip_id, email, role, token, expires_at, accepted_at, traveler`,
  )
    .bind(inviteId, tripId, email, role, token, expiresAt, inviterId, traveler, new Date().toISOString())
    .first<Record<string, unknown>>();
}

// Both paths check the live invite inside the write transaction. An invite
// withdrawn or replaced while a claim is in flight must not restore access.
export async function claimInvites(env: Env, userId: string, email: string, token: string | null = null) {
  const pending = `lower(email) = ?1 AND accepted_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)
                   AND (?3 IS NULL OR token = ?3)`;
  const now = new Date().toISOString();
  const linked = await env.DB.prepare(`SELECT trip_id,token,traveler FROM trip_invites WHERE ${pending} AND traveler IS NOT NULL`)
    .bind(email, now, token).all<{ trip_id: string; token: string; traveler: string }>();
  const changes: D1PreparedStatement[] = [];
  for (const invite of linked.results) {
    changes.push(...await attributionChanges(env, invite.trip_id, { traveler: invite.traveler }, userId,
      { token: invite.token, email, now }));
  }
  // Removing the placeholder detaches the invitation in the same transaction.
  // Linked invitations created after the read wait for the next claim.
  const ready = pending + " AND traveler IS NULL";
  const results = await env.DB.batch<{ trip_id: string; role: string }>([
    ...changes,
    env.DB.prepare(
      `INSERT INTO trip_members (trip_id, user_id, role)
       SELECT trip_id, ?4, role FROM trip_invites WHERE ${ready}
       ON CONFLICT (trip_id, user_id) DO NOTHING`,
    ).bind(email, now, token, userId),
    env.DB.prepare(`UPDATE trip_invites SET accepted_at = ?2 WHERE ${ready} RETURNING trip_id, role`)
      .bind(email, now, token),
  ]).catch(checkAttributionError);
  return results.at(-1)!.results;
}

/**
 * The email Clerk verified for this person's identity (kept current on every
 * sign-in). Invites are matched against it, never against the profile.
 */
export async function verifiedEmail(env: Env, userId: string): Promise<string> {
  const row = await env.DB.prepare("SELECT email FROM identities WHERE profile_id = ?")
    .bind(userId)
    .first<{ email: string | null }>();
  return (row?.email ?? "").toLowerCase();
}
