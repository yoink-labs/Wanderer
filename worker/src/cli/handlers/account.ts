/** Who you are, your profile, places you have been, and the cross-trip feeds. */
import { pick } from "../resolve";
import { defined, destructive, type Handler, type Row } from "../shared";

export const accountHandlers: Record<string, Handler> = {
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

  // History
  visited_list: (ctx) => ctx.get("/v1/visited"),
  visited_add: (ctx, a) => ctx.write("POST", "/v1/visited", defined({ country_code: String(a.country).toUpperCase(), city: a.city, year: a.year })),
  async visited_remove(ctx, a) {
    const rows = await ctx.get<Row[]>("/v1/visited");
    const ref = String(a.visited);
    const matches = rows.filter((r) => r.id === ref || (r.country_code === ref.toUpperCase() && (!a.city || String(r.city ?? "").toLowerCase() === String(a.city).toLowerCase())));
    const row = matches.length === 1 ? matches[0] : pick(matches.length ? matches : rows, ref, { what: "visited place", names: (r) => [r.country_code, r.city], label: (r) => `${r.country_code}${r.city ? ` ${r.city}` : ""}${r.year ? ` ${r.year}` : ""}` });
    return destructive(ctx, `Remove ${row.country_code}${row.city ? ` (${row.city})` : ""} from your visited places`, row, () => ctx.write("DELETE", `/v1/visited/${row.id}`));
  },

  // Feed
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
