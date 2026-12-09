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

const scope = { owner: "fixture-owner", namespace: null };
const otherOwner = { ...scope, owner: "other-owner" };
const project = { ...scope, namespace: "project\0fixture-project" };
const source = { kind: "import", client: null, sessionId: null };
const fencedSource = { ...source, client: "fixture-client", sessionId: "fenced-session" };
const keys = scopeKey(scope);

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

function seedTopics(db, target, entries) {
  const keys = scopeKey(target);
  const topic = db.prepare("INSERT INTO cairn_topics VALUES (?, ?, ?, 'L1', ?, ?, 1, ?, '[]')");
  const source = db.prepare("INSERT INTO cairn_topic_sources VALUES (?, ?, ?, ?, ?)");
  const proof = db.prepare(`INSERT INTO cairn_topic_title_card_provenance
    (owner_id, namespace_key, topic_id, card_sources, retired) VALUES (?, ?, ?, ?, ?)`);
  for (const [index, { id, title, memories = [], cards = [], retired = 0 }] of entries.entries()) {
    topic.run(...keys, id, title, sha256(title ?? id), index + 1);
    for (const memory of memories) source.run(...keys, id, memory.id, memory.revision);
    if (cards !== null) proof.run(...keys, id, JSON.stringify(cards), retired);
  }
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

  const memories = await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const add = (text, memorySource = source) => adapter.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text.toLowerCase()), source: memorySource, origin: "explicit",
      kind: "fact", confidence: 1, embedding: null,
    }, [], 1);
    const current = await add("The glaze samples are in the cupboard.");
    const forgotten = await add("The kiln checklist is in the blue folder.");
    const revised = await add("The previous sample count was on the whiteboard.");
    const fenced = await add("The firing notes are in the cabinet.", fencedSource);
    const cards = [];
    for (const [id, title, body] of [
      ["glaze-card", "Glaze worksheet", "Review the glaze worksheet before the next shift."],
      ["kiln-card", "Kiln schedule", "Check the kiln schedule before firing."],
      ["sample-card", "Sample log", "Record the sample count after firing."],
    ]) {
      const contentHash = sha256(body);
      const { status } = await adapter.documentCards.put(tx, scope, {
        id, scope, title, body, contentHash, origin: "import", date: null, sourceMessage: null,
        sourceMemories: [{ id: current.id, revision: current.revision }], sentences: [], stale: [],
      });
      assert.equal(status, "inserted");
      cards.push({ cardId: id, contentHash });
    }
    const [glazeCard, kilnCard, sampleCard] = cards;
    await storage.port(tx, scope.owner, { write: true }, db => {
      assert.equal(db.prepare(`UPDATE cairn_memories SET revision = revision + 1 WHERE ${exactScope} AND id = ?`)
        .run(...keys, revised.id).changes, 1);
      seedTopics(db, scope, [
        { id: "memory-title", title: "Glaze samples", memories: [current] },
        { id: "forgotten-title", title: "Kiln checklist", memories: [forgotten] },
        { id: "stale-revision", title: "Previous samples", memories: [revised] },
        { id: "card-title", title: "Glaze worksheet", cards: [glazeCard] },
        { id: "stale-card", title: "Previous worksheet",
          cards: [{ ...glazeCard, contentHash: sha256("An earlier worksheet.") }] },
        { id: "fenced-title", title: "Firing notes", memories: [fenced] },
        { id: "mixed-sources", title: "Sample counts", memories: [current, revised] },
        { id: "multi-card-current", title: "Current workshop cards", cards },
        { id: "multi-card-stale", title: "Stored workshop cards",
          cards: [glazeCard, kilnCard, { ...sampleCard, contentHash: sha256("An earlier sample log.") }] },
        { id: "retired-proof", title: "Retired worksheet", cards: [glazeCard], retired: 1 },
        { id: "missing-proof", title: "Uncertified worksheet", cards: null },
        { id: "null-title", title: null },
      ]);
    });
    return { current, forgotten, revised, fenced };
  });

  return {
    memories,
    access: (options, read, target = scope) => testAccess(store, target, options, read),
    async forget() {
      const { forgotten } = memories;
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
    async fenceSource() {
      await testAccess(store, scope, { write: true }, db => {
        const { fenced } = memories;
        assert.equal(visibility(db, scope, undefined, { maskedRead: false })(fenced.id)?.revision, fenced.revision);
        const hash = adapter.hashSessionKey(scope, fencedSource.client, fencedSource.sessionId);
        // Seed only the fence so the visibility reader has a stored title to evaluate.
        db.prepare("INSERT INTO cairn_raw_fences VALUES (?, ?, ?)").run(...keys, hash);
        const row = db.prepare(`SELECT deleted, revision FROM cairn_memories WHERE ${exactScope} AND id = ?`)
          .get(...keys, fenced.id);
        assert.equal(row.deleted, 0);
        assert.equal(row.revision, fenced.revision);
        assert.equal(visibility(db, scope, undefined, { maskedRead: false })(fenced.id), undefined);
      });
    },
    async inspect(ids, inspect, target = scope) {
      const checked = [];
      const finish = await testAccess(store, target, {}, db => {
        const lookup = visibility(db, target, undefined, { maskedRead: false });
        const visible = id => {
          checked.push(id);
          return lookup(id);
        };
        return inspect(db, target, visible, ids, cardVisibility);
      });
      return { topics: await finish(), checked };
    },
  };
}

