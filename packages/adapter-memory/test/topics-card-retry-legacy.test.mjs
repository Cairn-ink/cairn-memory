import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilities } from "@cairn-ink/core";
import { createFactMatcher } from "../src/fact-match.mjs";
import { createMemoryAdapter } from "../src/index.mjs";
import { createTopicStore } from "../src/topics.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

test("a legacy in-memory unfiled outcome gets three attempts after the delay", async () => {
  let now = 1;
  const clock = () => now;
  const { uow, port, runSeed } = createUnitOfWork({}, clock, true);
  const placement = createTopicStore(port, capabilities({ placement: true, documentCards: true }),
    () => "topic", clock, createFactMatcher(false), {}, async () => true);
  const scope = { owner: "owner", namespace: null };
  const card = { id: "guide", scope, origin: "import", title: "Guide", body: "Guide body",
    contentHash: "fixture-hash", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  const guard = { cardId: card.id, contentHash: card.contentHash };
  const page = { cursor: null, limit: 1 };
  await runSeed(scope.owner, tx => port.write(tx, scope, "conditional", () => (getState, _markDirty, run) => {
    const state = getState();
    state.documentCards.set(null, new Map([[card.id, { card, createdAtMs: now, revision: 1, bodyRevision: 1 }]]));
    state.topics.set(null, { topics: new Map(), outcomes: new Map(), failures: new Map(), cardFailures: new Map(),
      cardOutcomes: new Map([[card.id, { contentHash: card.contentHash, memberships: new Map() }]]) });
    run.stateWritten = true;
  }));
  const pending = () => uow.run(scope.owner, { readOnly: true }, tx => placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(await pending(), []);
  now += 3_600_000;
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await pending(), [guard]);
    await uow.run(scope.owner, {}, async tx => {
      const { indexRevision } = await placement.catalog(tx, scope, page);
      await placement.applyCardPlacement(tx, scope, { indexRevision, cards: [guard] },
        { items: [{ cardId: card.id, parentIds: [] }] });
    });
    now += 3_600_000;
  }
  assert.deepEqual(await pending(), []);
});

test("Memory rejects a topic attempt budget above three", () => {
  assert.throws(() => createMemoryAdapter({ capabilities: { placement: true }, topicMaxAttempts: 4 }),
    { code: "invalid_input" });
});
