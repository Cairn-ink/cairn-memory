import assert from "node:assert/strict";
import { test } from "node:test";
import { createRegroupMaskReads, regroupMaskKeys } from "../src/regroup-mask-cache.mjs";

test("a preparation requires the current refresh's full facts and ring", async () => {
  const owner = "studio";
  const reads = createRegroupMaskReads();
  const preparation = reads.prepare(owner);
  const facts = [{ factId: "closed", epoch: 1n, createdAtMs: 1, incarnation: "a".repeat(64),
    fact: { owner, namespace: null, origin: "forget", actionId: "forget", kind: "session",
      session: { client: "fixture", sessionId: "closed" } } }];
  const ring = await regroupMaskKeys(() => []).digest();
  const check = (readOnly, selected, digest) => {
    const tx = { owner, readOnly };
    return preparation.run(tx, async () => reads.forTransaction(tx).context(selected, digest));
  };
  try {
    await assert.rejects(check(false, facts, ring), preparation.isMiss);
    await check(true, facts, ring);
    await check(false, facts, ring);
    await assert.rejects(check(false, [], ring), preparation.isMiss);
    await assert.rejects(check(false, facts, "different ring"), preparation.isMiss);
    await check(false, facts, ring);
    preparation.clear();
    await assert.rejects(check(false, facts, ring), preparation.isMiss);
    const unavailable = await regroupMaskKeys(() => { throw new Error("unavailable"); }).digest();
    assert.equal(unavailable, undefined);
    await check(true, facts, unavailable);
    await assert.rejects(check(false, facts, unavailable), preparation.isMiss);
    await assert.rejects(check(false, facts, ring), preparation.isMiss);
    // Without masked text the writer passes no ring (null); a refresh with the same facts still matches.
    await check(true, facts, null);
    await check(false, facts, null);
    await assert.rejects(check(false, facts, ring), preparation.isMiss);
    await assert.rejects(check(false, [], null), preparation.isMiss);
  } finally {
    preparation.close();
  }
});
