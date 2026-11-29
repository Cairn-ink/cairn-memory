import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { coreDigest, factIncarnationBody } from "@cairn-ink/core";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";

test("the next card in a writable fence sees a forget written after the first card starts", async () => {
  const scope = { owner: "sample-owner", namespace: null };
  const { keys, documentCards, fence, suppressions, uow, harness } = createMemoryAdapter({
    now: () => 1, capabilities: { documentCards: true },
  });
  const cards = ["First inventory note.", "Second inventory note."].map((body, index) => ({
    id: `card-${index}`, scope, origin: "manual", title: null, body, contentHash: `hash-${index}`,
    sourceMessage: null, sourceMemories: [], sentences: [], stale: [], date: 1,
  }));
  const refs = cards.map(({ id }) => ({ id, type: "card", namespace: null }));
  const forget = async (actionId, body) => ({
    ...scope, actionId, kind: "text", origin: "forget", mode: "exact", text: { digests: [await coreDigest(body)] },
  });
  await harness.seedFact(scope.owner, await forget("unrelated", "Separate inventory note."));
  const fact = await forget("forget-second", cards[1].body);
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  await uow.run(scope.owner, { pauseLock: true }, async tx => {
    for (const card of cards) assert.deepEqual(await documentCards.put(tx, scope, card), { status: "inserted" });
  });

  const firstRead = Promise.withResolvers();
  const resume = Promise.withResolvers();
  keys.userKey = async () => {
    firstRead.resolve();
    await resume.promise;
    return null;
  };
  await uow.run(scope.owner, {}, async tx => {
    const visible = fence.assertVisible(tx, { owner: scope.owner, namespaces: [null] }, refs, "read");
    await Promise.race([firstRead.promise, visible.then(() => assert.fail("First card did not reach the fact check"))]);
    try {
      const written = await suppressions.writeFact(tx, fact, incarnation);
      assert.equal(written.created, true);
    } finally {
      resume.resolve();
    }
    assert.deepEqual(await visible, refs.slice(0, 1));
  });
});
