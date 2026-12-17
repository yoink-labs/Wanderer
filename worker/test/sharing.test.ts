import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addMember, call, createTrip, json, seedProfile, token } from "./helpers";

async function addStop(owner: string, tripId: string, name: string, extra: Record<string, unknown> = {}) {
  const days = await json<any[]>(await call("GET", `/v1/trips/${tripId}/days`, { token: token(owner) }));
  const response = await call("POST", `/v1/trips/${tripId}/places`, {
    token: token(owner),
    body: { name, day_id: days[0].id, category: "food", address: "Rua Augusta 1", notes: "PRIVATE NOTE", ...extra },
  });
  expect(response.status).toBe(201);
}

describe("public shared trip page", () => {
  it("shows the itinerary but never people, notes or costs", async () => {
    const trip = await createTrip("share_owner");
    await addStop("share_owner", trip.id, "Time Out Market");
    await call("POST", `/v1/trips/${trip.id}/expenses`, {
      token: token("share_owner"),
      body: { title: "Secret dinner", amount: 999, spent_at: "2026-11-12" },
    });

    const response = await call("GET", `/s/${trip.share_token}`, { token: null });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await response.text();
    expect(html).toContain("Lisbon in November");
    expect(html).toContain("Time Out Market");
    expect(html).not.toContain("PRIVATE NOTE");
    expect(html).not.toContain("Secret dinner");
    expect(html).not.toContain("share_owner");
  });

  it("excludes suggestions from the agenda and public itinerary even with stale schedule data", async () => {
    const trip = await createTrip("agenda_owner");
    const start_time = new Date(Date.now() + 3600000).toISOString();
    await addStop("agenda_owner", trip.id, "Planned lunch", { start_time });
    await addStop("agenda_owner", trip.id, "Tentative lunch", { start_time });
    // Exercise both read guards independently of the write-time cleanup.
    await env.DB.prepare("UPDATE places SET status = 'suggested' WHERE trip_id = ? AND name = ?")
      .bind(trip.id, "Tentative lunch").run();
    const agenda = await json(await call("GET", `/v1/agenda?trip=${trip.id}`, { token: token("agenda_owner") }));
    expect(agenda.items).toMatchObject([{ kind: "stop", title: "Planned lunch" }]);
    const html = await (await call("GET", `/s/${trip.share_token}`, { token: null })).text();
    expect(html).toContain("Planned lunch");
    expect(html).not.toContain("Tentative lunch");
  });

  it("escapes HTML in trip content", async () => {
    const trip = await createTrip("share_xss");
    await addStop("share_xss", trip.id, "<script>alert(1)</script>");
    const html = await (await call("GET", `/s/${trip.share_token}`, { token: null })).text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("returns a friendly 404 for unknown or malformed tokens", async () => {
    expect((await call("GET", `/s/${crypto.randomUUID()}`, { token: null })).status).toBe(404);
    expect((await call("GET", "/s/not-a-token", { token: null })).status).toBe(404);
  });

  it("turns the old link off when the owner makes a new one", async () => {
    const trip = await createTrip("share_rotate");
    const rotated = await call("POST", `/v1/trips/${trip.id}/share-link`, { token: token("share_rotate") });
    expect(rotated.status).toBe(200);
    const { share_token } = await json<{ share_token: string }>(rotated);
    expect(share_token).not.toBe(trip.share_token);
    expect((await call("GET", `/s/${trip.share_token}`, { token: null })).status).toBe(404);
    expect((await call("GET", `/s/${share_token}`, { token: null })).status).toBe(200);
  });

  it("only lets the owner change the link", async () => {
    const trip = await createTrip("share_owner2");
    const editorMe = await json<{ id: string }>(await call("GET", "/v1/me", { token: token("share_editor") }));
    await env.DB.prepare("INSERT INTO trip_members (trip_id, user_id, role) VALUES (?, ?, 'editor')").bind(trip.id, editorMe.id).run();
    const response = await call("POST", `/v1/trips/${trip.id}/share-link`, { token: token("share_editor") });
    expect(response.status).toBe(403);
  });
});

describe("trip access", () => {
  it("only lets the owner revoke another member on this trip and requires a fresh invitation to rejoin", async () => {
    const trip = await createTrip("owner");
    const other = await createTrip("owner");
    const owner = { token: token("owner") };
    const email = "friend@example.test";
    const editor = { token: token(`editor|${email}`) };
    const editorId = await seedProfile("editor", email);
    const viewerId = await seedProfile("viewer");
    const path = `/v1/trips/${trip.id}`;
    const member = `${path}/members/${editorId}`;
    const invite = () => call("POST", `${path}/invites`, { ...owner, body: { email, role: "viewer" } });
    // A legacy pending invite may exist alongside membership.
    const old = await json(await invite());
    await addMember(trip.id, editorId);
    await addMember(other.id, editorId);
    await addMember(trip.id, viewerId, "viewer");

    expect((await call("DELETE", `${path}/members/${trip.owner_id}`, owner)).status).toBe(403);
    expect((await call("DELETE", `${path}/members/${viewerId}`, editor)).status).toBe(403);
    expect((await call("DELETE", member, { token: token("viewer") })).status).toBe(403);
    expect((await call("DELETE", member, { token: token("outsider") })).status).toBe(404);
    expect((await invite()).status).toBe(409);
    expect((await call("DELETE", member, owner)).status).toBe(200);
    expect((await call("POST", `/v1/invites/${old.token}/accept`, editor)).status).toBe(404);
    expect(await json(await call("POST", "/v1/invites/claim", editor))).toEqual({ claimed: [] });
    expect((await call("GET", `${path}/bundle`, editor)).status).toBe(404);
    expect((await call("GET", `/v1/trips/${other.id}`, editor)).status).toBe(200);

    const fresh = await json(await invite());
    const accepted = await call("POST", `/v1/invites/${fresh.token}/accept`, editor);
    expect(await json(accepted)).toEqual({ trip_id: trip.id, role: "viewer" });
    expect((await call("DELETE", `${path}/invites/${fresh.id}`, owner)).status).toBe(409);
    expect((await call("GET", path, editor)).status).toBe(200);
  });

  it("protects name-only travelers from stale edits without creating memberships", async () => {
    const trip = await createTrip("groupowner");
    const path = `/v1/trips/${trip.id}`;
    const owner = { token: token("groupowner") };
    await addMember(trip.id, await seedProfile("writer"));
    await addMember(trip.id, await seedProfile("reader"), "viewer");
    const body = { travelers: ["Jo"], expected_travelers: [] };
    expect((await call("PATCH", path, { token: token("reader"), body })).status).toBe(403);
    expect((await call("PATCH", path, { token: token("writer"), body })).status).toBe(200);
    const stale = await call("PATCH", path, { ...owner, body: { ...body, travelers: ["Lee"] } });
    expect(stale.status).toBe(409);
    const bundle = await json(await call("GET", `${path}/bundle`, owner));
    expect(bundle.trip.travelers).toEqual(["Jo"]);
    expect(bundle.members).toHaveLength(3);
  });
});

describe("invites", () => {
  it("claims pending invites for the signed-in email and shows a landing page", async () => {
    const trip = await createTrip("inv_owner");
    const created = await call("POST", `/v1/trips/${trip.id}/invites`, {
      token: token("inv_owner"),
      body: { email: "Friend@Example.com", role: "editor" },
    });
    expect(created.status).toBe(201);
    const invite = await json<{ token: string }>(created);

    const page = await call("GET", `/invite/${invite.token}`, { token: null });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Lisbon in November");
    expect(html).not.toContain("friend@example.com");

    // Someone else signing in claims nothing.
    const stranger = await json<{ claimed: string[] }>(
      await call("POST", "/v1/invites/claim", { token: token("inv_stranger|stranger@example.com") }),
    );
    expect(stranger.claimed).toEqual([]);

    // The invited person (email casing differs) gets the trip once.
    const first = await json<{ claimed: string[] }>(
      await call("POST", "/v1/invites/claim", { token: token("inv_friend|friend@example.com") }),
    );
    expect(first.claimed).toEqual([trip.id]);
    const again = await json<{ claimed: string[] }>(
      await call("POST", "/v1/invites/claim", { token: token("inv_friend|friend@example.com") }),
    );
    expect(again.claimed).toEqual([]);
    const trips = await json<any[]>(await call("GET", "/v1/trips", { token: token("inv_friend|friend@example.com") }));
    expect(trips.map((t) => t.id)).toContain(trip.id);
  });

  it("does not claim expired invites", async () => {
    const trip = await createTrip("inv_owner2");
    await env.DB.prepare(
      "INSERT INTO trip_invites (id, trip_id, email, role, token, expires_at) VALUES (?, ?, 'late@example.com', 'editor', ?, '2000-01-01T00:00:00Z')",
    ).bind(crypto.randomUUID(), trip.id, crypto.randomUUID()).run();
    const result = await json<{ claimed: string[] }>(
      await call("POST", "/v1/invites/claim", { token: token("inv_late|late@example.com") }),
    );
    expect(result.claimed).toEqual([]);
  });

  it("fills in a missing profile email once the token carries one", async () => {
    await call("GET", "/v1/me", { token: token("inv_noemail") });
    const before = await env.DB.prepare("SELECT email FROM identities WHERE clerk_sub = 'inv_noemail'").first<{ email: string | null }>();
    expect(before?.email).toBeNull();
    await call("GET", "/v1/me", { token: token("inv_noemail|Later@Example.com") });
    const after = await env.DB.prepare("SELECT email FROM identities WHERE clerk_sub = 'inv_noemail'").first<{ email: string | null }>();
    expect(after?.email).toBe("later@example.com");
  });
});

describe("trip attribution", () => {
  it("links a duplicate name to the owner without adding a membership or losing their payment", async () => {
    const trip = await createTrip("duplicate_owner");
    const root = `/v1/trips/${trip.id}`;
    const owner = { token: token("duplicate_owner") };
    await call("PATCH", root, { ...owner, body: { travelers: ["Alex", "Pat"] } });
    await call("POST", root + "/expenses", { ...owner, body: { title: "Ticket", amount: 35, passenger: "Alex", external_payer: "Alex" } });
    const body = { traveler: "Alex", destination: trip.owner_id };
    expect((await call("POST", root + "/attribution", { ...owner, body })).status).toBe(200);
    const bundle = await json(await call("GET", root + "/bundle", owner));
    expect(bundle.trip.travelers).toEqual(["Pat"]);
    expect(bundle.members).toHaveLength(1);
    expect(bundle.expenses[0]).toMatchObject({ passenger_id: trip.owner_id, paid_by: trip.owner_id, external_payer: null, amount: 35 });
  });

  it("links only on verified acceptance, preserving a shared payment's existing debt", async () => {
    const trip = await createTrip("link_owner");
    const root = `/v1/trips/${trip.id}`;
    const owner = { token: token("link_owner") };
    await call("PATCH", root, { ...owner, body: { travelers: ["Jo", "Pat"] } });
    const friend = await seedProfile("link_friend", "jo@example.com");
    await env.DB.prepare(`INSERT INTO expenses (id,trip_id,title,amount,spent_at,passenger,payers,split_with)
      VALUES (?,?, 'Flight', 100,'2026-01-01','Jo',?,?)`).bind(crypto.randomUUID(),trip.id,
      JSON.stringify([{ user_id: trip.owner_id, amount: 60 },{ external_payer: "Jo", payment_method: "Visa", amount: 40 }]),
      JSON.stringify([trip.owner_id])).run();
    await env.DB.prepare(`INSERT INTO expense_splits (id,trip_id,expense_id,user_id,amount)
      SELECT ?,trip_id,id,?,0 FROM expenses WHERE trip_id=?`).bind(crypto.randomUUID(), trip.owner_id, trip.id).run();
    const invite = await call("POST", root + "/invites", { ...owner, body: { email: "jo@example.com", traveler: "Jo" } });
    expect(invite.status).toBe(201);
    expect((await call("POST", root + "/invites", { ...owner, body: { email: "other@example.com", traveler: "Jo" } })).status).toBe(409);
    const result = await call("POST", "/v1/invites/claim", { token: token("link_friend|jo@example.com") });
    expect(await result.json()).toEqual({ claimed: [trip.id] });
    const bundle = await json<any>(await call("GET", root + "/bundle", owner));
    expect(bundle.trip.travelers).toEqual(["Pat"]);
    expect(bundle.expenses[0].passenger).toBe("link_friend");
    expect(bundle.expenses[0].payers[1]).toEqual({ user_id: friend, payment_method: "Visa", amount: 40 });
    expect(bundle.expense_splits.map((s:any) => s.amount).sort()).toEqual([40,60]);
  });

  it("combines overlapping shares only for an owner and orphans named tickets without deleting them", async () => {
    const trip = await createTrip("move_owner");
    const root = `/v1/trips/${trip.id}`;
    const owner = { token: token("move_owner") };
    const member = await seedProfile("move_editor");
    await addMember(trip.id, member);
    await call("PATCH", root, { ...owner, body: { travelers: ["Jo"] } });
    await env.DB.prepare(`INSERT INTO expenses (id,trip_id,title,amount,spent_at,passenger,paid_by,split_with)
      VALUES (?,?, 'Dinner', 99,'2026-01-01','Jo',?,?)`).bind(crypto.randomUUID(),trip.id,member,
      JSON.stringify([trip.owner_id, member])).run();
    const body = { member, destination: trip.owner_id };
    expect((await call("POST", root+"/attribution", { token: token("move_editor"), body })).status).toBe(403);
    expect((await call("POST", root+"/attribution", { ...owner, body })).status).toBe(200);
    expect((await call("POST", root+"/attribution", { ...owner, body: { traveler:"Jo", destination:null } })).status).toBe(200);
    const bundle = await json<any>(await call("GET", root + "/bundle", owner));
    expect(bundle.members).toHaveLength(1);
    expect(bundle.expenses[0]).toMatchObject({ paid_by: trip.owner_id, passenger: null, split_with:[trip.owner_id] });
    expect(bundle.expense_splits[0].amount).toBe(99);
  });

  it("rejects a self-settlement transfer and preserves the amount when unassigned", async () => {
    const trip = await createTrip("settle_owner");
    const member = await seedProfile("settle_member");
    await addMember(trip.id, member);
    const root = `/v1/trips/${trip.id}`;
    const owner = { token: token("settle_owner") };
    await env.DB.prepare(`INSERT INTO settlements (id,trip_id,from_user,to_user,amount,settled_at)
      VALUES (?,?,?,?,15,'2026-01-01')`).bind(crypto.randomUUID(), trip.id, member, trip.owner_id).run();
    const transfer = (destination: string | null) => call("POST", root + "/attribution", { ...owner, body: { member, destination } });
    expect((await transfer(trip.owner_id)).status).toBe(409);
    expect((await transfer(await seedProfile("not_on_trip"))).status).toBe(409);
    expect((await transfer(null)).status).toBe(200);
    const bundle = await json(await call("GET", root + "/bundle", owner));
    expect(bundle.members).toHaveLength(1);
    expect(bundle.settlements[0]).toMatchObject({ amount: 15, to_user: trip.owner_id });
    expect(bundle.settlements[0].from_user).toMatch(/^00000000-....-8/);
  });

  it("does not give either of two case variants the other traveler’s payments", async () => {
    const trip = await createTrip("ambiguous_owner");
    const root = `/v1/trips/${trip.id}`;
    const owner = { token: token("ambiguous_owner") };
    await env.DB.prepare("UPDATE trips SET travelers=? WHERE id=?").bind('["Jo","JO"]', trip.id).run();
    const body = { traveler: "Jo", destination: trip.owner_id };
    expect((await call("POST", root + "/attribution", { ...owner, body })).status).toBe(409);
    expect((await call("POST", root + "/invites", { ...owner, body: { email: "jo@example.org", traveler: "Jo" } })).status).toBe(409);
  });

  it("moves a placeholder to another name without giving either person access", async () => {
    const trip = await createTrip("placeholder_owner");
    const root = `/v1/trips/${trip.id}`;
    const owner = { token: token("placeholder_owner") };
    await call("PATCH", root, { ...owner, body: { travelers: ["Jo", "Pat"] } });
    await call("POST", root + "/expenses", { ...owner, body: { title: "Ticket", amount: 35, passenger: "Jo", external_payer: "Jo" } });
    const body = { traveler: "Jo", destination: null, replacement: "Pat" };
    expect((await call("POST", root + "/attribution", { ...owner, body })).status).toBe(200);
    const bundle = await json(await call("GET", root + "/bundle", owner));
    expect(bundle.members).toHaveLength(1);
    expect(bundle.trip.travelers).toEqual(["Pat"]);
    expect(bundle.expenses[0]).toMatchObject({ passenger: "Pat", external_payer: "Pat", amount: 35 });
  });
});
