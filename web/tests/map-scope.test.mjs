import assert from "node:assert/strict";
import { test } from "node:test";
import { hasCoordinates, mapScope, locationPoint } from "../src/lib/route.ts";

test("only pin stops with usable coordinates", () => {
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

test("a flight-only day stays selected instead of showing unrelated stops", () => {
  const scope = mapScope([{ lat: 38, lng: -9, day_id: "other" }], "departure", ["departure"]);
  assert.equal(scope.dayFilter, "departure");
  assert.deepEqual(scope.filtered, []);
});

test("booking locations match saved pins without guessing between two places", () => {
  const first = { name: "Union Station", address: "800 Alameda", lat: 34.056, lng: -118.236 };
  const second = { ...first, address: "Other address", lat: 35 };
  const places = [first, second];
  assert.equal(locationPoint("Union Station", places), undefined);
  assert.deepEqual(locationPoint(" 800 alameda ", places), { lat: first.lat, lng: first.lng });
  assert.deepEqual(locationPoint("34.056, -118.236", []), { lat: 34.056, lng: -118.236 });
  assert.equal(locationPoint("92, 200", []), undefined);
});
