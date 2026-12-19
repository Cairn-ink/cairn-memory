import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { regroupTopics } from "../../core/src/index.mjs";
import { bindTopicRegroupProposal, planTopicRegroup, regroupMode } from "../../core/src/topics/regroup-plan.mjs";
import { coreDigest, coreFingerprintLabels, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { createCardVisibility } from "../src/document-card-visibility.mjs";
import {
  createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const variants = [
  ["hidden", "The kiln contact is fixture@example.net.", "Kiln upkeep"],
  ["clear", "The kiln contact works at the front desk.", "Kiln inventory"],
];
const vector = Float32Array.from({ length: 1536 }, (_, index) => Number(index === 0));
const page = { limit: 10, cursor: null };

test("Postgres regroup projects titles and provenance through masked Raw receipt evidence", {
  ...migrationDbTest, timeout: 120_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  for (const mode of ["keyless", "keyed"]) {
    await t.test(mode, async () => {
      const owner = `topic-source-${mode}`;
      const scope = { owner, namespace: null };
      const key = mode === "keyed" ? await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels) : null;
      const options = { lineageSecret: randomUUID(), fingerprintKeys: () => key ? [key] : [] };
      await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
      await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
      const uow = createPostgresUnitOfWork(source);
      const memories = createPostgresMemoryStore(options);
      const placement = createPostgresTopicStore(options);
      const suppressions = createPostgresSuppressionStore(options);
      const { raw } = createPostgresRawPorts(options);
      const rawReads = createPostgresRawReads(options);
      const read = work => uow.run(owner, { readOnly: true }, work);
      const write = work => uow.run(owner, { pauseLock: true }, work);
      const catalog = () => read(tx => placement.catalog(tx, scope, page));
      const regroup = () => read(tx => placement.regroupSnapshot(tx, scope));
      const readRaw = () => read(tx => rawReads.listRaw(tx, { owner, namespaces: [null] }, page));
      const topics = [];
      for (const [id, content, title] of variants) {
        const address = { client: "fixture", sessionId: id, messageId: id };
        assert.deepEqual(await write(tx => raw.archive(tx, {
          scope, client: address.client, sessionId: id, eventId: id, payloadDigest: "a".repeat(64),
        }, [{ id, content, role: "user", occurredAtMs: 1 }])), { archived: 1 });
        const text = `The workspace has a ${id} maintenance schedule.`;
        const textHash = "sha256:" + (await coreDigest(text)).value;
        const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, {
          text, textHash, source: { kind: "mcp", client: null, sessionId: null }, origin: "explicit",
          kind: "fact", confidence: 1, embedding: { model: "fixture", vector },
        }, [{ ...address, role: "user", occurredAtMs: 1 }], 3));
        const { indexRevision } = await catalog();
        const { createdTopics: [{ id: topicId }] } = await write(tx => placement.applyPlacement(tx, scope, {
          indexRevision, memoryRevisions: [{ memoryId, revision }],
        }, { items: [{ memoryId, parentIds: [], newL1: { title, parentL2Ids: [] } }] }));
        topics.push({ id: topicId, title, titleSources: [{ memoryId, revision }] });
      }
      const projected = snapshot => topics.map(({ id }) => {
        const { title, titleSources } = snapshot.topics.find(topic => topic.id === id);
        return { id, title, titleSources };
      });
      assert.deepEqual((await readRaw()).items.map(row => row.messageId).sort(), ["clear", "hidden"]);
      assert.deepEqual(projected(await regroup()), topics);
      const digests = [await coreDigest("The kiln contact is [REDACTED].", key ?? undefined)];
      // A comparable SHA miss keeps the original Memory verdict clear for the keyed fixture.
      if (key) digests.push(await coreDigest("An unrelated fixture alias."));
      const fact = { ...scope, actionId: "masked-source", origin: "forget", kind: "text", mode: "exact",
        text: { digests, maskedSpans: 1 } };
      await write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
      assert.deepEqual((await readRaw()).items.map(row => row.messageId), ["clear"]);
      const [, clear] = topics;
      const expectedTitles = [null, clear.title];
      const titlesIn = ({ items }) => topics.map(({ id }) => items.find(item => item.id === id)?.title);
      for (const store of [placement, ...(key ? [createPostgresTopicStore()] : [])]) {
        const titles = store === placement ? expectedTitles : [null, null];
        const snapshot = await read(tx => store.regroupSnapshot(tx, scope));
        assert.deepEqual(snapshot.topics.map(({ id, title, titleSources }) => ({ id, title, titleSources })),
          store === placement ? [clear] : []);
        for (const [index, { id }] of topics.entries()) {
          if (titles[index] === null) assert.deepEqual(snapshot.modeBasis.topics.find(topic => topic.id === id),
            { id, named: true, parentIds: [], members: 1 });
        }
        assert.deepEqual(titlesIn(await read(tx => store.catalog(tx, scope, page))), titles);
        assert.deepEqual(titlesIn(await read(tx => store.list(tx, scope, page))), titles);
        const headers = await Promise.all(topics.map(({ id }) =>
          read(async tx => (await store.members(tx, scope, id, page)).topic)));
        assert.deepEqual(headers.map(({ title }) => title), titles);
        const annotations = await read(tx => store.forMemories(tx, scope, topics.map(topic => topic.titleSources[0].memoryId)));
        assert.deepEqual(annotations, store === placement ? [
          { memoryId: clear.titleSources[0].memoryId, topics: [{ id: clear.id, title: clear.title }] },
        ] : []);
        const json = JSON.stringify(annotations);
        for (const marker of [topics[0].titleSources[0].memoryId, topics[0].title, variants[0][1],
          "The workspace has a hidden maintenance schedule."]) assert.ok(!json.includes(marker));
      }
    });
  }
});

const maskedContact = "The kiln contact is [REDACTED].";
const originalContact = variants[0][1];
const clearTitleEvidence = "The glaze recipe uses feldspar.";

/** The adapter's write filter stays as a second guard. With protected components omitted from the
 * snapshot it must write exactly the plan core makes on that snapshot, so every applied regroup in
 * these fixtures compares the written counts with the planner's counts. */
function guardedWrites(store) {
  return { ...store, async applyRegroup(tx, scope, indexRevision, proposal) {
    let planned;
    try {
      planned = planTopicRegroup(await store.regroupSnapshot(tx, scope), proposal, randomUUID).counts;
    } catch (error) {
      planned = error;
    }
    const counts = await store.applyRegroup(tx, scope, indexRevision, proposal);
    assert.deepEqual(counts, planned, "the write filter dropped part of the plan");
    return counts;
  } };
}

