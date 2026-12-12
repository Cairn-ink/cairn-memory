import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createContextLexical } from "../src/context-lexical.mjs";
import { contextEpochs } from "../src/context-read-state.mjs";
import { receiptSourceDenier } from "../src/raw-purge.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const project = { ...scope, namespace: "project\0notes" };
const readSetFor = (...namespaces) => ({ owner: scope.owner, namespaces, accessGenerations: namespaces.map(() => 1) });
const cardCount = 320;
const ids = result => result.items.map(({ ref }) => ref.id);
const search = { types: ["card"], intent: "current", query: "petrel" };

function authored(id, body, target = scope) {
  return { id, scope: target, origin: "manual", title: "Observations", body, contentHash: sha256(body),
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
}

async function fixture(t) {
  // The clock advances with deadline checks, independent of machine speed.
  let readings = 0;
  const monotonicMs = () => readings++ / 100;
  const now = () => 100;
  const file = scratch();
  let backend;
  t.after(async () => {
    try { await backend?.close(); }
    finally { file.remove(); }
  });
  backend = await openStorage(file.path);
  const storage = createSqliteAdapter(backend, { capabilities: { contextRead: true, documentCards: true }, now, monotonicMs });
  const api = createMemoryService({ profile: "keyless-local", storage, clock: { ...assemblyClock(monotonicMs), nowMs: now },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const write = work => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const put = (tx, card) => storage.documentCards.put(tx, card.scope, card);
  const find = (input = search, readSet = readSetFor(null)) => api.findCandidates(readSet, input);
  return { storage, backend, write, put, find };
}

async function readUntilFresh(find, count, first) {
  let reindexed = 0;
  for (let reads = 1; reads <= 10; reads++) {
    const result = reads === 1 && first ? first : await find();
    reindexed += result.trace.maintenance.transformed;
    if (result.coverage.status === "complete" && result.coverage.byType.card.indexed === count) {
      return { reads, reindexed };
    }
  }
  assert.fail(`card projection did not publish ${count} cards`);
}

async function longCards(t) {
  const f = await fixture(t);
  const termsPerCard = 700;
  await f.write(async tx => {
    for (let i = 0; i < cardCount; i++) {
      // The combined text exceeds the per-read allowance when every card is rebuilt.
      const terms = Array.from({ length: termsPerCard }, (_, j) =>
        (i * termsPerCard + j).toString(36).padStart(9, "0")).join(" ");
      await f.put(tx, authored(`card-${i}`, i === 0 ? `gannet ${terms}` : terms));
    }
  });
  await readUntilFresh(f.find, cardCount);
  return f;
}

const newCard = authored("new-card", "A petrel dives into the waves.");

test("new card is indexed and returned on the first card-only read", async t => {
  const f = await longCards(t);
  await f.write(tx => f.put(tx, newCard));
  const result = await f.find();
  assert.deepEqual({ status: result.coverage.status, indexed: result.coverage.byType.card.indexed, ids: ids(result) },
    { status: "complete", indexed: cardCount + 1, ids: [newCard.id] });
});

test("mixed and card-only reads take the same number of reads to be fresh", async t => {
  const f = await longCards(t);
  const mixed = { ...search, types: ["memory", "card"] };
  // The empty namespace gives the mixed read an independent projection over the same cards.
  const mixedSet = readSetFor(null, project.namespace);
  const mixedFind = () => f.find(mixed, mixedSet);
  await readUntilFresh(() => f.find(search, mixedSet), cardCount);
  assert.equal((await mixedFind()).coverage.byType.card.indexed, cardCount);
  await f.write(tx => f.put(tx, newCard));
  const only = await readUntilFresh(f.find, cardCount + 1);
  const both = await readUntilFresh(mixedFind, cardCount + 1);
  assert.equal(only.reads, both.reads);
});

test("only the new card is re-indexed and the other cards are carried", async t => {
  const f = await longCards(t);
  await f.write(tx => f.put(tx, newCard));
  const first = await f.find();
  const { reindexed } = await readUntilFresh(f.find, cardCount + 1, first);
  const carried = cardCount + 1 - reindexed;
  assert.deepEqual({ reindexed, carried, firstReadSidecarRows: first.trace.maintenance.sidecarRows },
    { reindexed: 1, carried: cardCount, firstReadSidecarRows: cardCount });
});

test("changing the Unicode version rebuilds the card projection without carrying cards", async t => {
  const f = await fixture(t);
  const original = authored("original", "A petrel nests near the cliff.");
  const added = authored("weather", "Rain reaches the bay.");
  const readSet = readSetFor(null);
  const stopped = () => false;

  async function readCards({ backend, storage, write }, unicodeVersion) {
    const { port, sessionHashKey } = backend;
    const index = createContextLexical(port, storage.hashSessionKey, sessionHashKey, () => 0,
      storage.documentCards.visibilityInputs, unicodeVersion);
    const { metrics } = await write(async tx => {
      await port(tx, scope.owner, { write: true }, db =>
        index.reconcile(db, readSet, search, contextEpochs(db, readSet), stopped));
      return index.reconcileCards(tx, readSet, search, stopped, false);
    });
    return storage.uow.run(scope.owner, { readOnly: true }, async tx => {
      const { ready, cardPending, byType } = await index.observeIndex(tx, readSet, search);
      assert.equal(ready, true);
      assert.equal(cardPending, undefined);
      return { metrics, indexed: byType.card.indexed, result: await index.lexical(tx, readSet, search, search.query, 10, {}) };
    });
  }

  await f.write(tx => f.put(tx, original));
  const first = await readCards(f, "16.0");
  assert.equal(first.indexed, 1);
  assert.deepEqual(first.result.rows.map(({ ref }) => ref.id), [original.id]);
  await f.write(tx => f.put(tx, added));

  const switched = await readCards(f, "17.0");
  assert.equal(switched.indexed, 2);
  assert.equal(switched.metrics.transformed, 2, "a new Unicode version must re-index both cards");
  assert.equal(switched.metrics.sidecarRows, 0);

  const clean = await fixture(t);
  await clean.write(async tx => {
    await clean.put(tx, original);
    await clean.put(tx, added);
  });
  assert.deepEqual(switched.result, (await readCards(clean, "17.0")).result);

  const control = await readCards(f, "16.0");
  assert.equal(control.indexed, 2);
  assert.equal(control.metrics.transformed, 1);
  assert.equal(control.metrics.sidecarRows, 1);
  assert.deepEqual(control.result, switched.result);
});

test("edited card is re-indexed on the first card-only read and loses its removed term", async t => {
  const f = await longCards(t);
  const previous = await f.find({ ...search, query: "gannet" });
  assert.deepEqual(ids(previous), ["card-0"]);
  assert.equal((await f.write(tx => f.put(tx, authored("card-0", "A petrel circles the cliff.")))).status, "replaced");
  const result = await f.find();
  assert.deepEqual({ status: result.coverage.status, refs: result.items.map(({ ref }) => [ref.id, ref.revision]),
    reindexed: result.trace.maintenance.transformed }, { status: "complete", refs: [["card-0", 2]], reindexed: 1 });
  const removed = await f.find({ ...search, query: "gannet" });
  assert.equal(removed.coverage.status, "complete");
  assert.deepEqual(ids(removed), []);
});

test("hidden and purged cards are excluded and their postings are swept", async t => {
  const f = await fixture(t);
  const memoryId = await f.write(async tx => {
    const text = "Waves break against the cliff.";
    const memory = await f.storage.memories.insert(tx, scope, { text, textHash: "sha256:" + sha256(text.toLowerCase()),
      kind: "fact", origin: "explicit", confidence: 1, source: { kind: "import", client: null, sessionId: null },
      embedding: null }, [], 100);
    await f.put(tx, { ...authored("hidden", "petrel"), sourceMemories: [{ id: memory.id, revision: memory.revision }] });
    await f.put(tx, authored("purged", "petrel"));
    await f.put(tx, authored("outside", "petrel", project));
    return memory.id;
  });
  assert.deepEqual(ids(await f.find()).sort(), ["hidden", "purged"]);
  await f.write(async tx => {
    await f.storage.documentCards.hideWhere(tx, scope, { sourceMemoryId: memoryId }, "archived", { retainText: true });
    await f.storage.documentCards.purgeById(tx, scope, "purged", "deleted");
  });
  await assertNoMatches(f, readSetFor(null), "hidden", "purged", "outside");
});

test("forgetting a lineage root excludes the fork card and sweeps its postings", async t => {
  const f = await fixture(t);
  const content = "Petrel colony\nThe petrel nests on the north cliff.";
  const message = { id: "turn", content, role: "user", occurredAtMs: 1 };
  const root = { scope, client: "fixture", sessionId: "root", eventId: "root-event", payloadDigest: sha256(content) };
  const fork = { ...root, scope: project, sessionId: "fork", eventId: "fork-event" };
  const source = { client: fork.client, sessionId: fork.sessionId, messageId: message.id };
  const { card } = await buildDocumentCard(message, { scope: project, client: fork.client,
    canonicalSessionKey: f.storage.hashSessionKey(project, fork.client, fork.sessionId) });
  assert.ok(card);
  await f.write(async tx => {
    assert.equal((await f.storage.raw.archive(tx, root, [message])).archived, 1);
    await f.storage.raw.recordLineage(tx, root, [message]);
    assert.equal((await f.storage.raw.archive(tx, fork, [message])).archived, 1);
    const record = { ...authored(card.id, card.body, project), title: card.title, date: card.date,
      origin: "router", sourceMessage: source };
    assert.equal((await f.put(tx, record)).status, "inserted");
  });
  const readSet = readSetFor(project.namespace);
  assert.deepEqual(ids(await f.find(search, readSet)), [card.id]);
  const denied = await f.write(tx => f.backend.port(tx, scope.owner, { write: true }, db =>
    receiptSourceDenier(db, scope, true)({ client: root.client, sessionId: root.sessionId }, message.id)));
  assert.equal(denied, true);
  await assertNoMatches(f, readSet, card.id);
});

async function assertNoMatches(f, readSet, ...cardIds) {
  const result = await f.find(search, readSet);
  assert.equal(result.coverage.status, "complete");
  assert.deepEqual(ids(result), []);
  const terms = await f.storage.uow.run(scope.owner, { readOnly: true }, tx => f.backend.port(tx, scope.owner, {}, db => {
    const count = db.prepare("SELECT COUNT(*) AS count FROM cairn_context_terms WHERE id = ?");
    return cardIds.map(id => count.get(id).count);
  }));
  assert.deepEqual(terms, cardIds.map(() => 0));
}
