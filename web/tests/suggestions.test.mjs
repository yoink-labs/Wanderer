import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeTags, suggestionFilters } from "../src/lib/suggestions.ts";

test("category and tag filters stay within the selected status", () => {
  const cafe = { status: "suggested", category: "food", tags: normalizeTags([" Chess ", "Coffee", "COFFEE"]) };
  const park = { status: "suggested", category: "activity", tags: ["chess"] };
  const dismissed = { ...cafe, status: "dismissed" };
  const places = [cafe, park, dismissed];
  const any = suggestionFilters(places, "suggested", null, ["chess", "coffee"], false);
  assert.deepEqual(any.matches, [cafe, park]);
  assert.equal(any.counts.get("coffee"), 1);
  assert.equal(any.counts.get("chess"), 2);
  assert.deepEqual(suggestionFilters(places, "suggested", "activity", ["chess"], false).matches, [park]);
  assert.deepEqual(suggestionFilters(places, "suggested", null, ["chess", "coffee"], true).matches, [cafe]);
  assert.deepEqual(suggestionFilters(places, "dismissed", null, [], true).matches, [dismissed]);
});