async function regroupFixture(pool, source, owner, seed = true) {
  const scope = { owner, namespace: null };
  const key = await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => [key] };
  const uow = createPostgresUnitOfWork(source);
  const memories = createPostgresMemoryStore(options);
  const documentCards = createPostgresDocumentCardStore(options);
  const openPlacement = () => guardedWrites(createPostgresTopicStore({ ...options, documentCards }));
  const placement = openPlacement();
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts(options);
  const read = fn => uow.run(owner, { readOnly: true }, fn);
  const write = fn => uow.run(owner, { pauseLock: true }, fn);
  const snapshot = (store = placement) => read(tx => store.regroupSnapshot(tx, scope));
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  async function archiveReceipt(content, id, client = "fixture") {
    const address = { client, sessionId: id, messageId: id };
    await write(tx => raw.archive(tx, {
      scope, client: address.client, sessionId: id, eventId: id, payloadDigest: "a".repeat(64),
    }, [{ id, role: "user", content, occurredAtMs: 1 }]));
    return address;
  }
  const address = await archiveReceipt(originalContact, "contact");

  async function file(text, item, receipts = []) {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    return write(async tx => {
      const { id: memoryId, revision } = await memories.insert(tx, scope, {
        text, textHash, source: { kind: "mcp", client: null, sessionId: null }, origin: "explicit",
        kind: "fact", confidence: 1, embedding: { model: "fixture", vector },
      }, receipts, 3);
      const { indexRevision } = await placement.catalog(tx, scope, page);
      const { createdTopics } = await placement.applyPlacement(tx, scope, { indexRevision,
        memoryRevisions: [{ memoryId, revision }] }, { items: [{ memoryId, ...item }] });
      return { memoryId, revision, createdTopics };
    });
  }

  async function topic(title, parentL2Ids, newL2Title) {
    const { createdTopics, memoryId, revision } = await file("Notes on " + title,
      { parentIds: [], newL1: { title, parentL2Ids, newL2Title } });
    return [createdTopics.find(topic => topic.level === "L1").id, createdTopics.find(topic => topic.level === "L2")?.id,
      { memoryId, revision }];
  }

  async function nameFrom(id, memory, add = false) {
    if (add) await pool.query(`INSERT INTO topic_title_sources (user_id, topic_id, memory_id, memory_revision)
      VALUES ($1, $2, $3, $4)`, [owner, id, memory.memoryId, memory.revision]);
    else await pool.query("UPDATE topic_title_sources SET memory_id = $3, memory_revision = $4 WHERE user_id = $1 AND topic_id = $2",
      [owner, id, memory.memoryId, memory.revision]);
  }
  async function contactSource(id, child, add) {
    const memory = await file(originalContact, { parentIds: [child] }, [{ ...address, role: "user", occurredAtMs: 1 }]);
    await nameFrom(id, memory, add);
    return memory;
  }

  async function forget(spelling, marked) {
    const fact = { ...scope, actionId: "fixture-forget", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await coreDigest(spelling), await coreDigest(spelling, key)], ...(marked && { maskedSpans: 1 }) } };
    return write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
  }
  async function removeFact(factId) {
    await pool.query("DELETE FROM core_suppression_facts WHERE user_id = $1 AND fact_id = $2", [owner, factId]);
  }
  const rows = async () => Object.fromEntries(await Promise.all([
    "topics", "topic_edges", "topic_title_sources", "memory_topics", "memory_placements", "card_topics", "card_placements",
    "topic_index_state", "core_owner_state",
  ].map(async table => [table, (await pool.query(
    `SELECT to_jsonb(t) AS row, t.xmin::text AS xmin, t.ctid::text AS ctid FROM ${table} t
      WHERE user_id = $1 ORDER BY to_jsonb(t)::text`, [owner])).rows])));
  const apply = changes => write(async tx => {
    const observed = await placement.regroupSnapshot(tx, scope);
    return placement.applyRegroup(tx, scope, observed.indexRevision, bindTopicRegroupProposal(observed, changes));
  });
  const fixture = { file, topic, nameFrom, contactSource, forget, removeFact, snapshot, rows, apply, uow, scope, placement,
    memories, documentCards, read, write, address, archiveReceipt, options, openPlacement };
  if (!seed) return fixture;

  const [t1, i] = await topic("Kiln maintenance", [], "Kiln upkeep");
  const [t2] = await topic("Firing schedule", [i]);
  const [t3, j] = await topic("Glaze mixing", [], "Glaze recipes");
  const m1 = await contactSource(i, t2);
  const m2 = await file(clearTitleEvidence, { parentIds: [t3] });
  // Give the islands independent provenance. The three leaf titles remain visible to the model.
  await nameFrom(j, m2);
  const proposal = { mode: "full", islands: [
    { keepId: i, title: "Kiln care", topicIds: [t1], nameFrom: [t1] },
    { keepId: null, title: "Kiln firing work", topicIds: [t2], nameFrom: [t2] },
    { keepId: j, title: "Glaze recipes", topicIds: [t3], nameFrom: [t3] },
  ] };
  return { ...fixture, i, j, t1, t2, t3, m1, proposal, apply: (changes = proposal) => apply(changes) };
}

const idle = { status: "idle", mode: "idle" };
const noChanges = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
const full = { status: "applied", mode: "full", ...noChanges };
const countsFrom = (snapshot, proposal) =>
  planTopicRegroup(snapshot, bindTopicRegroupProposal(snapshot, proposal), randomUUID).counts;
const empty = ({ schema }) => "assignments" in schema.properties
  ? { assignments: [], newIsland: null } : { islands: [] };

function engine(f, respond, { store = f.placement, newTopicIds, project, diagnostics = [] } = {}) {
  const requests = [];
  const placement = project ? {
    ...store, async regroupSnapshot(tx, scope) { return project(await store.regroupSnapshot(tx, scope)); },
  } : store;
  return { requests, run: () => regroupTopics({ uow: f.uow, scope: f.scope, placement, memories: f.memories,
    gate: { async assertOpen() {} }, newTopicIds, onDiagnostic: event => diagnostics.push(event),
    model: {
      model: "fixture", contextWindow: 8192, countTokens: () => 1,
      async call(stage, request) {
        assert.equal(stage, "regroup");
        requests.push(JSON.stringify(request));
        return respond(request);
      },
    },
  }) };
}

