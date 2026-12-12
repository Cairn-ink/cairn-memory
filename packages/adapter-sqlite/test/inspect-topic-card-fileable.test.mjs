import assert from "node:assert/strict";
import test from "node:test";
import { parseTitleCardSources } from "@cairn-ink/core";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createCardVisibility } from "../src/document-card-visibility.mjs";
import { decodeJson } from "../src/memory-rows.mjs";
import { createPlacementVisibility, exactScope } from "../src/placement-visibility.mjs";
import { createRawLineage } from "../src/raw-lineage.mjs";
import { createReceiptReadSafety } from "../src/receipt-read-safety.mjs";
import { SQLITE_PHYSICAL_VERSION } from "../src/schema/layout.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { legacyTopicTitleCardSources } from "../src/schema/placement-relations.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { cardReader } from "../src/topic-card-placement.mjs";
import { inspectTopics as inspectScopedTopics } from "../src/topics.mjs";
import { service } from "./migration-fixtures.mjs";
import { scratch, sha256, testAccess } from "./storage-fixtures.mjs";

// Frozen from the pre-scope implementation. Keep the catalog and its title checks together.
/** @param {ScopedVisibility} visible @param {string} id */
function current(visible, id) {
  const row = visible(id);
  return row?.historical ? undefined : row;
}

/** @param {Connection} db @param {Scope} scope @param {ScopedVisibility} visible @param {string[]} ids @param {CardVisibility} [cardVisibility] */
export function inspectTopics(db, scope, visible, ids, cardVisibility) {
  if (!ids.length) return async () => [];
  const keys = scopeKey(scope);
  const catalog = prepareTopicCatalog(db, scope, visible, cardVisibility, ids);
  const topics = new Map(catalog.topics.map(topic => [topic.id, topic]));
  const rows = db.prepare(`SELECT id, revision FROM cairn_topics WHERE ${exactScope}
    AND id IN (SELECT value FROM json_each(?)) ORDER BY wire_order, id`).all(...keys, JSON.stringify(ids));
  return async () => {
    await catalog.verify();
    return rows.map(({ id, revision }) => ({ id: String(id), mocRevision: Number(revision),
      title: topics.get(String(id))?.title ?? null }));
  };
}

/** @param {Connection} db */
function hasCardProvenance(db) {
  return db.prepare("PRAGMA user_version").get()?.user_version === SQLITE_PHYSICAL_VERSION;
}

/** Prepare all SQL evidence inside the scoped read snapshot.
 * @param {Connection} db @param {Scope} scope @param {ScopedVisibility} visible
 * @param {CardVisibility} [cardVisibility] @param {string[]} [ids]
 */
