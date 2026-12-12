import assert from "node:assert/strict";
import test from "node:test";
import { MAX_ISLANDS as coreIslandCap } from "../../core/src/topics/regroup-plan.mjs";
import "../src/adapter.mjs";

test("SQLite regroup uses the core island cap", async () => {
  const { MAX_ISLANDS } = await import("../src/topics.mjs");
  assert.equal(MAX_ISLANDS, coreIslandCap);
});
