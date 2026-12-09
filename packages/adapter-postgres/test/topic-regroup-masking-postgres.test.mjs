import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { regroupTopics } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { bindTopicRegroupProposal } from "../../core/src/topics/regroup-plan.mjs";
import {
  createPostgresMemoryStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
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
        assert.deepEqual(projected(snapshot), topics.map((topic, index) =>
          titles[index] === null ? { ...topic, title: null, titleSources: [] } : topic));
        assert.deepEqual(titlesIn(await read(tx => store.catalog(tx, scope, page))), titles);
        assert.deepEqual(titlesIn(await read(tx => store.list(tx, scope, page))), titles);
        const headers = await Promise.all(topics.map(({ id }) =>
          read(async tx => (await store.members(tx, scope, id, page)).topic)));
        assert.deepEqual(headers.map(({ title }) => title), titles);
        const annotations = await read(tx => store.forMemories(tx, scope, topics.map(topic => topic.titleSources[0].memoryId)));
        assert.deepEqual(annotations.map(({ topics: [topic] }) => topic.title), titles);
      }
    });
  }
});

const maskedContact = "The kiln contact is [REDACTED].";
const originalContact = variants[0][1];

async function regroupFixture(pool, source, owner) {
  const scope = { owner, namespace: null };
  const key = await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => [key] };
  const uow = createPostgresUnitOfWork(source);
  const memories = createPostgresMemoryStore(options);
  const placement = createPostgresTopicStore(options);
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts(options);
  const read = fn => uow.run(owner, { readOnly: true }, fn);
  const write = fn => uow.run(owner, { pauseLock: true }, fn);
  const snapshot = () => read(tx => placement.regroupSnapshot(tx, scope));
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  const address = { client: "fixture", sessionId: "kiln", messageId: "contact" };
  await write(tx => raw.archive(tx, {
    scope, client: address.client, sessionId: address.sessionId, eventId: "receipt", payloadDigest: "a".repeat(64),
  }, [{ id: address.messageId, role: "user", content: originalContact, occurredAtMs: 1 }]));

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
    const { createdTopics } = await file("Notes on " + title, { parentIds: [], newL1: { title, parentL2Ids, newL2Title } });
    return [createdTopics.find(topic => topic.level === "L1").id, createdTopics.find(topic => topic.level === "L2")?.id];
  }

  const [t1, i] = await topic("Kiln maintenance", [], "Kiln upkeep");
  const [t2] = await topic("Firing schedule", [i]);
  const [t3, j] = await topic("Glaze mixing", [], "Glaze recipes");
  const m1 = await file(originalContact, { parentIds: [t2] }, [{ ...address, role: "user", occurredAtMs: 1 }]);
  const m2 = await file("The glaze recipe uses feldspar.", { parentIds: [t3] });
  // Give the islands independent provenance. The three leaf titles remain visible to the model.
  for (const [id, memory] of [[i, m1], [j, m2]]) {
    await pool.query("UPDATE topic_title_sources SET memory_id = $3, memory_revision = $4 WHERE user_id = $1 AND topic_id = $2",
      [owner, id, memory.memoryId, memory.revision]);
  }
  const proposal = { mode: "full", islands: [
    { keepId: i, title: "Kiln care", topicIds: [t1], nameFrom: [t1] },
    { keepId: null, title: "Kiln firing work", topicIds: [t2], nameFrom: [t2] },
    { keepId: j, title: "Glaze recipes", topicIds: [t3], nameFrom: [t3] },
  ] };
  async function forget(spelling, marked) {
    const fact = { ...scope, actionId: "fixture-forget", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await coreDigest(spelling), await coreDigest(spelling, key)], ...(marked && { maskedSpans: 1 }) } };
    return write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
  }
  const rows = async () => Object.fromEntries(await Promise.all([
    "topics", "topic_edges", "topic_title_sources", "memory_topics", "memory_placements", "topic_index_state",
  ].map(async table => [table, (await pool.query(
    `SELECT to_jsonb(t) AS row, t.xmin::text AS xmin, t.ctid::text AS ctid FROM ${table} t
      WHERE user_id = $1 ORDER BY to_jsonb(t)::text`, [owner])).rows])));
  const apply = (changes = proposal) => write(async tx => {
    const observed = await placement.regroupSnapshot(tx, scope);
    return placement.applyRegroup(tx, scope, observed.indexRevision, bindTopicRegroupProposal(observed, changes));
  });
  return { i, j, t1, t2, t3, m1, proposal, forget, snapshot, rows, apply, uow, scope, placement, memories,
    openPlacement: () => createPostgresTopicStore(options) };
}