function frozenRows(rows, ids) {
  return Object.fromEntries(Object.entries(rows).filter(([table]) => !["topic_index_state", "core_owner_state"].includes(table)).map(([table, entries]) =>
    [table, entries.filter(({ row }) => [row.id, row.parent_id, row.child_id, row.topic_id, row.memory_id, row.card_id]
      .some(id => ids.includes(id)))]));
}

function basis({ islands, topics }) {
  return {
    islands: islands.map(({ id, title }) => ({ id, named: title !== null })),
    topics: topics.map(({ id, title, parentIds, members }) => ({ id, named: title !== null, parentIds, members })),
  };
}

async function retiredIsland(f, name) {
  const [child, island] = await f.topic(name + " evidence", [], name + " room");
  const text = name + " is retired.";
  const memory = await f.file(text, { parentIds: [child] });
  await f.nameFrom(island, memory);
  await f.forget(text, false);
  return { child, island, title: name + " evidence" };
}

test("Postgres full regroup keeps islands and assignments hidden only by masking", {
  ...migrationDbTest, timeout: 180_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  await t.test("the same proposal still splits an unmarked island", async () => {
    const f = await regroupFixture(pool, source, "regroup-unmarked");
    const snapshot = await f.snapshot();
    assert.equal(Object.hasOwn(snapshot, "modeBasis"), false);
    assert.equal(regroupMode(snapshot), "idle");
    assert.deepEqual(await f.apply(), countsFrom(snapshot, f.proposal));
    const { islands } = await f.snapshot();
    assert.deepEqual(islands.find(({ id }) => id === f.i).topicIds, [f.t1]);
    assert.ok(islands.find(({ title, topicIds }) => title === "Kiln firing work" && topicIds[0] === f.t2));
    assert.equal(islands.find(({ id }) => id === f.i).title, "Kiln care");
  });
  await t.test("original forget still renames when an unrelated mark activates title masking", async () => {
    const f = await regroupFixture(pool, source, "regroup-original");
    const [child, island] = await f.topic("Unrelated marked evidence", [], "Marked room");
    const address = await f.archiveReceipt("The glaze contact is glaze@example.net.", "glaze");
    const other = await f.file("An independent annotation for glazing.", { parentIds: [child] },
      [{ ...address, role: "user", occurredAtMs: 1 }]);
    await f.nameFrom(island, other);
    await f.forget(originalContact, false);
    const original = await f.snapshot();
    assert.equal(Object.hasOwn(original, "modeBasis"), false);
    assert.equal(original.islands.find(({ id }) => id === f.i).title, null);
    assert.equal(regroupMode(original), "full");
    await f.forget("The glaze contact is [REDACTED].", true);
    const marked = await f.snapshot();
    assert.equal(marked.islands.find(({ id }) => id === f.i).title, null);
    assert.ok(marked.islands.every(({ id }) => id !== island));
    assert.deepEqual(marked.modeBasis, basis(original));
    assert.deepEqual(await f.apply(), { topicsChanged: 1, islandsCreated: 1, islandsRenamed: 1, islandsDeleted: 0 });
    assert.equal((await f.snapshot()).islands.find(({ id }) => id === f.i).title, "Kiln care");
  });
  await t.test("masking alone stays idle across three rebuilt stores and the title reads back unchanged", async t => {
    const f = await regroupFixture(pool, source, "regroup-masked");
    const original = await f.snapshot();
    const { factId } = await f.forget(maskedContact, true);
    const before = await f.rows();
    const calls = [];
    for (let round = 0; round < 3; round++) {
      const store = f.openPlacement();
      const attempt = engine(f, () => ({ islands: [] }), { store });
      const result = await attempt.run();
      calls.push(attempt.requests.length);
      assert.deepEqual(result, idle);
      assert.deepEqual(await f.rows(), before);
    }
    t.diagnostic(`rebuilt_store_model_calls=${calls.join(",")}`);
    const masked = await f.snapshot();
    assert.deepEqual(masked.modeBasis, basis(original));
    assert.ok(masked.islands.every(({ id }) => id !== f.i));
    assert.ok(masked.topics.every(({ id }) => ![f.t1, f.t2].includes(id)));
    assert.equal((await f.read(async tx => (await f.placement.members(tx, f.scope, f.i, page)).topic)).title, null);
    await f.removeFact(factId);
    assert.deepEqual(await f.snapshot(), { ...original, indexRevision: masked.indexRevision });
    assert.deepEqual(await f.rows(), before);
  });
  await t.test("two genuinely triggered full regroups repair clear islands and preserve frozen rows", async t => {
    const f = await regroupFixture(pool, source, "regroup-clear-repair");
    const original = (await f.snapshot()).islands.find(({ id }) => id === f.i);
    const { factId } = await f.forget(maskedContact, true);
    const ids = [f.i, f.t1, f.t2, f.m1.memoryId];
    const before = frozenRows(await f.rows(), ids);
    for (const name of ["First", "Second"]) {
      const repair = await retiredIsland(f, name);
      const snapshot = await f.snapshot();
      const replacement = name + " mended room";
      const attempt = engine(f, ({ input }) => {
        const evidence = input.topics.find(({ title }) => title === repair.title).id;
        return { islands: input.islands.map(island => ({
          i: island.id, n: island.topicIds.includes(evidence) ? replacement : island.title ?? "Kiln upkeep",
          t: island.topicIds, h: island.topicIds.slice(0, 1),
        })) };
      });
      const expected = { mode: "full", islands: snapshot.islands.map(island => ({
        keepId: island.id, title: island.id === repair.island ? replacement : island.title,
        topicIds: island.topicIds, nameFrom: island.topicIds.slice(0, 1),
      })) };
      const result = await attempt.run();
      t.diagnostic(`${name} genuine full model_calls=${attempt.requests.length}`);
      assert.equal(attempt.requests.length, 1);
      assert.deepEqual(result, { ...full, ...countsFrom(snapshot, expected) });
      assert.equal(result.islandsRenamed, 1);
      const after = await f.rows();
      assert.deepEqual(frozenRows(after, ids), before);
      assert.ok(after.topic_title_sources.filter(({ row }) => row.topic_id === repair.island)
        .every(({ row }) => row.memory_id !== f.m1.memoryId));
      // No written title binds the masked-only memory; only the frozen island keeps its stored binding.
      assert.ok(after.topic_title_sources.every(({ row }) => row.memory_id !== f.m1.memoryId || row.topic_id === f.i));
      assert.equal((await f.read(async tx => (await f.placement.members(tx, f.scope, f.i, page)).topic)).title, null);
      assert.equal((await f.snapshot()).islands.find(({ id }) => id === repair.island).title, name + " mended room");
    }
    await f.removeFact(factId);
    assert.deepEqual((await f.snapshot()).islands.find(({ id }) => id === f.i), original);
  });
});

