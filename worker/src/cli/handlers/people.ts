/** Members, invites, the public share link, and your private layer on a trip. */
import { ApiError, shareBase } from "../../http";
import type { Ctx } from "../operations";
import { pick } from "../resolve";
import {
  defined,
  destructive,
  placeView,
  reservationView,
  sharedPlaceRef,
  sharedReservationRef,
  type Handler,
  type Row,
} from "../shared";

async function personalItem(ctx: Ctx, a: Row) {
  const b = await ctx.bundle();
  if (!!a.place === !!a.reservation) throw new ApiError(400, "invalid_item", "Name either a place or a reservation.");
  const row = a.place ? sharedPlaceRef(b, a.place) : sharedReservationRef(b, a.reservation);
  const itemType = a.place ? "place" : "reservation";
  const existing = b.personal.overrides.find((o) => o.item_type === itemType && o.item_id === row.id);
  return { b, row, itemType, existing, path: `${ctx.base(b)}/personal/overrides/${itemType}/${row.id}` };
}

export const peopleHandlers: Record<string, Handler> = {
  async guests_add(ctx, a) {
    return ctx.write("POST", `/v1/trips/${await ctx.tripId()}/guests`, { name: a.name });
  },
  async members_list(ctx) {
    const b = await ctx.bundle();
    return [
      ...b.members.map((m) => ({ user_id: m.user_id, name: m.display_name, email: m.email, role: m.role, you: m.user_id === ctx.user.id || undefined })),
      ...b.guests.map(g => ({ user_id: g.user_id, name: g.display_name, role: "guest" })),
    ];
  },
  async invites_list(ctx) {
    return ctx.get(`/v1/trips/${await ctx.tripId()}/invites`);
  },
  async invites_create(ctx, a) {
    const tripId = await ctx.tripId();
    const row = await ctx.write("POST", `/v1/trips/${tripId}/invites`, { email: a.email, role: a.role ?? "editor" });
    return defined({ ...row, token: undefined, link: row.token ? `${shareBase(ctx.env)}/invite/${row.token}` : undefined });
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
    return { url: token ? `${shareBase(ctx.env)}/s/${token}` : null, rotated: Boolean(a.rotate) };
  },

  // Only you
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
};
