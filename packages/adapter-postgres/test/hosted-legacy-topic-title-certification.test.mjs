import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { topicTitleProvenanceFixture } from "../../conformance/src/topic-title-provenance-cases.mjs";
import * as postgres from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const acknowledgement = { acknowledgeHostedProductionBeforeCardPlacement: true };
const certify = async (source, options = acknowledgement) => postgres.certifyPostgresLegacyTopicTitles(source, options);
const counts = (examined, certified, existingProof, batches = 1, noTitle = 0) => ({
  examined, certified, skipped: { existingProof, noTitle }, batches,
});
const batchQuery = sql => sql.includes("WITH titles AS MATERIALIZED");
const backfillId = "0030_backfill_topic_title_card_provenance.sql";
const cardSources = [{ cardId: "placed", contentHash: "hash" }];

async function setup(t) {
  const database = await migrationDatabase(t, { migrate: false });
  const { pool, source, migrations } = database;
  await postgres.applyMigrations(source, migrations.filter(({ id }) => id < "0029"));
  await pool.query("INSERT INTO users (id) VALUES ('owner'), ('no-card-owner')");
  const documentCards = postgres.createPostgresDocumentCardStore();
  const placement = postgres.createPostgresTopicStore({ documentCards });
  const topics = topicTitleProvenanceFixture({
    scope, documentCards, embeddingDimensions: 1536,
    uow: postgres.createPostgresUnitOfWork(source), memories: postgres.createPostgresMemoryStore(),
    placement,
  });
  return { ...database, topics, placement };
}

async function addTitle(pool, id, title, memory) {
  await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ('owner', $1, 1, $2, $1)", [id, title]);
  if (memory) await pool.query("INSERT INTO topic_title_sources VALUES ('owner', $1, $2, $3)",
    [id, memory.memoryId, memory.revision]);
}

async function insertCardEvidence(pool) {
  await pool.query(`
    INSERT INTO card_placements (user_id, card_id, content_hash, status) VALUES ('owner', 'placed', 'hash', 'filed');
    INSERT INTO card_topics (user_id, card_id, topic_id, content_hash) VALUES ('owner', 'placed', 'missing', 'hash');
  `);
}

async function legacyMap(t, { untitled = false } = {}) {
  const { pool, source, migrations, topics, placement } = await setup(t);
  const memory = await topics.save("A memory independent of card placement");
  const card = await topics.card("saved-but-unplaced", memory);
  await addTitle(pool, "missing", "Original missing proof", memory);
  await pool.query(`INSERT INTO topics (user_id, id, level, title, title_key)
    VALUES ('no-card-owner', 'proven', 1, 'Memory-only title', 'memory-only title')`);
  if (untitled) {
    await pool.query("ALTER TABLE topics ALTER COLUMN title DROP NOT NULL");
    await addTitle(pool, "untitled", null);
  }
  await postgres.applyMigrations(source, migrations);
  await addTitle(pool, "marker", "Original NULL marker", memory);
  const titles = async () => Object.fromEntries((await topics.catalog()).items.map(({ id, title }) => [id, title]));
  return { pool, source, titles, topics, placement, card, memory };
}

async function seedBatchAndTail(t) {
  const { pool, source, migrations } = await setup(t);
  await pool.query(`
    INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT 'owner', key, 1, key, key FROM generate_series(1, 513) i, lpad(i::text, 4, '0') AS key;
    INSERT INTO card_placements (user_id, card_id, content_hash, status) VALUES ('owner', 'placed', 'hash', 'unfiled');
  `);
  await postgres.applyMigrations(source, migrations);
  return { pool, source };
}

async function proofRows(pool) {
  return (await pool.query(`SELECT topic_id, card_sources, retired
    FROM topic_title_card_provenance ORDER BY user_id, topic_id`)).rows;
}

async function proofBytes(pool) {
  const { rows: [{ bytes }] } = await pool.query(`
    SELECT jsonb_send(jsonb_agg(to_jsonb(p) ORDER BY user_id, topic_id)) AS bytes
    FROM topic_title_card_provenance p`);
  return bytes;
}