async function hiddenIsland(f, title = "Workshop", multiple = false) {
  const [child, island] = await f.topic(title + " notes", [], title);
  await f.contactSource(island, child, multiple);
  return { child, island };
}

test("Postgres regroup projects the original structure and preserves protected components", {
  ...migrationDbTest, timeout: 240_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);

  await t.test("the last masked island stays idle but a new unparented topic still joins", async t => {
    const f = await regroupFixture(pool, source, "last-island", false);
    const { island, child } = await hiddenIsland(f);
    await f.topic("Glaze mixing", []);
    await f.topic("Glaze testing", []);
    const original = await f.snapshot();
    await f.forget(maskedContact, true);
    const before = await f.rows();
    const calls = [];
    for (let round = 0; round < 3; round++) {
      const attempt = engine(f, empty, { store: f.openPlacement() });
      assert.deepEqual(await attempt.run(), idle);
      calls.push(attempt.requests.length);
      assert.deepEqual(await f.rows(), before);
    }
    t.diagnostic(`rebuilt_store_model_calls=${calls.join(",")}`);
    const masked = await f.snapshot();
    assert.deepEqual(masked.islands, []);
    assert.deepEqual(masked.modeBasis, basis(original));
    const [fresh] = await f.topic("Fresh glaze firing", []);
    const plan = { mode: "join", assignments: [], newIsland: { title: "Glaze work", topicIds: [fresh], nameFrom: [fresh] } };
    const expected = countsFrom(await f.snapshot(), plan);
    const joined = engine(f, ({ input }) => {
      assert.deepEqual(input.topics.map(({ title }) => title), ["Fresh glaze firing"]);
      assert.deepEqual(input.islands, []);
      const ids = input.topics.map(({ id }) => id);
      return { assignments: [], newIsland: { n: "Glaze work", t: ids, h: ids } };
    }, { newTopicIds: [fresh] });
    assert.deepEqual(await joined.run(), { status: "applied", mode: "join", ...expected });
    assert.deepEqual(expected, { ...noChanges, topicsChanged: 1, islandsCreated: 1 });
    assert.equal(joined.requests.length, 1);
    assert.deepEqual(frozenRows(await f.rows(), [island, child]), frozenRows(before, [island, child]));
  });

  await t.test("masking the first of nine protected islands cannot activate the overflow repair", async t => {
    const f = await regroupFixture(pool, source, "protected-overflow", false);
    const entries = [];
    for (let i = 0; i < 9; i++) entries.push(await f.topic("Original name " + i, [], "Island " + i));
    entries.sort((a, b) => a[1] < b[1] ? -1 : 1);
    for (const [index, [id, island]] of entries.entries()) {
      await f.topic("Withheld child " + index, [island]);
      await f.forget("Notes on Withheld child " + index, false);
      if (index === 0) await f.contactSource(island, id);
      if (index === 8) {
        const leaf = (await f.snapshot()).topics.find(topic => topic.id === id);
        await f.forget("Notes on " + leaf.title, false);
      }
    }
    const original = await f.snapshot();
    assert.deepEqual(original.islands.map(({ title }) => title === null), [...Array(8).fill(false), true]);
    assert.equal(regroupMode(original), "idle");
    const { factId } = await f.forget(maskedContact, true);
    const before = await f.rows();
    const masked = await f.snapshot();
    const run = engine(f, empty, { store: f.openPlacement() });
    assert.deepEqual(await run.run(), idle);
    assert.equal(run.requests.length, 0);
    assert.deepEqual(await f.rows(), before);
    assert.equal(masked.islands.length, 8);
    assert.deepEqual(masked.modeBasis, basis(original));
    await f.removeFact(factId);
    assert.deepEqual(await f.snapshot(), { ...original, indexRevision: masked.indexRevision });
    t.diagnostic("overflow_model_calls=0");
  });

  await t.test("one masked title source freezes an island with several sources", async () => {
    const f = await regroupFixture(pool, source, "multiple-sources", false);
    const { island, child } = await hiddenIsland(f, "Mixed evidence", true);
    const original = await f.snapshot();
    assert.equal(original.islands[0].titleSources.length, 2);
    const { factId } = await f.forget(maskedContact, true);
    const before = await f.rows();
    const masked = await f.snapshot();
    assert.deepEqual(masked.islands, []);
    assert.deepEqual(masked.modeBasis, basis(original));
    assert.ok(masked.topics.every(({ id }) => id !== child));
    assert.equal((await f.read(async tx => (await f.placement.members(tx, f.scope, island, page)).topic)).title, null);
    await f.removeFact(factId);
    assert.deepEqual(await f.snapshot(), { ...original, indexRevision: masked.indexRevision });
    assert.deepEqual(await f.rows(), before);
  });

  await t.test("an unavailable title source freezes its island and the island it shares a child with", async t => {
    const f = await regroupFixture(pool, source, "unavailable-title", false);
    const { island, child } = await hiddenIsland(f);
    const [furnace, second] = await f.topic("Furnace notes", [], "Furnace room");
    const [shared] = await f.topic("Shared equipment", [island, second]);
    const original = await f.snapshot();
    assert.equal(Object.hasOwn(original, "modeBasis"), false);
    assert.equal(regroupMode(original), "idle");
    // A marked fact under a key the owner cannot load leaves the masked comparison unavailable.
    const unknown = await userFingerprintKey(randomUUID(), f.scope.owner, coreFingerprintLabels);
    const suppressions = createPostgresSuppressionStore(f.options);
    const fact = { ...f.scope, actionId: "unknown-title-key", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await coreDigest(maskedContact, unknown), await coreDigest("Another spelling.")],
        keyId: unknown.id, maskedSpans: 1 } };
    const { factId } = await f.write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
    const before = await f.rows();
    for (let round = 0; round < 3; round++) {
      const attempt = engine(f, empty, { store: f.openPlacement() });
      assert.deepEqual(await attempt.run(), idle);
      assert.equal(attempt.requests.length, 0);
      assert.deepEqual(await f.rows(), before);
    }
    t.diagnostic("unavailable_title_model_calls=0,0,0");
    const masked = await f.snapshot();
    assert.deepEqual(masked.islands, []);
    assert.deepEqual(masked.topics, []);
    assert.deepEqual(masked.modeBasis, basis(original));
    assert.deepEqual(masked.modeBasis.topics.map(({ id }) => id).sort(), [child, furnace, shared].sort());
    const titleOf = async id => (await f.read(tx => f.placement.catalog(tx, f.scope, page))).items
      .find(row => row.id === id).title;
    assert.equal(await titleOf(island), null);
    assert.equal(await titleOf(second), "Furnace room");
    await f.removeFact(factId);
    assert.deepEqual(await f.snapshot(), { ...original, indexRevision: masked.indexRevision });
    assert.equal(await titleOf(island), "Workshop");
    assert.deepEqual(await f.rows(), before);
  });

  await t.test("the basis is confined to the same owner and personal namespace", async () => {
    const f = await regroupFixture(pool, source, "basis-local", false);
    const other = await regroupFixture(pool, source, "basis-other", false);
    const local = await hiddenIsland(f, "Local room");
    const foreign = await hiddenIsland(other, "Foreign room");
    await f.forget(maskedContact, true);
    await other.forget(maskedContact, true);
    const queries = [];
    let connections = 0;
    const traced = createPostgresUnitOfWork({
      async connect() {
        connections++;
        const connection = await source.connect();
        return { ...connection, query(sql, args) {
          queries.push(sql);
          return connection.query(sql, args);
        } };
      },
    });
    const { modeBasis } = await traced.run(f.scope.owner, { readOnly: true }, tx => f.placement.regroupSnapshot(tx, f.scope));
    assert.equal(connections, 1);
    assert.equal(queries[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const originalRead = queries.findIndex(sql => sql.includes("AS original_title"));
    assert.ok(originalRead > 0 && queries.indexOf("COMMIT") > originalRead);
    assert.deepEqual(modeBasis.islands, [{ id: local.island, named: true }]);
    assert.deepEqual(modeBasis.topics.map(({ id }) => id), [local.child]);
    assert.ok(![foreign.island, foreign.child].some(id => JSON.stringify(modeBasis).includes(id)));
    await assert.rejects(() => f.read(tx => f.placement.regroupSnapshot(tx, { ...f.scope, namespace: "other" })),
      { code: "capability_unavailable" });
    await assert.rejects(() => f.read(tx => f.placement.regroupSnapshot(tx, other.scope)), { code: "internal_error" });
  });
});

