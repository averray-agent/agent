import test from "node:test";
import assert from "node:assert/strict";
import { toPublicHealthWarnings } from "./public-health-warnings.js";

test("public projection preserves order, scalar counts and nulls without mutating shared warnings", () => {
  const inputs = [
    { code: "github_repo_claim_burst", repos: 2, distinctWallets: 4, windowMinutes: 60, message: "burst" },
    { code: "github_pr_review_read_failures", upstreamUnavailableCount: 3, previewErrorCount: 1, ok: false, last: null }
  ].map(Object.freeze);
  const result = toPublicHealthWarnings(inputs);
  assert.deepEqual(result, inputs);
  inputs.forEach((item, index) => assert.notEqual(result[index], item));
  for (const invalid of [null, undefined, true, "private", 1, []]) {
    assert.deepEqual(toPublicHealthWarnings([invalid]), [{}]);
    assert.deepEqual(toPublicHealthWarnings(invalid), []);
  }
});

test("private scalar names, arbitrary nested data and wallet-bearing strings never pass through", () => {
  const privateFields = Object.fromEntries("sessionId sessionIds wallet wallets jobId jobIds claimant claimants address addresses account ref prUrl".split(" ").map(key => [key, "private"]));
  const item = Object.freeze({ code: "future", ...privateFields, message: "paid 0x" + "Af".repeat(20) + " today",
    nested: { a: 2 }, samples: ["private"] });
  assert.deepEqual(toPublicHealthWarnings([item]), [{ code: "future" }]);
});