async function proofCounts(pool) {
  const { rows: [row] } = await pool.query(`SELECT count(*) FILTER (WHERE card_sources = '[]')::int AS certified,
    count(*) FILTER (WHERE card_sources IS NULL)::int AS masked FROM topic_title_card_provenance`);
  return row;
}

async function writeCardProof(query, id) {
  await query(`INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
    VALUES ('owner', $1, $2) ON CONFLICT (user_id, topic_id) DO UPDATE SET card_sources = EXCLUDED.card_sources, retired = false`,
  [id, JSON.stringify(cardSources)]);
}

function observe(source, query) {
  return { async connect() {
    const connection = await source.connect();
    return { ...connection, query: (sql, values) => query(connection, sql, values) };
  } };
}

async function waitForBlock(query, blockedPid, blockingPid) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { rows: [{ blocked }] } = await query("SELECT $2 = ANY(pg_blocking_pids($1)) AS blocked",
      [blockedPid, blockingPid]);
    if (blocked) return;
    await delay(5);
  }
  assert.fail("writer and certification never overlapped on a lock");
}

test("0030 leaves a card-evidence legacy title masked without a row, and certifies a no-evidence owner", migrationDbTest, async t => {
  const { pool, titles } = await legacyMap(t);
  assert.deepEqual(await proofRows(pool), [
    { topic_id: "proven", card_sources: [], retired: false },
    { topic_id: "marker", card_sources: null, retired: false },
  ]);
  assert.deepEqual(await titles(), { marker: null, missing: null });
});

test("with hosted certification enabled, the trigger's existing NULL marker stays masked", migrationDbTest, async t => {
  const { pool, source, titles, topics, placement, memory } = await legacyMap(t);
  await pool.query("INSERT INTO memory_placements (user_id, memory_id, memory_revision, status) VALUES ('owner', $1, $2, 'filed')",
    [memory.memoryId, memory.revision]);
  await pool.query(`INSERT INTO memory_topics (user_id, memory_id, memory_revision, topic_id)
    SELECT 'owner', $1, $2, id FROM topics WHERE user_id = 'owner'`, [memory.memoryId, memory.revision]);
  const hostedTitles = async () => {
    const { items } = await topics.read(tx => placement.list(tx, scope, { cursor: null, limit: 10, projection: "hosted" }));
    return Object.fromEntries(items.map(({ id, title }) => [id, title]));
  };
  const snapshot = () => pool.query("SELECT * FROM topics ORDER BY user_id, id").then(({ rows }) => rows);
  const existingProofs = () => pool.query(`
    SELECT topic_id, card_sources, retired, xmin::text FROM topic_title_card_provenance
    WHERE topic_id IN ('marker', 'proven') ORDER BY topic_id`).then(({ rows }) => rows);
  const original = await snapshot();
  const proofs = await existingProofs();
  assert.deepEqual(await hostedTitles(), { marker: null, missing: null });
  const result = await certify(source);
  const expected = { marker: null, missing: "Original missing proof" };
  assert.deepEqual(await snapshot(), original);
  assert.deepEqual(await existingProofs(), proofs);
  assert.deepEqual(await titles(), expected);
  assert.deepEqual(await hostedTitles(), expected);
  assert.deepEqual(result, counts(3, 1, 2));
  assert.equal((await pool.query("SELECT to_regclass('hosted_legacy_topic_title_certification') AS checkpoint"))
    .rows[0].checkpoint, null);
});

test("dry run counts only titled topics with missing rows and leaves the proof bytes alone", migrationDbTest, async t => {
  const { pool, source } = await legacyMap(t, { untitled: true });
  const before = await proofBytes(pool);
  const dry = observe(source, (connection, sql, values) => {
    if (sql.startsWith("BEGIN")) assert.match(sql, /READ ONLY$/);
    return connection.query(sql, values);
  });
  const estimate = await certify(dry, { ...acknowledgement, dryRun: true });
  assert.deepEqual(estimate, counts(4, 1, 2, 1, 1));
  assert.deepEqual(await proofBytes(pool), before);
  assert.deepEqual(await certify(source), estimate);
});