async function authoredCard(f, body, topicId, addresses = [f.address]) {
  const card = { id: randomUUID(), scope: f.scope, origin: "manual", title: "Authored glaze notes", body,
    contentHash: "sha256:" + await sha256Hex(body), date: null, sourceMessage: null, sourceMemories: [],
    sentences: addresses.map((source, index) => ({ start: 5 * index, end: 5 * index + 4, source })), stale: [] };
  assert.equal((await f.write(tx => f.documentCards.put(tx, f.scope, card, { model: "fixture", vector }))).status, "inserted");
  const { indexRevision } = await f.snapshot();
  const result = await f.write(tx => f.placement.applyCardPlacement(tx, f.scope, { indexRevision,
    cards: [{ cardId: card.id, contentHash: card.contentHash }] },
  { items: [{ cardId: card.id, parentIds: [topicId] }] }));
  assert.deepEqual(result.placed, [{ cardId: card.id, topicIds: [topicId] }]);
  return card;
}

test("Postgres regroup counts masked-only authored cards only when visible on original evidence", {
  ...migrationDbTest, timeout: 120_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  for (const originalVisible of [false, true]) {
    await t.test(`a masked-only card with ${originalVisible ? "visible" : "uncertain"} original evidence`, async () => {
      const f = await regroupFixture(pool, source, `masked-card-original-${originalVisible}`, false);
      const [, firstIsland] = await f.topic("Kiln maintenance", [], "Kiln room");
      const [, secondIsland] = await f.topic("Glaze mixing", [], "Glaze room");
      const [child] = await f.topic("Shared card topic", [firstIsland, secondIsland]);
      const [firstClear, , draftMemory] = await f.topic("Shelf inventory", []);
      const [secondClear] = await f.topic("Clay suppliers", []);
      await pool.query("DELETE FROM memory_topics WHERE user_id = $1 AND topic_id = $2", [f.scope.owner, child]);
      const draftText = "Draft notes about the shelves.";
      const draft = await f.archiveReceipt(draftText, "mcp-save:draft");
      const card = await authoredCard(f, "An authored glaze inventory.", child, [f.address, draft]);

      // Explicit-save provenance makes the reader look under MCP for the physical Raw copy.
      // With only the alternate copy, this binding is unresolved while the contact binding can still be checked.
      await pool.query("UPDATE memories SET source_client = $3, source_session_id = $4 WHERE user_id = $1 AND id = $2",
        [f.scope.owner, draftMemory.memoryId, draft.client, draft.sessionId]);
      if (originalVisible) await f.archiveReceipt(draftText, draft.sessionId, "mcp");
      const original = await f.snapshot();
      const expectedMembers = Number(originalVisible);
      assert.equal(original.topics.find(({ id }) => id === child).members, expectedMembers);
      assert.equal(regroupMode(original), "idle");

      await f.forget(maskedContact, true);
      // Check both parts of the verdict before testing how regroup uses them.
      const reader = createCardVisibility(f.options)((...args) => pool.query(...args), f.scope);
      const evidence = await reader.input(card, false);
      assert.equal(evidence.sourceWithheld, originalVisible ? false : null);
      const verdict = await reader.check(evidence);
      assert.deepEqual([verdict.visible, verdict.reason, verdict.disposition],
        [false, originalVisible ? "source_withheld" : "uncertain", "masked-only"]);

      const masked = await f.snapshot();
      assert.deepEqual(masked.islands, []);
      assert.deepEqual(masked.topics.map(({ id }) => id).sort(), [firstClear, secondClear].sort());
      assert.equal(masked.modeBasis.topics.find(({ id }) => id === child).members, expectedMembers,
        "the original member count must follow original card visibility");
      assert.deepEqual(masked.modeBasis, basis(original));
      const { modeBasis, ...maskedLane } = masked;
      assert.equal(regroupMode(maskedLane), "full");
      assert.equal(regroupMode(masked), "idle");

      const before = await f.rows();
      const attempt = engine(f, empty);
      assert.deepEqual(await attempt.run(), idle);
      assert.deepEqual(attempt.requests, []);
      assert.deepEqual(await f.rows(), before);
    });
  }
});

