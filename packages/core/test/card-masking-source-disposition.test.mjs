import assert from "node:assert/strict";
import { test } from "node:test";
import { placePendingCardsBatch } from "../src/index.mjs";
import { documentCardVisible } from "../src/routing/visibility.mjs";

const scope = { owner: "owner", namespace: null };
const source = { client: "fixture", sessionId: "kiln-session", messageId: "kiln-turn" };
const card = { id: "kiln-card", scope, origin: "manual", title: "Kiln", body: "Kiln notes.",
  sourceMessage: null, sourceMemories: [], sentences: [{ start: 0, end: 11, source }], contentHash: "kiln-body" };
const guard = { cardId: card.id, contentHash: card.contentHash };

function fixture(sourceDisposition, fenced) {
  const input = { card, requestedScope: scope, memoryStates: new Map(), textFacts: [], sourceDisposition };
  const placed = [], failures = [], offered = [];
  const pending = async () => placed.length || failures.length ? [] : [guard];
  const round = () => placePendingCardsBatch({
    scope,
    uow: { run: async (_owner, _mode, fn) => fn() },
    documentCards: {
      async get() { return card; },
      async hasMaskedCardFacts() { return true; },
      async visibilityInputs() { return [input]; },
    },
    fence: { async assertVisible(_tx, _scope, refs) { return fenced ? refs : []; } },
    placement: {
      pendingCards: pending,
      async catalog() { return { items: [], exhausted: true, indexRevision: 1 }; },
      async markCardsFailed(_tx, _scope, ids, code) { failures.push({ ids, code }); },
      async applyCardPlacement() {
        placed.push({ cardId: card.id, topicIds: [] });
        return { placed, createdTopics: [] };
      },
    },
    async classify({ cards }) {
      offered.push(...cards.map(({ cardId }) => cardId));
      return { items: [{ cardId: card.id, parentIds: [] }] };
    },
  });
  return { input, round, pending, placed, failures, offered };
}

for (const [name, sourceDisposition, disposition] of [
  ["masked source", async () => "masked-only", "masked-only"],
  ["unavailable source", "unavailable", "unavailable"],
  ["throwing source lookup", async () => { throw new Error("Source unavailable"); }, "unavailable"],
]) {
  for (const fenced of [true, false]) {
    test(`an authored card stays pending with ${name} when the fence ${fenced ? "admits" : "excludes"} it`, async () => {
      const f = fixture(sourceDisposition, fenced);
      const result = await f.round();
      assert.deepEqual(result, { status: "idle" });
      assert.deepEqual([f.offered, f.placed, f.failures], [[], [], []]);
      assert.deepEqual(await f.pending(), [guard]);
      const verdict = await documentCardVisible(f.input);
      assert.deepEqual([verdict.visible, verdict.reason, verdict.disposition], [false, "source_withheld", disposition]);
      assert.equal((await documentCardVisible(f.input, { definiteOnly: true })).visible, true);
    });
  }
}

for (const disposition of ["original-hidden", undefined]) {
  test(`an authored card with ${disposition ?? "no source disposition"} keeps its placement behavior`, async () => {
    const visible = fixture(disposition, true);
    assert.equal((await visible.round()).status, "applied");
    assert.deepEqual([visible.offered, visible.failures, await visible.pending()], [[card.id], [], []]);
    const hidden = fixture(disposition, false);
    assert.deepEqual(await hidden.round(), { status: "idle" });
    assert.deepEqual(hidden.failures, [{ ids: [card.id], code: "source_excluded" }]);
  });
}
