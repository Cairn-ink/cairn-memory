import assert from "node:assert/strict";
import test from "node:test";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createCardVisibility } from "../src/document-card-visibility.mjs";
import { createPlacementVisibility, exactScope } from "../src/placement-visibility.mjs";
import { createRawLineage } from "../src/raw-lineage.mjs";
import { createReceiptReadSafety } from "../src/receipt-read-safety.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { inspectTopics, prepareTopicCatalog } from "../src/topics.mjs";
import { service } from "./migration-fixtures.mjs";
import { scratch, sha256, testAccess } from "./storage-fixtures.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const source = { kind: "import", client: null, sessionId: null };
const keys = scopeKey(scope);

// The previous inspect path prepared the catalog before looking up the result rows.
function inspectThroughCatalog(db, visible, ids, cardVisibility) {
  if (!ids.length) return async () => [];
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

  const body = "Review the glaze worksheet before the next shift.";
  const contentHash = sha256(body);
  const forgotten = await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const add = text => adapter.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text.toLowerCase()), source, origin: "explicit",
      kind: "fact", confidence: 1, embedding: null,
    }, [], 1);
    const current = await add("The glaze samples are in the cupboard.");
    const forgotten = await add("The kiln checklist is in the blue folder.");
    const revised = await add("The previous sample count was on the whiteboard.");
    const { status } = await adapter.documentCards.put(tx, scope, {
      id: "glaze-card", scope, title: "Glaze worksheet", body, contentHash,
      origin: "import", date: null, sourceMessage: null,
      sourceMemories: [{ id: current.id, revision: current.revision }], sentences: [], stale: [],
    });
    assert.equal(status, "inserted");
    await storage.port(tx, scope.owner, { write: true }, db => {
      assert.equal(db.prepare(`UPDATE cairn_memories SET revision = revision + 1 WHERE ${exactScope} AND id = ?`)
        .run(...keys, revised.id).changes, 1);
      const topic = db.prepare("INSERT INTO cairn_topics VALUES (?, ?, ?, 'L1', ?, ?, 1, ?, '[]')");
      const memorySource = db.prepare("INSERT INTO cairn_topic_sources VALUES (?, ?, ?, ?, ?)");
      const proof = db.prepare(`INSERT INTO cairn_topic_title_card_provenance
        (owner_id, namespace_key, topic_id, card_sources) VALUES (?, ?, ?, ?)`);
      for (const [index, [id, title, memory, revision, cardHash]] of [
        ["memory-title", "Glaze samples", current, current.revision],
        ["forgotten-title", "Kiln checklist", forgotten, forgotten.revision],
        ["stale-revision", "Previous samples", revised, revised.revision],
        ["card-title", "Glaze worksheet", null, null, contentHash],
        ["stale-card", "Previous worksheet", null, null, sha256("An earlier worksheet.")],
      ].entries()) {
        topic.run(...keys, id, title, sha256(title), index + 1);
        if (memory) memorySource.run(...keys, id, memory.id, revision);
        proof.run(...keys, id, JSON.stringify(cardHash ? [{ cardId: "glaze-card", contentHash: cardHash }] : []));
      }
    });
    return forgotten;
  });

  return {
    async forget() {
      const result = await service(adapter).forget(scope, forgotten.id, source, { expectedRevision: forgotten.revision });
      assert.equal(result.status, "forgotten");
      await testAccess(store, scope, {}, db => {
        const facts = db.prepare("SELECT body FROM cairn_suppression_facts").all().map(({ body }) => JSON.parse(body));
        assert.equal(facts.length, 1);
        assert.equal(facts[0].origin, "forget");
        assert.equal(facts[0].kind, "text");
        assert.equal(facts[0].text.maskedSpans, undefined);
      });
    },
    async inspect(ids, throughCatalog = false) {
      const checked = [];
      const finish = await testAccess(store, scope, {}, db => {
        const lookup = visibility(db, scope);
        const visible = id => {
          checked.push(id);
          return lookup(id);
        };
        return throughCatalog ? inspectThroughCatalog(db, visible, ids, cardVisibility)
          : inspectTopics(db, scope, visible, ids, cardVisibility);
      });
      return { topics: await finish(), checked };
    },
  };
}

for (const forget of [false, true]) {
  test(`inspect title bytes match the catalog with ${forget ? "one ordinary forget" : "no forget"}`, async t => {
    const store = await fixture(t);
    if (forget) await store.forget();
    const ids = ["missing", "stale-card", "card-title", "stale-revision", "forgotten-title", "memory-title", "card-title"];
    for (const selection of [ids, [], ["missing"]]) {
      const expected = await store.inspect(selection, true);
      const actual = await store.inspect(selection);
      assert.equal(JSON.stringify(actual.topics), JSON.stringify(expected.topics));
      assert.deepEqual(actual.topics.map(({ id, title }) => [id, title]), selection === ids ? [
        ["memory-title", "Glaze samples"], ["forgotten-title", forget ? null : "Kiln checklist"],
        ["stale-revision", null], ["card-title", "Glaze worksheet"], ["stale-card", null],
      ] : []);
      if (!actual.topics.length) assert.deepEqual(actual.checked, [], "No returned topic needs a title source check");
    }
  });
}