async function assertParity(store, ids, expectedTitles, target = scope) {
  const expected = await store.inspect(ids, inspectTopics, target);
  const actual = await store.inspect(ids, inspectScopedTopics, target);
  assert.deepEqual(expected.topics.map(({ id, title }) => [id, title]), expectedTitles);
  assert.equal(JSON.stringify(actual.topics), JSON.stringify(expected.topics),
    "Inspect title bytes differ from the frozen catalog");
  return actual;
}

async function assertStoredTitle(store, id, title) {
  await store.access({}, db => {
    assert.equal(db.prepare(`SELECT title FROM cairn_topics WHERE ${exactScope} AND id = ?`).get(...keys, id)?.title, title);
  });
}

for (const forget of [false, true]) {
  test(`inspect title bytes match the catalog with ${forget ? "one ordinary forget" : "no forget"}`, async t => {
    const store = await fixture(t);
    if (forget) await store.forget();
    const ids = ["missing", "stale-card", "card-title", "stale-revision", "forgotten-title", "memory-title", "card-title"];
    for (const selection of [ids, [], ["missing"]]) {
      const actual = await assertParity(store, selection, selection === ids ? [
        ["memory-title", "Glaze samples"], ["forgotten-title", forget ? null : "Kiln checklist"],
        ["stale-revision", null], ["card-title", "Glaze worksheet"], ["stale-card", null],
      ] : []);
      if (!actual.topics.length) assert.deepEqual(actual.checked, [], "No returned topic needs a title source check");
    }
  });
}

test("legacy forgotten memory source", async t => {
  const store = await fixture(t);
  await store.forget();
  await assertStoredTitle(store, "forgotten-title", null);
  const { forgotten } = store.memories;
  await store.access({ write: true }, db => {
    const row = db.prepare(`SELECT deleted, body FROM cairn_memories WHERE ${exactScope} AND id = ?`)
      .get(...keys, forgotten.id);
    assert.equal(row.deleted, 1);
    assert.equal(row.body, null);
    // Legacy Forget tombstoned the memory and bumped the topic revision while retaining its title and source edge.
    assert.equal(db.prepare(`UPDATE cairn_topics SET title = ? WHERE ${exactScope} AND id = ?`)
      .run("Kiln checklist", ...keys, "forgotten-title").changes, 1);
    assert.equal(db.prepare(`UPDATE cairn_topic_sources SET revision = ? WHERE ${exactScope}
      AND topic_id = ? AND memory_id = ?`).run(forgotten.revision, ...keys, "forgotten-title", forgotten.id).changes, 1);
    db.exec("DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; PRAGMA user_version = 10");
  });
  await assertStoredTitle(store, "forgotten-title", "Kiln checklist");
  const { checked, topics } = await assertParity(store, ["forgotten-title", "memory-title"],
    [["memory-title", "Glaze samples"], ["forgotten-title", null]]);
  assert.equal(topics[1].mocRevision, 2);
  assert.deepEqual(checked.toSorted(), [store.memories.current.id, forgotten.id].sort());
});

test("live memory hidden by a Raw fence", async t => {
  const store = await fixture(t);
  await store.fenceSource();
  await assertStoredTitle(store, "fenced-title", "Firing notes");
  const { checked } = await assertParity(store, ["fenced-title"], [["fenced-title", null]]);
  assert.deepEqual(checked, [store.memories.fenced.id]);
});

test("one current and one stale memory source", async t => {
  const store = await fixture(t);
  const { current, revised } = store.memories;
  await store.access({}, db => {
    const revision = db.prepare(`SELECT revision FROM cairn_memories WHERE ${exactScope} AND id = ? AND deleted = 0`);
    assert.equal(revision.get(...keys, current.id)?.revision, current.revision);
    assert.equal(revision.get(...keys, revised.id)?.revision, revised.revision + 1);
  });
  await assertStoredTitle(store, "mixed-sources", "Sample counts");
  const { checked } = await assertParity(store, ["mixed-sources"], [["mixed-sources", null]]);
  assert.deepEqual(checked.toSorted(), [current.id, revised.id].sort());
});

test("one stale hash in a multi-card proof", async t => {
  const store = await fixture(t);
  await assertStoredTitle(store, "multi-card-stale", "Stored workshop cards");
  await assertParity(store, ["multi-card-stale", "multi-card-current"],
    [["multi-card-current", "Current workshop cards"], ["multi-card-stale", null]]);
});

for (const [name, id, title] of [
  ["retired card proof", "retired-proof", "Retired worksheet"],
  ["missing card proof", "missing-proof", "Uncertified worksheet"],
  ["SQL NULL title with an active proof", "null-title", null],
]) {
  test(name, async t => {
    const store = await fixture(t);
    await assertStoredTitle(store, id, title);
    await assertParity(store, [id], [[id, null]]);
  });
}

test("owner and namespace scope with overlapping topic IDs", async t => {
  const store = await fixture(t);
  const absent = { id: "absent-source", revision: 1 };
  await store.access({ write: true }, db => seedTopics(db, otherOwner, [
    { id: "memory-title", title: "Other owner's sample notes", memories: [absent] },
  ]), otherOwner);
  await store.access({ write: true }, db => seedTopics(db, project, [
    { id: "memory-title-project", title: "Project sample notes", memories: [absent] },
  ]), project);
  const ids = ["memory-title-project", "memory-title"];
  const { checked } = await assertParity(store, ids, [["memory-title", "Glaze samples"]]);
  assert.deepEqual(checked, [store.memories.current.id], "Only the selected scope's title source should be checked");
  await assertParity(store, ids, [["memory-title", null]], otherOwner);
  await assertParity(store, ids, [["memory-title-project", null]], project);
});