test("Postgres regroup protects filed authored cards and follows stored parent edges to a fixpoint", {
  ...migrationDbTest, timeout: 240_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  for (const unavailable of [false, true]) {
    await t.test(`a sole authored card survives genuine full regroup when ${unavailable ? "unavailable" : "masked-only"}`, async () => {
      const f = await regroupFixture(pool, source, `protected-card-${unavailable}`, false);
      const [child, island] = await f.topic("Card map", [], "Card island");
      await pool.query("DELETE FROM memory_topics WHERE user_id = $1 AND topic_id = $2", [f.scope.owner, child]);
      const card = await authoredCard(f, "An authored glaze inventory.", child);
      // Give the unavailable fixture a retained-key mismatch for the Raw binding only.
      // The unrelated title sources have no Raw receipts to mask.
      let factId;
      if (unavailable) {
        const unknown = await userFingerprintKey(randomUUID(), f.scope.owner, coreFingerprintLabels);
        const suppressions = createPostgresSuppressionStore(f.options);
        const fact = { ...f.scope, actionId: "unknown-key", origin: "forget", kind: "text", mode: "exact",
          text: { digests: [await coreDigest(maskedContact, unknown), await coreDigest("Another spelling.")],
            keyId: unknown.id, maskedSpans: 1 } };
        ({ factId } = await f.write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact)))));
      } else ({ factId } = await f.forget(maskedContact, true));
      const [input] = await f.read(tx => f.documentCards.visibilityInputs(tx, f.scope,
        [{ type: "card", id: card.id, namespace: null }], { requireRaw: false }));
      assert.equal(await input.sourceDisposition(), unavailable ? "unavailable" : "masked-only");
      const repair = await retiredIsland(f, "Clear");
      const before = await f.rows();
      const attempt = engine(f, ({ input }) => ({ islands: input.islands.map(island => ({
        i: island.id, n: "Clear repaired", t: island.topicIds, h: island.topicIds.slice(0, 1),
      })) }));
      assert.deepEqual(await attempt.run(), { ...full, islandsRenamed: 1 });
      assert.equal(attempt.requests.length, 1);
      assert.ok(attempt.requests.every(request => !request.includes("Card map")));
      assert.deepEqual(frozenRows(await f.rows(), [child, island, card.id]), frozenRows(before, [child, island, card.id]));
      assert.equal((await f.snapshot()).islands.find(({ id }) => id === repair.island).title, "Clear repaired");
      await f.removeFact(factId);
      const restored = await f.snapshot();
      assert.equal(restored.islands.find(({ id }) => id === island).title, "Card island");
      assert.deepEqual(restored.topics.find(({ id }) => id === child).parentIds, [island]);
      assert.equal(restored.topics.find(({ id }) => id === child).members, 1);
      assert.deepEqual((await f.read(tx => f.documentCards.get(tx, f.scope, card.id))).body, card.body);
    });
  }

  await t.test("a masked card closes over an originally unnamed island and all its stored parents", async t => {
    const f = await regroupFixture(pool, source, "card-closure", false);
    const retired = await retiredIsland(f, "Original forget");
    const [other, island] = await f.topic("Visible empty sibling", [], "Other room");
    const [leaf] = await f.topic("Bridge child", [], "Bridge room");
    await pool.query("DELETE FROM memory_topics WHERE user_id = $1 AND topic_id = ANY($2::text[])",
      [f.scope.owner, [retired.child, other]]);
    // The new relation connects the protected card's parent to a second island through a different child.
    await pool.query("INSERT INTO topic_edges (user_id, parent_id, child_id) VALUES ($1, $2, $3)",
      [f.scope.owner, retired.island, leaf]);
    const card = await authoredCard(f, "Authored repair evidence.", retired.child);
    const hiddenCard = await authoredCard(f, "An originally forgotten card.", retired.child);
    await f.forget(hiddenCard.body, false);
    const original = await f.snapshot();
    assert.equal(regroupMode(original), "full");
    assert.equal(original.islands.find(({ id }) => id === retired.island).title, null);
    assert.equal(original.topics.find(({ id }) => id === retired.child).members, 1);
    assert.equal(Object.hasOwn(original, "modeBasis"), false);
    const { factId } = await f.forget(maskedContact, true);
    const before = await f.rows();
    for (let round = 0; round < 3; round++) {
      const attempt = engine(f, empty, { store: f.openPlacement() });
      assert.deepEqual(await attempt.run(), idle);
      assert.equal(attempt.requests.length, 0);
      assert.deepEqual(await f.rows(), before);
    }
    t.diagnostic("original_full_masked_idle_model_calls=0,0,0");
    const masked = await f.snapshot();
    assert.deepEqual(masked.islands.map(({ id }) => id), [island]);
    assert.deepEqual(masked.topics.map(({ id }) => id), [other]);
    assert.deepEqual(masked.modeBasis, basis(original));
    assert.equal(masked.modeBasis.topics.find(({ id }) => id === retired.child).members, 1);
    assert.ok(before.card_topics.some(({ row }) => row.card_id === card.id));
    await f.removeFact(factId);
    const attempt = engine(f, ({ input }) => ({ islands: input.islands.map(island => ({
      i: island.id, n: island.title ?? "Repaired room", t: island.topicIds, h: island.topicIds.slice(0, 1),
    })) }));
    assert.equal((await attempt.run()).status, "applied");
    assert.equal(attempt.requests.length, 1);
    assert.equal((await f.snapshot()).islands.find(({ id }) => id === retired.island).title, "Repaired room");
  });

  await t.test("an originally idle unnamed island keeps its empty sibling island when a masked card omits its child", async t => {
    const f = await regroupFixture(pool, source, "card-closure-idle", false);
    const [child, island] = await f.topic("Blank child", [], "Blank room");
    const [other, otherIsland] = await f.topic("Visible empty sibling", [], "Other room");
    await pool.query("DELETE FROM memory_topics WHERE user_id = $1 AND topic_id = $2", [f.scope.owner, other]);
    const card = await authoredCard(f, "Authored kiln repair notes.", child);
    // An original forget of their shared title source leaves both the island and its child unnamed.
    await f.forget("Notes on Blank child", false);
    const original = await f.snapshot();
    assert.equal(Object.hasOwn(original, "modeBasis"), false);
    assert.equal(original.islands.find(({ id }) => id === island).title, null);
    assert.deepEqual(original.topics.filter(({ id }) => [child, other].includes(id)).map(({ id, title, members }) =>
      [id, title === null, members]).sort(), [[child, true, 1], [other, false, 0]].sort());
    assert.equal(regroupMode(original), "idle");
    // Omitting only the child would leave the unnamed island repairable.
    const unclosed = { ...original, topics: original.topics.filter(({ id }) => id !== child),
      islands: original.islands.map(row => ({ ...row, topicIds: row.topicIds.filter(id => id !== child) })) };
    assert.equal(regroupMode(unclosed), "full");
    const { factId } = await f.forget(maskedContact, true);
    const before = await f.rows();
    for (let round = 0; round < 3; round++) {
      const attempt = engine(f, empty, { store: f.openPlacement() });
      assert.deepEqual(await attempt.run(), idle);
      assert.equal(attempt.requests.length, 0);
      assert.deepEqual(await f.rows(), before);
    }
    t.diagnostic("originally_idle_closure_model_calls=0,0,0");
    const masked = await f.snapshot();
    assert.deepEqual(masked.islands.map(({ id }) => id), [otherIsland]);
    assert.deepEqual(masked.topics.map(({ id }) => id), [other]);
    assert.deepEqual(masked.modeBasis, basis(original));
    assert.ok(before.card_topics.some(({ row }) => row.card_id === card.id && row.topic_id === child));
    await f.removeFact(factId);
    assert.deepEqual(await f.snapshot(), { ...original, indexRevision: masked.indexRevision });
    assert.deepEqual(await f.rows(), before);
  });
});