export function prepareTopicCatalog(db, scope, visible, cardVisibility, ids) {
  const keys = scopeKey(scope);
  const hidden = new Set(db.prepare(`SELECT topic_id, memory_id, revision FROM cairn_topic_sources WHERE ${exactScope}`)
    .all(...keys).filter(({ memory_id, revision }) => current(visible, String(memory_id))?.revision !== revision)
    .map(({ topic_id }) => topic_id));
  const selection = ids ? " AND id IN (SELECT value FROM json_each(?))" : "";
  /** @type {Topic[]} */
  const topics = db.prepare(`SELECT id, level, title, parent_ids FROM cairn_topics WHERE ${exactScope}${selection}`)
    .all(...keys, ...(ids ? [JSON.stringify(ids)] : [])).map(({ id, level, title, parent_ids }) => ({
      id: String(id), level: level === "L1" ? "L1" : "L2",
      title: hidden.has(id) || title === null ? null : String(title), parentIds: decodeJson(parent_ids),
    }));
  const titled = topics.filter(({ title }) => title !== null);
  const legacy = !hasCardProvenance(db);
  const rawProofs = new Map(!legacy && titled.length ? db.prepare(`
    SELECT topic_id, card_sources FROM cairn_topic_title_card_provenance WHERE ${exactScope} AND retired = 0
      AND topic_id IN (SELECT value FROM json_each(?))`)
    .all(...keys, JSON.stringify(titled.map(({ id }) => id))).map(row => [String(row.topic_id), row.card_sources]) : []);
  /** @type {Map<string, TopicTitleCardSource[]>} */
  const proofs = new Map();
  const cardIds = new Set();
  for (const topic of titled) {
    try {
      const raw = legacy ? legacyTopicTitleCardSources() : rawProofs.get(topic.id);
      const proof = typeof raw === "string" && parseTitleCardSources(JSON.parse(raw));
      if (proof) {
        proofs.set(topic.id, proof);
        for (const { cardId } of proof) cardIds.add(cardId);
        continue;
      }
    } catch { /* Malformed provenance cannot certify a title. */ }
    topic.title = null;
  }
  const evidence = cardVisibility && cardIds.size ? (() => {
    const load = cardReader(db, scope, cardVisibility);
    return db.prepare(`SELECT * FROM cairn_document_cards WHERE ${exactScope}
      AND id IN (SELECT value FROM json_each(?))`)
      .all(...keys, JSON.stringify([...cardIds])).map(load);
  })() : [];
  return {
    topics,
    proofs,
    async verify() {
      const fileable = cardVisibility?.fileableBatch();
      const hashes = new Map();
      for (const candidate of evidence) {
        if (candidate && await fileable?.(candidate.input, candidate.card)) {
          hashes.set(candidate.card.id, candidate.card.contentHash);
        }
      }
      for (const topic of titled) {
        const proof = proofs.get(topic.id);
        if (!proof?.every(({ cardId, contentHash }) => hashes.get(cardId) === contentHash)) {
          topic.title = null;
          proofs.delete(topic.id);
        }
      }
    },
  };
}

const scope = { owner: "fixture-owner", namespace: null };
const source = { kind: "import", client: null, sessionId: null };
const keys = scopeKey(scope);
const title = "Kiln schedule";

async function fixture(t) {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { file.remove(); }
  });
  storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { documentCards: true, placement: true } });
  const readSafety = createReceiptReadSafety(adapter.hashSessionKey,
    createRawLineage(storage.sessionHashKey, adapter.hashSessionKey));
  const visibility = createPlacementVisibility(adapter.hashSessionKey, readSafety);
  const cardVisibility = createCardVisibility(adapter.hashSessionKey, readSafety, visibility);
  const store = { adapter, port: storage.port };
  const access = (options, work) => testAccess(store, scope, options, work);
  const write = work => adapter.uow.run(scope.owner, { pauseLock: true }, work);

  const { memory, anchor } = await write(async tx => {
    const add = async text => {
      const { id, revision } = await adapter.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text.toLowerCase()), source, origin: "explicit",
        kind: "fact", confidence: 1, embedding: null,
      }, [], 1);
      return { id, revision };
    };
    return {
      memory: await add("The workshop opens at seven."),
      anchor: await add("A technician inspects the kiln each morning."),
    };
  });
  const body = "Start the kiln after the morning inspection.";
  const card = {
    id: "kiln-card", scope, title, body, contentHash: sha256(body), origin: "import",
    date: null, sourceMessage: null, sourceMemories: [anchor], sentences: [], stale: [],
  };
  assert.equal((await write(tx => adapter.documentCards.put(tx, scope, card))).status, "inserted");
  const proof = [{ cardId: card.id, contentHash: card.contentHash }];
  const { createdTopics: [topic] } = await write(async tx => {
    const { indexRevision } = await adapter.placement.catalog(tx, scope, { cursor: null, limit: 10 });
    return adapter.placement.applyCardPlacement(tx, scope, { indexRevision, cards: proof }, {
      items: [{ cardId: card.id, parentIds: [], newL1: { title, parentL2Ids: [] } }],
    });
  });
  assert.equal(topic?.title, title);
  // A later card link leaves the title's direct source and content-hash proof intact.
  assert.equal((await write(tx => adapter.documentCards.linkMemories(tx, scope, card.id, [memory]))).status, "linked");

  return {
    memory, anchor, card, proof, topicId: topic.id, access, api: service(adapter),
    async inspect(reader) {
      const finish = await access({}, db => reader(db, scope, visibility(db, scope), [topic.id], cardVisibility));
      return finish();
    },
  };
}