test("Postgres full regroup keeps islands and assignments hidden only by masking", {
  ...migrationDbTest, timeout: 180_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  await t.test("the same proposal still splits an unmarked island", async () => {
    const f = await regroupFixture(pool, source, "regroup-unmarked");
    assert.deepEqual(await f.apply(), { topicsChanged: 1, islandsCreated: 1, islandsRenamed: 1, islandsDeleted: 0 });
    const { islands } = await f.snapshot();
    assert.deepEqual(islands.find(({ id }) => id === f.i).topicIds, [f.t1]);
    assert.ok(islands.find(({ title, topicIds }) => title === "Kiln firing work" && topicIds[0] === f.t2));
    assert.equal(islands.find(({ id }) => id === f.i).title, "Kiln care");
  });
  await t.test("the same proposal still renames after an original-spelling forget", async () => {
    const f = await regroupFixture(pool, source, "regroup-original");
    await f.forget(originalContact, false);
    assert.equal((await f.snapshot()).islands.find(({ id }) => id === f.i).title, null);
    assert.deepEqual(await f.apply(), { topicsChanged: 1, islandsCreated: 1, islandsRenamed: 1, islandsDeleted: 0 });
    assert.equal((await f.snapshot()).islands.find(({ id }) => id === f.i).title, "Kiln care");
  });
  await t.test("the model sees null and two full regroups leave the frozen rows untouched", async t => {
    const f = await regroupFixture(pool, source, "regroup-masked");
    const original = (await f.snapshot()).islands.find(({ id }) => id === f.i);
    const { factId } = await f.forget(maskedContact, true);
    const before = await f.rows();
    const masked = { ...original, title: null, titleSources: [] };
    assert.deepEqual((await f.snapshot()).islands.find(({ id }) => id === f.i), masked);

    const calls = [];
    const model = {
      model: "fixture", contextWindow: 8192, countTokens: text => Math.ceil(text.length / 3),
      async call(stage, { input }) {
        assert.equal(stage, "regroup");
        calls.push(input);
        const [t1, t2, t3] = ["Kiln maintenance", "Firing schedule", "Glaze mixing"]
          .map(title => input.topics.find(topic => topic.title === title).id);
        const i = input.islands.find(island => island.title === null).id;
        const j = input.islands.find(island => island.title === "Glaze recipes").id;
        return { islands: [
          { i, n: "Kiln care", t: [t1], h: [t1] },
          { i: null, n: "Kiln firing work", t: [t2], h: [t2] },
          { i: j, n: "Glaze recipes", t: [t3], h: [t3] },
        ] };
      },
    };
    const run = placement => regroupTopics({ uow: f.uow, scope: f.scope, placement, memories: f.memories,
      gate: { async assertOpen() {} }, model });
    const first = await run(f.placement);
    const afterFirst = await f.rows();
    const afterFirstSnapshot = await f.snapshot();
    // Reopen the port to exercise a second full apply independently of core's in-memory stall memo.
    const reopened = f.openPlacement();
    const second = await run(reopened);
    const afterSecond = await f.rows();
    const noChanges = { status: "applied", mode: "full", topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
    t.diagnostic(`model calls across the two full runs: ${calls.length} (${first.mode}, ${second.mode})`);
    assert.deepEqual(first, noChanges);
    assert.deepEqual(second, noChanges);
    assert.equal(calls.length, 2);
    assert.deepEqual(afterFirst, before, "only the proposed rename and split were skipped");
    assert.deepEqual(afterSecond, afterFirst, "the second regroup writes no rows");
    assert.deepEqual(afterFirstSnapshot.islands.find(({ id }) => id === f.i), masked);
    assert.deepEqual(afterSecond.memory_topics.filter(({ row }) => row.memory_id === f.m1.memoryId),
      before.memory_topics.filter(({ row }) => row.memory_id === f.m1.memoryId));
    assert.deepEqual(await run(reopened), { status: "idle", mode: "idle" });
    assert.equal(calls.length, 2, "the same port makes no further model call for the stalled snapshot");

    await pool.query("DELETE FROM core_suppression_facts WHERE user_id = $1 AND fact_id = $2", [f.scope.owner, factId]);
    assert.deepEqual((await f.snapshot()).islands.find(({ id }) => id === f.i), original);
  });
  await t.test("a skipped move retains its other parent while a clear move still writes", async () => {
    const f = await regroupFixture(pool, source, "regroup-clear-split");
    await pool.query("INSERT INTO topic_edges (user_id, parent_id, child_id) VALUES ($1, $2, $3)",
      [f.scope.owner, f.j, f.t2]);
    await f.forget(maskedContact, true);
    const before = await f.rows();
    assert.deepEqual(await f.apply({ ...f.proposal, islands: [...f.proposal.islands.slice(0, 2),
      { keepId: null, title: "Glaze testing", topicIds: [f.t3], nameFrom: [f.t3] },
    ] }), { topicsChanged: 1, islandsCreated: 1, islandsRenamed: 0, islandsDeleted: 0 });
    const after = await f.rows();
    assert.deepEqual(after.topic_edges.filter(({ row }) => row.child_id === f.t2),
      before.topic_edges.filter(({ row }) => row.child_id === f.t2));
    const priorIds = new Set(before.topics.map(({ row }) => row.id));
    const added = after.topics.filter(({ row }) => !priorIds.has(row.id));
    assert.deepEqual(added.map(({ row }) => row.title), ["Glaze testing"]);
    const [created] = added;
    const sources = after.topic_title_sources.filter(({ row }) => row.topic_id === created.row.id);
    assert.ok(sources.length > 0);
    assert.ok(sources.every(({ row }) => row.memory_id !== f.m1.memoryId));
    const { islands } = await f.snapshot();
    assert.equal(islands.find(({ id }) => id === created.row.id).title, "Glaze testing");
    assert.deepEqual(islands.find(({ id }) => id === f.j).topicIds, [f.t2]);
  });
});
