import assert from "node:assert/strict";
import test from "node:test";
import { coreDigest } from "@cairn-ink/core";
import { documentCardVisible } from "@cairn-ink/core/routing";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createCardVisibility } from "../src/document-card-visibility.mjs";
import { createPlacementVisibility } from "../src/placement-visibility.mjs";
import { createRawLineage } from "../src/raw-lineage.mjs";
import { createReceiptReadSafety } from "../src/receipt-read-safety.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { inspectTopics } from "../src/topics.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

test("a masking fact on a later card link withholds the topic title in inspect and catalog", async t => {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { file.remove(); }
  });
  storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, {
    capabilities: { documentCards: true, placement: true, inspect: true },
    legacyInspectPlacements: true,
  });
  const scope = { owner: "fixture-owner", namespace: null };
  const { documentCards, placement, inspect, uow, hashSessionKey } = adapter;
  const read = work => uow.run(scope.owner, { readOnly: true }, work);
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  const readSafety = createReceiptReadSafety(hashSessionKey, createRawLineage(storage.sessionHashKey, hashSessionKey));
  const visibility = createPlacementVisibility(hashSessionKey, readSafety);
  const cardVisibility = createCardVisibility(hashSessionKey, readSafety, visibility);
  const page = { cursor: null, limit: 10 };
  const add = (text, receipts = []) => write(async tx => {
    const { id, revision } = await adapter.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text.toLowerCase()),
      source: { kind: "import", client: null, sessionId: null },
      kind: "fact", origin: "explicit", confidence: 1, embedding: null,
    }, receipts, 1);
    return { id, revision };
  });
  const anchor = await add("A technician inspects the kiln each morning.");
  const memory = await add("The workshop opens at seven.", [{
    client: "mcp", sessionId: "workshop", messageId: "contact", role: "user", occurredAtMs: 1,
    excerpt: "The kiln contact is fixture@example.net.",
  }]);
  const title = "Kiln schedule";
  const body = "Start the kiln after the morning inspection.";
  const card = {
    id: "kiln-card", scope, title, body, contentHash: sha256(body), origin: "import",
    date: null, sourceMessage: null, sourceMemories: [anchor], sentences: [], stale: [],
  };
  assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  const catalog = () => read(tx => placement.catalog(tx, scope, page));
  const beforePlacement = await catalog();
  const { createdTopics: [topic] } = await write(tx => placement.applyCardPlacement(tx, scope, {
    indexRevision: beforePlacement.indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }],
  }, { items: [{ cardId: card.id, parentIds: [], newL1: { title, parentL2Ids: [] } }] }));
  assert.equal(topic?.title, title);
  assert.equal((await write(tx => documentCards.linkMemories(tx, scope, card.id, [memory]))).status, "linked");
  await write(async tx => {
    const { indexRevision } = await placement.catalog(tx, scope, page);
    await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [{ memoryId: anchor.id, revision: anchor.revision }] },
      { items: [{ memoryId: anchor.id, parentIds: [topic.id] }] });
  });

  async function titles() {
    const finish = await read(tx => storage.port(tx, scope.owner, {}, db =>
      inspectTopics(db, scope, visibility(db, scope), [topic.id], cardVisibility)));
    const { item } = await read(tx => inspect.item(tx, scope, anchor.id, { limit: 5 }));
    return [
      (await finish())[0].title,
      item?.placements.find(({ id }) => id === topic.id)?.title,
      (await catalog()).items.find(({ id }) => id === topic.id)?.title,
    ];
  }
  assert.deepEqual(await titles(), [title, title, title]);

  await seedFact(adapter, { ...scope, kind: "text", actionId: "mask-receipt", mode: "exact", origin: "edit",
    text: { digests: [await coreDigest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });
  const ref = { type: "card", id: card.id, namespace: null };
  const [[original], [delivery]] = await read(async tx => [
    await documentCards.visibilityInputs(tx, scope, [ref], { originalOnly: true }),
    await documentCards.visibilityInputs(tx, scope, [ref]),
  ]);
  assert.equal((await documentCardVisible(original)).visible, true);
  assert.equal((await documentCardVisible(delivery)).visible, false);
  assert.equal(await delivery.sourceDisposition(), "masked-only");
  assert.deepEqual(await titles(), [null, null, null]);
});
