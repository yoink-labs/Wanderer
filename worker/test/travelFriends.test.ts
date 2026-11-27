import { describe, expect, it } from "vitest";
import { call, json, seedProfile, token } from "./helpers";

const route = "/v1/travel-friends";

describe("travel friends", () => {
  it("keeps publication private until a one-use invite connects both accounts", async () => {
    const aliceID = await seedProfile("travel_alice", "private@example.test");
    const bettyID = await seedProfile("travel_betty");
    const alice = token("travel_alice");
    const betty = token("travel_betty");
    const stranger = token("travel_stranger");
    const body = {
      history: [{ country: "JP", days: 5, city: "private city" }],
      current: { country: "JP", start: "2000-01-01", end: "2000-01-02" },
      upcoming: [{ country: "PT", start: "2095-01-01", end: "2095-01-05" }],
    };
    expect((await call("PUT", route + "/sharing", { token: alice, body })).status).toBe(200);
    expect(await json(await call("GET", route, { token: betty }))).toEqual([]);
    expect((await call("GET", route, { token: null })).status).toBe(401);

    const { code } = await json(await call("PUT", route + "/invite", { token: alice }));
    expect((await call("POST", route + "/accept", { token: alice, body: { code } })).status).toBe(404);
    expect((await call("POST", route + "/accept", { token: betty, body: { code } })).status).toBe(200);
    expect((await call("POST", route + "/accept", { token: stranger, body: { code } })).status).toBe(404);
    expect(await json(await call("GET", route, { token: betty }))).toEqual([{
      id: aliceID,
      display_name: "travel_alice",
      shared: {
        history: [{ country: "JP", days: 5 }],
        current: null,
        upcoming: body.upcoming,
      },
    }]);
    expect(await json(await call("GET", route, { token: alice }))).toEqual([{
      id: bettyID, display_name: "travel_betty", shared: null,
    }]);
    expect(await json(await call("GET", route, { token: stranger }))).toEqual([]);

    await call("DELETE", route + "/sharing", { token: alice });
    expect((await json(await call("GET", route, { token: betty })))[0].shared).toBeNull();
    await call("DELETE", route + "/connections/" + bettyID, { token: alice });
    expect(await json(await call("GET", route, { token: betty }))).toEqual([]);
  });

  it("rejects invalid travel dates and revokes pending codes", async () => {
    const owner = token("travel_owner");
    const member = token("travel_member");
    const response = await call("PUT", route + "/sharing", {
      token: owner,
      body: { history: null, current: { country: "JP", start: "2026-02-30", end: "2026-04-01" }, upcoming: null },
    });
    expect(response.status).toBe(400);
    const { code } = await json(await call("PUT", route + "/invite", { token: owner }));
    await call("DELETE", route + "/invite", { token: owner });
    expect((await call("POST", route + "/accept", { token: member, body: { code } })).status).toBe(404);
  });

  it("allows only one concurrent acceptance and removes sharing on account deletion", async () => {
    const owner = token("travel_single_use");
    const contenders = [token("travel_racer_a"), token("travel_racer_b")];
    const today = new Date().toISOString().slice(0, 10);
    const current = { country: "JP", start: today, end: today };
    expect((await call("PUT", route + "/sharing", {
      token: owner, body: { history: null, current, upcoming: null },
    })).status).toBe(200);
    const { code } = await json(await call("PUT", route + "/invite", { token: owner }));
    const responses = await Promise.all(contenders.map((token) =>
      call("POST", route + "/accept", { token, body: { code } }),
    ));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
    const friend = contenders[responses.findIndex((response) => response.status === 200)];
    expect((await json(await call("GET", route, { token: friend })))[0].shared.current).toEqual(current);
    expect((await call("DELETE", "/v1/me", { token: owner, body: { confirm: "delete" } })).status).toBe(200);
    expect(await json(await call("GET", route, { token: friend }))).toEqual([]);
  });
});