const conflict = mode => ({ status: "failed", mode, error: { code: "moc_title_conflict", retryable: false } });

function newModelIsland({ input }, title, mode, rename = false) {
  const selected = mode === "full" && !rename ? input.topics.find(topic => topic.title === "Independent evidence") : input.topics[0];
  const ids = [selected.id];
  const group = { n: title, t: ids, h: ids };
  if (mode === "join") return { assignments: [], newIsland: group };
  return { islands: [{ i: rename ? input.islands.find(({ title }) => title === null).id : null, ...group }] };
}

async function threeRounds(f, respond, fresh, rebuild) {
  const outcomes = [];
  const calls = [];
  const diagnostics = [];
  for (let round = 0; round < 3; round++) {
    const run = engine(f, respond, {
      store: rebuild ? f.openPlacement() : f.placement,
      // Only the tick that created the topic passes its ID to join.
      newTopicIds: round === 0 && fresh ? [fresh] : [],
      diagnostics,
    });
    outcomes.push(await run.run());
    calls.push(run.requests);
  }
  return { outcomes, calls, diagnostics };
}

test("Postgres regroup enforces hidden title keys and the stored island cap", {
  ...migrationDbTest, timeout: 300_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  for (const kind of ["full create", "join create", "full rename"]) {
    await t.test(`a hidden title collision aborts ${kind} without a write or shell`, async t => {
      const f = await regroupFixture(pool, source, "collision-" + kind.replace(" ", "-"), false);
      const { island, child } = await hiddenIsland(f);
      const mode = kind.startsWith("join") ? "join" : "full";
      let fresh;
      if (mode === "join") {
        await f.topic("Existing evidence", [], "Existing room");
        [fresh] = await f.topic("Fresh evidence", []);
      } else {
        await retiredIsland(f, "Retired");
        await f.topic("Independent evidence", []);
      }
      await f.forget(maskedContact, true);
      const before = await f.rows();
      const respond = request => newModelIsland(request, "workshop", mode, kind.endsWith("rename"));
      for (const rebuild of [false, true]) {
        const { outcomes, calls, diagnostics } = await threeRounds(f, respond, fresh, rebuild);
        const repeated = rebuild && mode === "full" ? conflict(mode) : idle;
        t.diagnostic(`collision=${outcomes[0].error?.code} rebuilt=${rebuild} model_calls=${calls.map(list => list.length).join(",")}`);
        assert.deepEqual(outcomes, [conflict(mode), repeated, repeated]);
        assert.ok(calls.every(list => list.length <= 1));
        assert.equal(calls.flat().length, rebuild && mode === "full" ? 3 : 1);
        assert.ok(!JSON.stringify([outcomes, calls, diagnostics]).includes(island));
        assert.ok(!JSON.stringify([outcomes, calls, diagnostics]).includes(child));
        assert.deepEqual(await f.rows(), before);
      }
    });
  }

  for (const mode of ["full", "join"]) {
    await t.test(`six visible islands produce the same ${mode} request with or without a hidden island`, async () => {
      const f = await regroupFixture(pool, source, "equal-request-" + mode, false);
      if (mode === "full") await retiredIsland(f, "Retired");
      for (let i = mode === "full" ? 1 : 0; i < 6; i++) await f.topic("Visible evidence " + i, [], "Room " + i);
      const [fresh] = await f.topic("Fresh evidence", []);
      const request = () => engine(f, empty, {
        store: { ...f.openPlacement(), async applyRegroup() { return noChanges; } },
        newTopicIds: mode === "join" ? [fresh] : [],
      });
      const control = request();
      assert.equal((await control.run()).mode, mode);
      const { island, child } = await hiddenIsland(f);
      await f.forget(maskedContact, true);
      const before = await f.rows();
      const marked = request();
      assert.equal((await marked.run()).mode, mode);
      assert.equal(marked.requests.length, 1);
      assert.deepEqual(marked.requests, control.requests);
      assert.ok(marked.requests.every(bytes => !bytes.includes(island) && !bytes.includes(child)));
      const snapshot = await f.snapshot();
      assert.equal(snapshot.islands.length, 6);
      assert.equal(snapshot.modeBasis.islands.length, 7);
      assert.deepEqual(await f.rows(), before);
    });
  }

  await t.test("seven visible islands advertise one join slot while the eighth stored island blocks the proposal", async t => {
    const f = await regroupFixture(pool, source, "join-stored-cap", false);
    for (let i = 0; i < 7; i++) await f.topic("Evidence " + i, [], "Room " + i);
    const [fresh] = await f.topic("Fresh evidence", []);
    const control = engine(f, empty, { store: f.openPlacement(), newTopicIds: [fresh] });
    await control.run();
    const { island } = await hiddenIsland(f);
    await f.forget(maskedContact, true);
    const before = await f.rows();
    const respond = request => {
      assert.equal(request.input.newIslands, 1);
      return newModelIsland(request, "Over the stored cap", "join");
    };
    for (const rebuild of [false, true]) {
      const { outcomes, calls, diagnostics } = await threeRounds(f, respond, fresh, rebuild);
      t.diagnostic(`stored_cap_rebuilt=${rebuild} model_calls=${calls.map(list => list.length).join(",")}`);
      assert.deepEqual(outcomes, [
        { status: "failed", mode: "join", error: { code: "invalid_model_output", retryable: false } }, idle, idle,
      ]);
      assert.deepEqual(calls.flat(), control.requests);
      assert.ok(!JSON.stringify([diagnostics, outcomes, calls]).includes(island));
      assert.deepEqual(await f.rows(), before);
    }
  });

  await t.test("full planning fits eight proposed groups into the stored cap without creating shells", async () => {
    const f = await regroupFixture(pool, source, "full-stored-cap", false);
    const { child, island } = await hiddenIsland(f);
    await retiredIsland(f, "Retired");
    for (let i = 1; i < 6; i++) await f.topic("Evidence " + i, [], "Room " + i);
    await f.topic("First new subject", []);
    await f.topic("Second new subject", []);
    await f.forget(maskedContact, true);
    const before = await f.rows();
    const attempt = engine(f, ({ input }) => {
      assert.equal(input.islands.length, 6);
      const groups = input.islands.map(row => ({
        i: row.id, n: row.title ?? "Renamed room", t: row.topicIds, h: row.topicIds.slice(0, 1),
      }));
      for (const title of ["First new subject", "Second new subject"]) {
        const { id } = input.topics.find(topic => topic.title === title);
        groups.push({ i: null, n: title + " room", t: [id], h: [id] });
      }
      return { islands: groups };
    });
    assert.deepEqual(await attempt.run(), { ...full, topicsChanged: 2, islandsCreated: 1, islandsRenamed: 1 });
    const after = await f.rows();
    const islands = after.topics.filter(({ row }) => row.level === 2);
    assert.equal(islands.length, 8);
    assert.ok(islands.every(({ row }) => after.topic_edges.some(({ row: edge }) => edge.parent_id === row.id)));
    assert.ok(islands.some(({ row }) => row.title === "First new subject room"));
    assert.ok(islands.every(({ row }) => row.title !== "Second new subject room"));
    assert.deepEqual(frozenRows(after, [child, island]), frozenRows(before, [child, island]));
  });

  await t.test("the same masked map has identical stalled keys and stored state across different bases", async t => {
    const f = await regroupFixture(pool, source, "basis-stall-key", false);
    const { child, island } = await hiddenIsland(f);
    await retiredIsland(f, "Retired");
    await f.topic("Independent evidence", []);
    await f.forget(maskedContact, true);
    const projected = await f.snapshot();
    const expected = JSON.stringify([projected.topics, projected.islands]);
    const hashed = [];
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    t.mock.method(crypto.subtle, "digest", async (algorithm, bytes) => {
      const text = new TextDecoder().decode(bytes);
      const hash = await digest(algorithm, bytes);
      if (text === expected) hashed.push(Buffer.from(hash).toString("hex"));
      return hash;
    });
    const before = JSON.stringify(await f.rows());
    const vary = current => ({ ...current, modeBasis: {
      ...current.modeBasis,
      topics: current.modeBasis.topics.map(topic => topic.id === child ? { ...topic, members: topic.members + 1 } : topic),
    } });
    const response = request => newModelIsland(request, "workshop", "full");
    const diagnostics = [];
    const first = engine(f, response, { diagnostics });
    const otherDiagnostics = [];
    const second = engine(f, response, { project: vary, diagnostics: otherDiagnostics });
    assert.deepEqual(await first.run(), conflict("full"));
    assert.equal(JSON.stringify(await f.rows()), before);
    assert.deepEqual(await second.run(), conflict("full"));
    assert.equal(JSON.stringify(await f.rows()), before);
    assert.equal(hashed.length, 2);
    assert.equal(hashed[0], hashed[1]);
    assert.deepEqual(first.requests, second.requests);
    assert.deepEqual(diagnostics, otherDiagnostics);
    assert.ok(!JSON.stringify([first.requests, diagnostics]).includes(island));
    // Replacing the original structure with the masked one omits the basis; the mode stays full.
    const strip = ({ modeBasis, ...current }) => current;
    assert.equal(regroupMode(strip(projected)), regroupMode(projected));
    const strippedDiagnostics = [];
    const third = engine(f, response, { project: strip, diagnostics: strippedDiagnostics });
    assert.deepEqual(await third.run(), conflict("full"));
    assert.equal(JSON.stringify(await f.rows()), before);
    assert.equal(hashed.length, 3);
    assert.equal(hashed[2], hashed[0]);
    assert.deepEqual(third.requests, first.requests);
    assert.deepEqual(strippedDiagnostics, diagnostics);
    assert.deepEqual(await first.run(), idle);
    assert.deepEqual(await second.run(), idle);
    assert.deepEqual(await third.run(), idle);
    assert.equal(first.requests.length, 1);
    assert.equal(second.requests.length, 1);
    assert.equal(third.requests.length, 1);
  });
});

