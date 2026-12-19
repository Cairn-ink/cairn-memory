import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "../src/index.mjs";
import { absent, clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { corpus } from "../../core/test/helpers/masked-card-corpus.mjs";

for (const early of [true, false]) test("pending proofs and reverse card annotations, early mask " + early, async () => {
  const scope = { owner: "cards", namespace: null };
  const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
  const { placement } = storage;
  const { read, write, ids, records } = await corpus({ storage, scope }, { early });
  const hidden = [ids[0], ids[1], records[0].id, "Notebook for dock", "dock checklist", "deck@example.org"];
  const pending = await read(tx => placement.pendingCards(tx, scope, { limit: 5, includeTitleSources: true }));
  absent(pending, hidden, "pending cards");
  assert.deepEqual(pending.find(row => row.cardId === ids[2]).titleSources, [records[1]]);
  const catalog = tx => placement.catalog(tx, scope, { limit: 10, cursor: null });
  const topic = await write(async tx => {
    const { indexRevision } = await catalog(tx);
    const memoryId = records[1].id;
    const result = await placement.applyPlacement(tx, scope, {
      indexRevision, memoryRevisions: [{ memoryId, revision: records[1].revision }],
    }, { items: [{ memoryId, parentIds: [], newL1: { title: "Library", parentL2Ids: [] } }] });
    return result.createdTopics[0].id;
  });
  await write(async tx => {
    const { indexRevision } = await catalog(tx);
    const cards = ["dock", "library"].map((label, i) => ({
      cardId: ids[i * 2], contentHash: clock.sha256Hex(label + " checklist"),
    }));
    await placement.applyCardPlacement(tx, scope, { indexRevision, cards },
      { items: cards.map(({ cardId }) => ({ cardId, parentIds: [topic] })) });
  });
  const reverse = await read(tx => placement.forCards(tx, scope, [ids[0], ids[2]]));
  absent(reverse, hidden, "card reverse lookup");
  for (const marker of [ids[2], topic, "Library"]) assert.ok(JSON.stringify(reverse).includes(marker));
});
