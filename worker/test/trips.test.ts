import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { addMember, call, createTrip, json, seedProfile, token } from "./helpers";

describe("health", () => {
  it("reports ready", async () => {
    const response = await call("GET", "/health", { token: null });
    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({ ok: true });
  });
});

describe("authentication boundary", () => {
  it("rejects unauthenticated reads", async () => {
    const response = await call("GET", "/v1/trips", { token: null });
    expect(response.status).toBe(401);
  });

  it("rejects a malformed bearer token", async () => {
    const response = await call("GET", "/v1/trips", { token: "not-a-jwt" });
    expect(response.status).toBe(401);
  });

  it("creates a profile on first sign-in and returns it", async () => {
    const response = await call("GET", "/v1/me", { token: token("fresh_user") });
    expect(response.status).toBe(200);
    const profile = await json(response);
    expect(profile.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(profile.currency).toBe("USD");
    // Same Clerk subject resolves to the same internal id.
    const again = await json(await call("GET", "/v1/me", { token: token("fresh_user") }));
    expect(again.id).toBe(profile.id);
  });
});

describe("trips", () => {
  it("creates a trip with owner membership and days", async () => {
    const trip = await createTrip("owner_days");
    expect(trip.title).toBe("Lisbon in November");
    expect(trip.timezone).toBe("Europe/Lisbon");

    const days = await json(await call("GET", `/v1/trips/${trip.id}/days`, { token: token("owner_days") }));
    expect(days).toHaveLength(5);
    expect(days[0].date).toBe("2026-11-12");
    expect(days[4].date).toBe("2026-11-16");

    const members = await json(
      await call("GET", `/v1/trips/${trip.id}/members`, { token: token("owner_days") }),
    );
    expect(members[0].role).toBe("owner");
  });

  it("keeps trips private to owners and members", async () => {
    const trip = await createTrip("owner_private");
    const outsider = await call("GET", `/v1/trips/${trip.id}`, { token: token("outsider") });
    expect(outsider.status).toBe(404);

    const patch = await call("PATCH", `/v1/trips/${trip.id}`, {
      token: token("outsider"),
      body: { title: "Hijacked" },
    });
    expect(patch.status).toBe(404);

    const remove = await call("DELETE", `/v1/trips/${trip.id}`, { token: token("outsider") });
    expect(remove.status).toBe(404);
  });

  it("scopes child records to their trip", async () => {
    const a = await createTrip("owner_scope_a");
    const b = await createTrip("owner_scope_b");

    const place = await json(
      await call("POST", `/v1/trips/${a.id}/places`, {
        token: token("owner_scope_a"),
        body: { name: "Time Out Market", position: 0 },
      }),
    );

    // Same user, wrong trip id: must not leak or mutate.
    const patched = await call("PATCH", `/v1/trips/${b.id}/places/${place.id}`, {
      token: token("owner_scope_a"),
      body: { name: "Moved" },
    });
    expect(patched.status).toBe(404);

    const otherTripRead = await call("GET", `/v1/trips/${b.id}/places`, {
      token: token("owner_scope_a"),
    });
    expect(otherTripRead.status).toBe(404);
  });

  it("lets viewers read but not write", async () => {
    const trip = await createTrip("owner_viewer");
    const viewerId = await seedProfile("viewer_sub");
    await addMember(trip.id, viewerId, "viewer");

    const read = await call("GET", `/v1/trips/${trip.id}`, { token: token("viewer_sub") });
    expect(read.status).toBe(200);

    const write = await call("PATCH", `/v1/trips/${trip.id}`, {
      token: token("viewer_sub"),
      body: { title: "Viewer edit" },
    });
    expect(write.status).toBe(403);
    expect((await json(write)).error.code).toBe("read_only");
  });

  it("only lets the owner delete a trip", async () => {
    const trip = await createTrip("owner_delete");
    const editorId = await seedProfile("editor_sub");
    await addMember(trip.id, editorId, "editor");

    const editorDelete = await call("DELETE", `/v1/trips/${trip.id}`, { token: token("editor_sub") });
    expect(editorDelete.status).toBe(403);

    const ownerDelete = await call("DELETE", `/v1/trips/${trip.id}`, { token: token("owner_delete") });
    expect(ownerDelete.status).toBe(200);
    expect((await call("GET", `/v1/trips/${trip.id}`, { token: token("owner_delete") })).status).toBe(404);
  });

  it("resyncs days when the date range changes", async () => {
    const trip = await createTrip("owner_dates");
    const updated = await call("PATCH", `/v1/trips/${trip.id}`, {
      token: token("owner_dates"),
      body: { start_date: "2026-12-01", end_date: "2026-12-03" },
    });
    expect(updated.status).toBe(200);
    const days = await json(
      await call("GET", `/v1/trips/${trip.id}/days`, { token: token("owner_dates") }),
    );
    expect(days).toHaveLength(3);
    expect(days[2].date).toBe("2026-12-03");
  });

  it("preserves rows across an equivalent date update (no duplicate days)", async () => {
    const trip = await createTrip("owner_idempotent_days");
    for (let index = 0; index < 3; index += 1) {
      await call("PATCH", `/v1/trips/${trip.id}`, {
        token: token("owner_idempotent_days"),
        body: { start_date: "2026-11-12", end_date: "2026-11-16" },
      });
    }
    const days = await json(
      await call("GET", `/v1/trips/${trip.id}/days`, { token: token("owner_idempotent_days") }),
    );
    expect(days).toHaveLength(5);
  });

  it("accepts uppercase UUID path segments from Swift", async () => {
    const trip = await createTrip("owner_case");
    const upper = trip.id.toUpperCase();
    const response = await call("GET", `/v1/trips/${upper}`, { token: token("owner_case") });
    expect(response.status).toBe(200);
    expect((await json(response)).id).toBe(trip.id);

    const places = await call("GET", `/v1/trips/${upper}/places`, { token: token("owner_case") });
    expect(places.status).toBe(200);
  });

  it("supports inserting and deleting a day with reindexing", async () => {
    const trip = await createTrip("owner_day_edit");
    const days = await json(await call("GET", `/v1/trips/${trip.id}/days`, { token: token("owner_day_edit") }));
    expect(days).toHaveLength(5);

    // Insert after index 1: shift the tail up in descending order, then insert.
    for (const day of [...days].filter((row: any) => row.day_index > 1).sort((a: any, b: any) => b.day_index - a.day_index)) {
      const response = await call("PATCH", `/v1/trips/${trip.id}/days/${day.id}`, {
        token: token("owner_day_edit"),
        body: { day_index: day.day_index + 1, date: "2026-11-18" },
      });
      expect(response.status).toBe(200);
    }
    const inserted = await call("POST", `/v1/trips/${trip.id}/days`, {
      token: token("owner_day_edit"),
      body: { day_index: 2, date: "2026-11-14" },
    });
    expect(inserted.status).toBe(201);

    const afterInsert = await json(
      await call("GET", `/v1/trips/${trip.id}/days`, { token: token("owner_day_edit") }),
    );
    expect(afterInsert.map((day: any) => day.day_index)).toEqual([0, 1, 2, 3, 4, 5]);

    // Delete the inserted day and pull the tail back down.
    const insertedID = (await json(inserted)).id;
    expect((await call("DELETE", `/v1/trips/${trip.id}/days/${insertedID}`, { token: token("owner_day_edit") })).status).toBe(200);
    for (const day of [...afterInsert].filter((row: any) => row.day_index > 2).sort((a: any, b: any) => a.day_index - b.day_index)) {
      await call("PATCH", `/v1/trips/${trip.id}/days/${day.id}`, {
        token: token("owner_day_edit"),
        body: { day_index: day.day_index - 1, date: "2026-11-16" },
      });
    }
    const afterDelete = await json(
      await call("GET", `/v1/trips/${trip.id}/days`, { token: token("owner_day_edit") }),
    );
    expect(afterDelete.map((day: any) => day.day_index)).toEqual([0, 1, 2, 3, 4]);
  });

  it("groups places in named lists and unassigns them when a list is deleted", async () => {
    const trip = await createTrip("owner_lists");
    const listResponse = await call("POST", `/v1/trips/${trip.id}/lists`, {
      token: token("owner_lists"),
      body: { title: "Restaurants", position: 0 },
    });
    expect(listResponse.status).toBe(201);
    const list = await json(listResponse);

    const place = await json(
      await call("POST", `/v1/trips/${trip.id}/places`, {
        token: token("owner_lists"),
        body: { name: "Cervejaria Ramiro", position: 0, list_id: list.id },
      }),
    );
    expect(place.list_id).toBe(list.id);

    const lists = await json(
      await call("GET", `/v1/trips/${trip.id}/lists`, { token: token("owner_lists") }),
    );
    expect(lists.map((row: any) => row.title)).toEqual(["Restaurants"]);

    expect((await call("DELETE", `/v1/trips/${trip.id}/lists/${list.id}`, { token: token("owner_lists") })).status).toBe(200);
    const after = await json(
      await call("GET", `/v1/trips/${trip.id}/places`, { token: token("owner_lists") }),
    );
    expect(after[0].list_id).toBeNull();
  });

  it("marks a place visited and clears it again", async () => {
    const trip = await createTrip("owner_visited");
    const place = await json(
      await call("POST", `/v1/trips/${trip.id}/places`, {
        token: token("owner_visited"),
        body: { name: "Time Out Market", position: 0 },
      }),
    );
    expect(place.visited_at).toBeNull();

    const visited = await call("PATCH", `/v1/trips/${trip.id}/places/${place.id}`, {
      token: token("owner_visited"),
      body: { visited_at: "2026-11-12T18:30:00.000Z" },
    });
    expect(visited.status).toBe(200);
    expect((await json(visited)).visited_at).toBe("2026-11-12T18:30:00.000Z");

    const cleared = await call("PATCH", `/v1/trips/${trip.id}/places/${place.id}`, {
      token: token("owner_visited"),
      body: { visited_at: null },
    });
    expect((await json(cleared)).visited_at).toBeNull();
  });

  it("accepts uppercase UUIDs in bodies, not just paths", async () => {
    const trip = await createTrip("owner_case_body");
    const days = await json(
      await call("GET", `/v1/trips/${trip.id}/days`, { token: token("owner_case_body") }),
    );
    const response = await call("POST", `/v1/trips/${trip.id}/places`, {
      token: token("owner_case_body"),
      body: {
        name: "Uppercase day",
        day_id: days[0].id.toUpperCase(),
        position: 0,
      },
    });
    expect(response.status).toBe(201);
    expect((await json(response)).day_id).toBe(days[0].id);
  });

  it("rejects unknown fields instead of guessing", async () => {
    const response = await call("POST", "/v1/trips", {
      token: token("owner_unknown"),
      body: { title: "Trip", owner_id: "someone-else" },
    });
    expect(response.status).toBe(400);
    expect((await json(response)).error.code).toBe("unknown_fields");
  });
});

describe("account deletion", () => {
  it("requires explicit confirmation", async () => {
    const mine = await json(await call("GET", "/v1/me", { token: token("owner_delete_me") }));
    const response = await call("DELETE", "/v1/me", { token: token("owner_delete_me"), body: {} });
    expect(response.status).toBe(400);
    expect((await call("GET", "/v1/me", { token: token("owner_delete_me") })).status).toBe(200);
    expect(mine.id).toBeTruthy();
  });

  it("deletes owned trips and memberships but leaves other people's data", async () => {
    const trip = await createTrip("owner_delete_me_b");
    const mateId = await seedProfile("delete_mate", "mate@example.com");
    await addMember(trip.id, mateId);

    const other = await createTrip("owner_survives");

    const response = await call("DELETE", "/v1/me", {
      token: token("owner_delete_me_b"),
      body: { confirm: "delete" },
    });
    expect(response.status).toBe(200);

    // Signing in again provisions a fresh, empty account (Clerk owns identity).
    const revived = await call("GET", "/v1/trips", { token: token("owner_delete_me_b") });
    expect(revived.status).toBe(200);
    expect(await json(revived)).toHaveLength(0);

    // The trip is gone for the co-member too.
    const mateView = await call("GET", `/v1/trips/${trip.id}`, { token: token("delete_mate") });
    expect(mateView.status).toBe(404);

    // Another account is untouched.
    const survivor = await call("GET", `/v1/trips/${other.id}`, { token: token("owner_survives") });
    expect(survivor.status).toBe(200);

    const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM trip_members WHERE user_id = ?")
      .bind(mateId)
      .first<{ count: number }>();
    expect(rows?.count).toBe(0);
  });
});

describe("idempotency", () => {
  it("replays a POST with the same key", async () => {
    const key = "idem-1";
    const body = { title: "Replay trip", start_date: "2026-11-12", end_date: "2026-11-13" };
    const first = await call("POST", "/v1/trips", {
      token: token("owner_idem"),
      body,
      headers: { "idempotency-key": key },
    });
    const second = await call("POST", "/v1/trips", {
      token: token("owner_idem"),
      body,
      headers: { "idempotency-key": key },
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replay")).toBe("true");
    expect((await json(second)).id).toBe((await json(first)).id);

    const trips = await json(await call("GET", "/v1/trips", { token: token("owner_idem") }));
    expect(trips).toHaveLength(1);
  });

  it("scopes idempotency keys per user", async () => {
    const key = "shared-key";
    const body = { title: "Mine" };
    const mine = await call("POST", "/v1/trips", {
      token: token("owner_idem_a"),
      body,
      headers: { "idempotency-key": key },
    });
    const theirs = await call("POST", "/v1/trips", {
      token: token("owner_idem_b"),
      body,
      headers: { "idempotency-key": key },
    });
    expect((await json(mine)).id).not.toBe((await json(theirs)).id);
  });
});

describe("trip suggestions", () => {
  it("scopes discussion to suggestions and lets every member participate", async () => {
    const { id } = await createTrip("voter_owner");
    const other = await createTrip("voter_owner");
    const base = `/v1/trips/${id}`;
    const owner = token("voter_owner");
    const editor = token("voter_editor");
    const viewer = token("voter_viewer");
    await addMember(id, await seedProfile("voter_editor"));
    await addMember(id, await seedProfile("voter_viewer"), "viewer");
    const [place, planned] = await json(await call("POST", base + "/places", {
      token: owner, body: [{ name: "Garden", status: "suggested" }, { name: "Hotel" }],
    }));
    const path = base + "/places/" + place.id;
    const vote = (token: string, value: unknown) => call("PUT", path + "/vote", { token, body: { value } });
    const post = (token: string, body: unknown) => call("POST", path + "/comments", { token, body: { body } });
    const get = async (url: string, token = viewer) => json(await call("GET", url, { token }));
    const comments: { id: string }[] = [];
    for (const member of [owner, editor, viewer]) {
      for (const value of [1, 1, -1, 0]) {
        expect(await json(await vote(member, value))).toMatchObject({
          place_id: place.id, score: value, my_vote: value, upvotes: Number(value === 1), downvotes: Number(value === -1),
        });
      }
      const res = await post(member, "  Morning  ");
      expect(res.status).toBe(201);
      const comment = await json(res);
      expect(comment).toMatchObject({ trip_id: id, place_id: place.id, body: "Morning", author_email: null, author_avatar_url: null });
      comments.push(comment);
    }
    expect(await get(path + "/comments")).toEqual(comments);
    expect((await vote(viewer, "1")).status).toBe(400);
    for (const body of [" ", "x".repeat(2001), 12]) expect((await post(viewer, body)).status).toBe(400);
    await vote(owner, 1);
    await vote(editor, 1);
    await vote(viewer, -1);
    const summary = { upvotes: 2, downvotes: 1, score: 1, comment_count: 3 };
    const bundle = await get(base + "/bundle");
    expect(bundle.suggestions).toMatchObject([{ ...summary, my_vote: -1 }]);
    expect(bundle.places).toMatchObject([{ id: planned.id }]);
    expect(bundle.trip.place_count).toBe(1);
    expect(await get(base + "/places")).toMatchObject([{ id: planned.id }]);
    expect(await get(base + "/places?status=suggested", owner)).toMatchObject([{ ...summary, my_vote: 1 }]);
    for (const wrong of [path.replace(id, other.id), base + "/places/" + planned.id]) {
      expect((await call("PUT", wrong + "/vote", { token: owner, body: { value: 1 } })).status).toBe(404);
      expect((await call("GET", wrong + "/comments", { token: owner })).status).toBe(404);
      expect((await call("POST", wrong + "/comments", { token: owner, body: { body: "No" } })).status).toBe(404);
      expect((await call("DELETE", wrong + "/comments/" + comments[0].id, { token: owner })).status).toBe(404);
    }
    for (const status of ["planned", "dismissed"]) {
      expect((await call("PATCH", path, { token: owner, body: { status } })).ok).toBe(true);
    }
    expect((await get(base + "/bundle")).suggestions).toMatchObject([summary]);
    const remove = (token: string, index: number) => call("DELETE", path + "/comments/" + comments[index].id, { token });
    expect((await remove(editor, 2)).status).toBe(403);
    expect(await json(await remove(viewer, 2))).toEqual({ deleted: true });
    expect(await json(await remove(owner, 1))).toEqual({ deleted: true });
    expect((await remove(owner, 1)).status).toBe(404);
    expect(await get(path + "/comments")).toEqual([comments[0]]);
  });

  it("removes votes on revocation, retains comments until place deletion and starts fresh on recreation", async () => {
    const { id } = await createTrip("discussion_owner");
    const owner = token("discussion_owner");
    const viewer = token("discussion_viewer");
    const userId = await seedProfile("discussion_viewer");
    await addMember(id, userId, "viewer");
    const base = `/v1/trips/${id}`;
    const create = async () => json(await call("POST", base + "/places", {
      token: owner, body: { name: "Garden", status: "suggested" },
    }));
    const place = await create();
    const path = base + "/places/" + place.id;
    const vote = (token: string) => call("PUT", path + "/vote", { token, body: { value: 1 } });
    const post = (body: string) => call("POST", path + "/comments", { token: viewer, body: { body } });
    expect((await vote(owner)).status).toBe(200);
    expect(await json(await vote(viewer))).toMatchObject({ score: 2 });
    const text = "🌿".repeat(2000);
    expect((await post(text + "x")).status).toBe(400);
    expect((await post(" " + text + " ")).status).toBe(201);
    expect((await call("DELETE", base + "/members/" + userId, { token: owner })).status).toBe(200);
    expect((await vote(viewer)).status).toBe(404);
    expect((await post("Again")).status).toBe(404);
    const bundle = await json(await call("GET", base + "/bundle", { token: owner }));
    expect(bundle.suggestions).toMatchObject([{ upvotes: 1, score: 1, my_vote: 1, comment_count: 1 }]);
    expect(await json(await call("GET", path + "/comments", { token: owner })))
      .toMatchObject([{ user_id: userId, body: text }]);

    expect((await call("DELETE", path, { token: owner })).status).toBe(200);
    for (const table of ["place_votes", "place_comments"]) {
      expect(await env.DB.prepare(`SELECT 1 FROM ${table} WHERE trip_id = ? AND place_id = ?`)
        .bind(id, place.id).first()).toBeNull();
    }
    expect(await create()).toMatchObject({ score: 0, my_vote: 0, upvotes: 0, downvotes: 0, comment_count: 0 });
  });

  it("keeps recommendations separate through filtering, dismissal, restoration and promotion", async () => {
    const owner = token("suggestion_owner");
    const { id } = await createTrip("suggestion_owner");
    const base = `/v1/trips/${id}`;
    const get = async (path: string) => json(await call("GET", base + path, { token: owner }));
    const post = (body: unknown) => call("POST", base + "/places", { token: owner, body });
    const [day] = await get("/days");
    const response = await post([
      { name: "Idea" },
      { name: "Cafe", category: "food", status: "suggested", tags: [" Coffee ", "COFFEE", "chess"], source: "Guide", recommended_by: "Alex" },
      { name: "Park", category: "activity", status: "maybe", tags: ["chess"] },
    ]);
    expect(response.status).toBe(201);
    const [idea, cafe] = await json(response);
    expect(idea).toMatchObject({ status: "planned", tags: [] });
    expect(cafe.tags).toEqual(["chess", "coffee"]);
    expect(await get("/places")).toEqual([idea]);
    await addMember(id, await seedProfile("suggestion_viewer"), "viewer");
    const viewer = token("suggestion_viewer");
    expect((await call("GET", base + "/tags", { token: viewer })).status).toBe(200);
    expect((await call("PATCH", base + "/places/" + cafe.id, { token: viewer, body: { tags: [] } })).status).toBe(403);
    expect((await call("PUT", base + "/personal/overrides/place/" + cafe.id, { token: viewer, body: { hidden: true } })).status).toBe(404);
    expect(await json(await call("POST", base + "/places/reorder", {
      token: owner, body: { day_id: day.id, ids: [cafe.id] },
    }))).toMatchObject({ moved: 0 });
    const bundle = await get("/bundle");
    expect(bundle.places).toEqual([idea]);
    expect(bundle.suggestions).toHaveLength(2);
    expect(bundle.trip.place_count).toBe(1);
    expect(await json(await call("GET", "/v1/trips", { token: owner }))).toContainEqual(expect.objectContaining({ id, place_count: 1 }));
    expect(await get("/places?tags=")).toEqual([idea]);
    expect(await get("/places?status=all&tags=coffee,")).toEqual([cafe]);
    expect(await get("/places?status=all&tags=coffee,CHESS")).toHaveLength(2);
    expect(await get("/places?status=all&tags=coffee,chess&tags_mode=all")).toEqual([cafe]);
    expect(await get("/places?status=all&category=food&tags=chess")).toEqual([cafe]);
    expect(await get("/tags")).toContainEqual({ tag: "chess", total: 2, planned: 0, suggested: 1, maybe: 1, dismissed: 0 });
    const patch = (body: unknown) => call("PATCH", base + "/places/" + cafe.id, { token: owner, body });
    expect((await patch({ day_id: day.id })).status).toBe(409);
    for (const fields of [{ status: "new" }, { status: "maybe", day_id: day.id }, { tags: [1] }, { tags: ["  "] },
      { source: "s".repeat(2001) }, { recommended_by: "x".repeat(201) }, { tags: Array(21).fill("x") }, { tags: ["x".repeat(65)] }, { unknown: true }]) {
      expect((await post([{ name: "Rollback" }, { name: "Invalid", ...fields }])).status).toBe(400);
    }
    expect(await get("/places")).toEqual([idea]);
    expect(await json(await patch({ status: "dismissed" }))).toMatchObject({ status: "dismissed" });
    expect((await patch({ day_id: day.id, tags: ["stale"] })).status).toBe(409);
    expect((await patch({ start_time: "2026-11-12T12:00:00Z" })).status).toBe(409);
    expect(await get("/places?status=dismissed")).toMatchObject([{ id: cafe.id, tags: cafe.tags }]);
    expect(await json(await patch({ status: "suggested", tags: ["Tea"] }))).toMatchObject({ tags: ["tea"] });
    expect(await json(await patch({ status: "planned", day_id: day.id }))).toMatchObject({ day_id: day.id, tags: ["tea"] });
    expect((await get("/bundle")).trip.place_count).toBe(2);
    expect((await patch({ start_time: "2026-11-12T12:00:00Z", end_time: "2026-11-12T13:00:00Z" })).status).toBe(200);
    expect(await json(await patch({ status: "maybe" }))).toMatchObject({
      status: "maybe", day_id: null, start_time: null, end_time: null,
    });
    expect(await json(await patch({ tags: [] }))).toMatchObject({ tags: [] });
    expect((await call("DELETE", base + "/places/" + cafe.id, { token: owner })).status).toBe(200);
    expect(await get("/places?status=maybe")).toMatchObject([{ name: "Park" }]);
    const tea = await json(await post({ name: "Tea", status: "suggested", start_time: "12:00", end_time: "13:00" }));
    expect(tea).toMatchObject({ start_time: null, end_time: null });
    const saved = await call("PATCH", base + "/places/" + tea.id, {
      token: owner, body: { status: "planned", day_id: null, start_time: "12:00", end_time: "13:00" },
    });
    expect(await json(saved)).toMatchObject({ status: "planned", day_id: null, start_time: null, end_time: null });
  });

  it("rejects another trip's days and lists on both create and update", async () => {
    const owner = token("links_owner");
    const trip = await createTrip("links_owner");
    const other = await createTrip("links_owner");
    const base = `/v1/trips/${trip.id}/places`;
    const [day] = await json(await call("GET", `/v1/trips/${other.id}/days`, { token: owner }));
    const list = await json(await call("POST", `/v1/trips/${other.id}/lists`, { token: owner, body: { title: "Other" } }));
    const place = await json(await call("POST", base, { token: owner, body: { name: "Cafe" } }));
    for (const fields of [{ day_id: day.id }, { list_id: list.id }]) {
      for (const method of ["POST", "PATCH"]) {
        const path = method === "POST" ? base : base + "/" + place.id;
        const res = await call(method, path, { token: owner, body: { name: "Invalid", ...fields } });
        expect(res.status).toBe(400);
        expect(await json(res)).toMatchObject({ error: { code: "invalid_link" } });
      }
    }
    expect(await json(await call("GET", base, { token: owner }))).toEqual([place]);
  });
});