test("the hosted acknowledgement is mandatory and refusal leaves all proof bytes intact", migrationDbTest, async t => {
  const { pool, source } = await legacyMap(t);
  const before = await proofBytes(pool);
  await assert.rejects(certify({
    connect() { assert.fail("refusal must occur before connecting"); },
  }, null), /requires acknowledgeHostedProductionBeforeCardPlacement: true/);
  await assert.rejects(certify(source, { dryRun: true }), /requires/);
  await assert.rejects(certify(source, { acknowledgeHostedProductionBeforeCardPlacement: "true" }), /requires/);
  assert.deepEqual(await proofBytes(pool), before);
});

for (const [label, write, reason] of [
  ["the 0030 ledger entry is missing", pool => pool.query("DELETE FROM core_schema_migrations WHERE id = $1", [backfillId]),
    /migration 0030 is not recorded as applied/],
  ["the ledger cannot be read", pool => pool.query("ALTER TABLE core_schema_migrations RENAME TO unreadable_ledger"),
    /could not verify migration 0030 and title provenance/],
  ["a card proof exists", pool => writeCardProof(pool.query.bind(pool), "marker"), /card-derived or retired title proof/],
  ["a marker is retired", pool => pool.query("UPDATE topic_title_card_provenance SET retired = true WHERE topic_id = 'marker'"),
    /card-derived or retired title proof/],
]) {
  test(`guard refuses before writing when ${label}`, migrationDbTest, async t => {
    const { pool, source } = await legacyMap(t);
    await write(pool);
    const before = await proofBytes(pool);
    await assert.rejects(certify(source), reason);
    assert.deepEqual(await proofBytes(pool), before);
  });
}

test("existing placement and membership rows and their active writers permit certification", migrationDbTest, async t => {
  const { pool, source, titles } = await legacyMap(t);
  await insertCardEvidence(pool);
  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("UPDATE card_placements SET status = 'filed'; UPDATE card_topics SET content_hash = 'hash'");
    assert.deepEqual(await certify(source), counts(3, 1, 2));
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  assert.equal((await titles()).missing, "Original missing proof");
});

for (const [label, write, reason] of [
  ["new card proof", pool => writeCardProof(pool.query.bind(pool), "0513"), /card-derived or retired title proof/],
  ["0030 ledger row disappears", pool => pool.query("DELETE FROM core_schema_migrations WHERE id = $1", [backfillId]),
    /migration 0030 is not recorded as applied/],
]) {
  test(`the next batch refuses after ${label}, keeping the first batch`, migrationDbTest, async t => {
    const { pool, source } = await seedBatchAndTail(t);
    let commits = 0;
    const watched = observe(source, async (connection, sql, values) => {
      const result = await connection.query(sql, values);
      if (sql === "COMMIT" && ++commits === 1) await write(pool);
      return result;
    });
    await assert.rejects(certify(watched), reason);
    assert.equal(commits, 1);
    assert.deepEqual(await proofCounts(pool), { certified: 512, masked: 0 });
  });
}

for (const legacy of [true, false]) {
  const writerName = legacy ? "legacy rename" : "new-engine title and proof";
  test(`a concurrent ${writerName} wins over a certification of the same topic`, migrationDbTest, async t => {
    const { pool, source, titles } = await legacyMap(t);
    let write;
    const writer = await pool.connect();
    try {
      const { rows: [{ pid: writerPid }] } = await writer.query("SELECT pg_backend_pid() AS pid");
      const watched = observe(source, async (connection, sql, values) => {
        const result = await connection.query(sql, values);
        if (batchQuery(sql)) {
          await writer.query("BEGIN");
          const rename = () => writer.query("UPDATE topics SET title = $1 WHERE id = 'missing'", [writerName]);
          if (!legacy) {
            await writer.query("SET LOCAL cairn.topic_title_proof = 'on'; SET LOCAL lock_timeout = '150ms'");
            await rename();
            await writer.query("SET LOCAL lock_timeout = 0");
          }
          write = (async () => {
            if (legacy) await rename();
            else await writeCardProof(writer.query.bind(writer), "missing");
            await writer.query("COMMIT");
          })();
          write.catch(() => {});
          const { rows: [{ pid }] } = await connection.query("SELECT pg_backend_pid() AS pid");
          await waitForBlock(connection.query.bind(connection), writerPid, pid);
        }
        return result;
      });
      assert.deepEqual(await certify(watched), counts(3, 1, 2));
    } finally {
      try {
        await write;
        await writer.query("ROLLBACK");
      } finally {
        writer.release(true);
      }
    }
    const proof = (await proofRows(pool)).find(row => row.topic_id === "missing");
    assert.deepEqual(proof, { topic_id: "missing", card_sources: legacy ? null : cardSources, retired: false });
    assert.equal((await titles()).missing, null, "neither an unproved rename nor an unmatched card is visible");
  });
}

