import assert from "node:assert/strict";
import { test } from "node:test";
import { newSuggestions, normalizeTags, suggestionFilters, suggestionPhoto, topVoted } from "../src/lib/suggestions.ts";

test("category and tag filters stay within the selected status", () => {
  const cafe = { status: "suggested", category: "food", tags: normalizeTags([" Chess ", "Coffee", "COFFEE"]) };
  const park = { status: "suggested", category: "activity", tags: ["chess"] };
  const dismissed = { ...cafe, status: "dismissed" };
  const places = [cafe, park, dismissed];
  const any = suggestionFilters(places, "suggested", null, ["chess", "coffee"], false);
  assert.deepEqual(any.matches, [cafe, park]);
  const low = { ...park, score: -1, upvotes: 5, position: 0 };
  const early = { ...cafe, score: 0, upvotes: 2, position: 1 };
  const late = { ...early, position: 2 };
  assert.deepEqual([low, cafe, late, early].sort(topVoted), [early, late, cafe, low]);
  assert.equal(any.counts.get("coffee"), 1);
  assert.equal(any.counts.get("chess"), 2);
  assert.deepEqual(suggestionFilters(places, "suggested", "activity", ["chess"], false).matches, [park]);
  assert.deepEqual(suggestionFilters(places, "suggested", null, ["chess", "coffee"], true).matches, [cafe]);
  assert.deepEqual(suggestionFilters(places, "dismissed", null, [], true).matches, [dismissed]);
});

test("imports only new shared names and appends after sparse suggestion positions", () => {
  const bundle = {
    places: [{ name: "Hotel" }],
    suggestions: [{ name: "Diner", status: "dismissed", position: 8 }],
    personal: { private_places: [{ name: "Park" }] },
  };
  const rows = newSuggestions(bundle, ["hotel", " DINER ", "Park", "park", "Cafe"].map(name => ({ name })));
  assert.deepEqual(rows.map(p => [p.name, p.position, p.status, p.day_id]), [
    ["Park", 9, "suggested", null], ["Cafe", 10, "suggested", null],
  ]);
});

test("suggestion search narrows the same places as category and tag filters", () => {
  const cafe = { status: "suggested", name: "Garden Café", address: "Temple Road", category: "food", tags: ["brunch"] };
  const garden = { ...cafe, name: "Temple Garden", category: "sight" };
  const places = [cafe, garden, { ...cafe, status: "dismissed" }];
  for (const query of [" garden ", "TEMPLE", "brunch"]) {
    assert.deepEqual(suggestionFilters(places, "suggested", "food", ["brunch"], true, query).matches, [cafe]);
  }
  assert.deepEqual(suggestionFilters(places, "suggested", null, [], false, "museum").matches, []);
});

test("only explicit Commons image files supply suggestion photos", () => {
  assert.deepEqual(suggestionPhoto({ wikimedia_commons: "Category:Kyoto" }), {});
  const photo = suggestionPhoto({ wikimedia_commons: "File:Kyoto #1.jpg" });
  assert.equal(photo.photo_source_url, "https://commons.wikimedia.org/wiki/File:Kyoto%20%231.jpg");
  assert.match(photo.photo_url, /Special:FilePath\/Kyoto%20%231.jpg/);
});