for (const [state, expectedTitle] of [
  ["untouched", "Kiln schedule"],
  ["forgotten", null],
  ["revised", null],
]) {
  test(`inspect card-derived topic title with source memory ${state}`, async t => {
    const store = await fixture(t);
    const { memory, anchor, card, proof, topicId } = store;
    if (state === "forgotten") {
      const result = await store.api.forget(scope, memory.id, source, { expectedRevision: memory.revision });
      assert.equal(result.status, "forgotten");
      await store.access({ write: true }, db => {
        // Forget purges the card and its links. Recreate a retained card with a stale binding.
        assert.equal(db.prepare(`UPDATE cairn_document_cards
          SET state = 'active', hidden_reason = NULL, title = ?, body = ?, content_hash = ?, stale = '[]'
          WHERE ${exactScope} AND id = ? AND state = 'purged'`)
          .run(card.title, card.body, card.contentHash, ...keys, card.id).changes, 1);
        const link = db.prepare("INSERT INTO cairn_document_card_memories VALUES (?, ?, ?, ?, ?, ?)");
        link.run(...keys, card.id, anchor.id, 0, anchor.revision);
        link.run(...keys, card.id, memory.id, 1, memory.revision);
      });
    }
    if (state === "revised") {
      const result = await store.api.correct(scope, memory.id, memory.revision, "The workshop opens at nine.", source);
      assert.equal(result.status, "saved");
    }
    await store.access({}, db => {
      const row = db.prepare(`SELECT deleted, revision FROM cairn_memories WHERE ${exactScope} AND id = ?`)
        .get(...keys, memory.id);
      assert.equal(row?.deleted, state === "forgotten" ? 1 : 0);
      assert.equal(row?.revision, memory.revision + (state === "untouched" ? 0 : 1));

      const topic = db.prepare(`SELECT title FROM cairn_topics WHERE ${exactScope} AND id = ?`).get(...keys, topicId);
      assert.equal(topic?.title, title);
      const directSources = db.prepare(`SELECT memory_id AS id, revision FROM cairn_topic_sources WHERE ${exactScope} AND topic_id = ?`)
        .all(...keys, topicId);
      assert.deepEqual(directSources.map(({ id, revision }) => ({ id, revision })), [anchor]);
      const storedProof = db.prepare(`SELECT retired, card_sources FROM cairn_topic_title_card_provenance
        WHERE ${exactScope} AND topic_id = ?`).get(...keys, topicId);
      assert.equal(storedProof?.retired, 0);
      assert.deepEqual(JSON.parse(storedProof.card_sources), proof);
      const storedCard = db.prepare(`SELECT state, body, content_hash FROM cairn_document_cards WHERE ${exactScope} AND id = ?`)
        .get(...keys, card.id);
      assert.equal(storedCard?.state, "active");
      assert.equal(storedCard.content_hash, proof[0].contentHash);
      assert.equal(sha256(storedCard.body), proof[0].contentHash);
      const links = db.prepare(`SELECT memory_id AS id, revision FROM cairn_document_card_memories
        WHERE ${exactScope} AND card_id = ? ORDER BY ordinal`).all(...keys, card.id);
      assert.deepEqual(links.map(({ id, revision }) => ({ id, revision })), [anchor, memory]);
    });

    const actual = await store.inspect(inspectScopedTopics);
    const frozen = await store.inspect(inspectTopics);
    assert.deepEqual(actual, [{ id: topicId, mocRevision: 1, title: expectedTitle }]);
    assert.equal(JSON.stringify(actual), JSON.stringify(frozen),
      "Inspect output bytes differ from the frozen catalog");
  });
}