test("a legacy rename already in flight wins the insert conflict and keeps its NULL", migrationDbTest, async t => {
  const { pool, source, titles } = await legacyMap(t);
  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("UPDATE topics SET title = 'Legacy rename' WHERE id = 'missing'");
    const { rows: [{ pid: writerPid }] } = await writer.query("SELECT pg_backend_pid() AS pid");
    const watched = observe(source, async (connection, sql, values) => {
      if (!batchQuery(sql)) return connection.query(sql, values);
      const { rows: [{ pid }] } = await connection.query("SELECT pg_backend_pid() AS pid");
      const batch = connection.query(sql, values);
      batch.catch(() => {});
      try {
        await waitForBlock(writer.query.bind(writer), pid, writerPid);
      } finally {
        await writer.query("COMMIT");
        await batch;
      }
      return batch;
    });
    assert.deepEqual(await certify(watched), counts(3, 0, 3));
    assert.deepEqual((await proofRows(pool)).find(row => row.topic_id === "missing"),
      { topic_id: "missing", card_sources: null, retired: false });
    assert.equal((await titles()).missing, null);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
});

test("actual card placement between guard and batch commits its own proof", migrationDbTest, async t => {
  const { pool, source, topics, placement, card: { cardId, contentHash } } = await legacyMap(t);
  const { indexRevision } = await topics.catalog();
  let created;
  const watched = observe(source, async (connection, sql, values) => {
    if (batchQuery(sql)) {
      const result = await topics.write(tx => placement.applyCardPlacement(tx, scope, {
        indexRevision, cards: [{ cardId, contentHash }],
      }, { items: [{ cardId, parentIds: [], newL1: { title: "New card title", parentL2Ids: [] } }] }));
      [created] = result.createdTopics;
    }
    return connection.query(sql, values);
  });
  assert.deepEqual(await certify(watched), counts(4, 1, 3));
  assert.deepEqual((await proofRows(pool)).find(row => row.topic_id === created.id).card_sources, [{ cardId, contentHash }]);
});

test("a topic delete lock leads to a bounded batch retry", migrationDbTest, async t => {
  const { pool, source } = await legacyMap(t);
  const holder = await pool.connect();
  let attempts = 0;
  try {
    await holder.query("BEGIN");
    await holder.query("DELETE FROM topics WHERE id = 'missing'");
    const watched = observe(source, async (connection, sql, values) => {
      if (!batchQuery(sql)) return connection.query(sql, values);
      attempts++;
      try {
        return await connection.query(sql, values);
      } catch (error) {
        assert.equal(error.code, "55P03");
        throw error;
      }
    });
    await assert.rejects(certify(watched), { code: "55P03" });
    assert.equal(attempts, 4);
    assert.deepEqual(await proofCounts(pool), { certified: 1, masked: 1 });
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  assert.deepEqual(await certify(source), counts(3, 1, 2));
});

test("retry rescans after an interrupted batch and fills the rest once", migrationDbTest, async t => {
  const { pool, source } = await seedBatchAndTail(t);
  let commits = 0;
  const broken = observe(source, (connection, sql, values) => {
    if (sql === "COMMIT" && ++commits === 2) throw new Error("interrupted commit");
    return connection.query(sql, values);
  });
  await assert.rejects(certify(broken), /interrupted commit/);
  assert.deepEqual(await proofCounts(pool), { certified: 512, masked: 0 });
  await pool.query("UPDATE topics SET title = 'Renamed after its batch' WHERE id = '0001'");
  assert.deepEqual(await certify(source), counts(513, 1, 512, 2));
  const before = await proofBytes(pool);
  assert.deepEqual(await certify(source), counts(513, 0, 513, 2));
  assert.deepEqual(await proofBytes(pool), before);
  assert.deepEqual(await proofCounts(pool), { certified: 512, masked: 1 });
});