test("Postgres seeded stored maps have no masking-only mode escalation", {
  ...migrationDbTest, timeout: 240_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  const seed = 0xa6e82b17;
  let state = seed;
  const next = limit => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
  const seen = { idle: 0, join: 0, full: 0 };
  const flips = { idleToJoin: 0, idleToFull: 0, joinToFull: 0 };
  const users = 36;
  for (let i = 0; i < users; i++) {
    const f = await regroupFixture(pool, source, "seeded-map-" + i, false);
    const { island } = await hiddenIsland(f);
    await f.topic("Independent", [], "Independent room");
    if (next(3) === 0) await retiredIsland(f, "Retired");
    if (next(2)) await f.topic("Linked evidence", [island]);
    if (next(2)) await f.topic("Detached evidence", []);
    const [fresh] = await f.topic("Fresh subject", []);
    const newTopicIds = next(2) ? [fresh] : [];
    const original = regroupMode(await f.snapshot(), new Set(newTopicIds));
    seen[original]++;
    await f.forget(maskedContact, true);
    const before = await f.rows();
    const masked = regroupMode(await f.snapshot(), new Set(newTopicIds));
    if (original === "idle" && masked === "join") flips.idleToJoin++;
    if (original === "idle" && masked === "full") flips.idleToFull++;
    if (original === "join" && masked === "full") flips.joinToFull++;
    if (original === "idle" && masked === "idle") {
      const attempt = engine(f, empty, { newTopicIds });
      assert.deepEqual(await attempt.run(), idle);
      assert.equal(attempt.requests.length, 0);
    }
    assert.deepEqual(await f.rows(), before, "owner " + i);
  }
  assert.ok(Object.values(seen).every(Boolean));
  t.diagnostic(JSON.stringify({ seed, users, seen, flips }));
  assert.deepEqual(flips, { idleToJoin: 0, idleToFull: 0, joinToFull: 0 });
});
