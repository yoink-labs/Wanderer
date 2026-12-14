import assert from "node:assert/strict";
import { test } from "node:test";
import { hasCoordinates, mapScope } from "../src/lib/route.ts";

test("only offer a map for a trip with usable coordinates", () => {
  const places = [
    { lat: null, lng: null },
    { lat: 38, lng: null },
    { lat: NaN, lng: 1 },
    { lat: 92, lng: 10 },
    { lat: 30, lng: -190 },
  ];
  assert.equal(places.some(hasCoordinates), false);
  assert.equal(hasCoordinates({ lat: 0, lng: 0 }), true);
});

test("a day without pins falls back to the whole trip, including unscheduled places", () => {
  const stop = { lat: 38, lng: -9, day_id: "day-1" };
  const idea = { lat: 39, lng: -9, day_id: null };
  const places = [stop, { lat: null, lng: null, day_id: "day-2" }, idea];
  const fallback = mapScope(places, "day-2");
  assert.equal(fallback.dayFilter, null);
  assert.deepEqual(fallback.filtered, [stop, idea]);
  assert.deepEqual(mapScope(places, "day-1").filtered, [stop]);
  assert.deepEqual(mapScope(places, "unscheduled").filtered, [idea]);
});
