import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { topicTitleProvenanceFixture } from "../../conformance/src/topic-title-provenance-cases.mjs";
import * as postgres from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const acknowledgement = { acknowledgeHostedProductionBeforeCardPlacement: true };
const certify = async (source, options = acknowledgement) => postgres.certifyPostgresLegacyTopicTitles(source, options);
const counts = (examined, certified, alreadyCertified, batches = 1) => ({
  examined, certified, skipped: { alreadyCertified }, batches,
});

async function setup(t, { legacy = false } = {}) {
  const database = await migrationDatabase(t, { migrate: !legacy });
  const { pool, source, migrations } = database;
  if (legacy) await postgres.applyMigrations(source, migrations.filter(({ id }) => id < "0029"));
  await pool.query("INSERT INTO users (id) VALUES ('owner')");
  const documentCards = postgres.createPostgresDocumentCardStore();
  const topics = topicTitleProvenanceFixture({
    scope, documentCards, embeddingDimensions: 1536,
    uow: postgres.createPostgresUnitOfWork(source), memories: postgres.createPostgresMemoryStore(),
    placement: postgres.createPostgresTopicStore({ documentCards }),
  });
  return { ...database, topics };
}

async function addTitle(pool, id, title, memory) {
  await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ('owner', $1, 1, $2, $1)", [id, title]);
  if (memory) await pool.query("INSERT INTO topic_title_sources VALUES ('owner', $1, $2, $3)",
    [id, memory.memoryId, memory.revision]);
}

async function seedBatchAndTail(pool) {
  await pool.query(`
    INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT 'owner', key, 1, key, key FROM generate_series(1, 513) i, lpad(i::text, 4, '0') AS key`);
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

function observe(source, query) {
  return { async connect() {
    const connection = await source.connect();
    return { ...connection, query: (sql, values) => query(connection, sql, values) };
  } };
}

async function legacyMap(t) {
  const { pool, source, migrations, topics } = await setup(t, { legacy: true });
  const memory = await topics.save("A memory independent of card placement");
  const card = await topics.card("saved-but-unplaced", memory);
  await addTitle(pool, "missing", "Original missing proof", memory);
  await addTitle(pool, "proven", "Original explicit proof", memory);
  await postgres.applyMigrations(source, migrations);
  await addTitle(pool, "marker", "Original NULL marker", memory);
  await pool.query(`UPDATE topic_title_card_provenance SET card_sources = '[]'
    WHERE topic_id = 'proven'`);
  const titles = async () => Object.fromEntries((await topics.catalog()).items.map(({ id, title }) => [id, title]));
  return { pool, source, titles, topics, card };
}

test("the engine default masks legacy titles for an owner with an unplaced card", migrationDbTest, async t => {
  const { titles } = await legacyMap(t);
  assert.deepEqual(await titles(), { missing: null, marker: null, proven: "Original explicit proof" });
});

test("hosted certification reveals the same names and leaves existing proofs alone", migrationDbTest, async t => {
  const { pool, source, titles } = await legacyMap(t);
  await pool.query("DELETE FROM topic_title_card_provenance WHERE topic_id = 'missing'");
  const snapshot = () => pool.query("SELECT * FROM topics ORDER BY user_id, id").then(({ rows }) => rows);
  const existingProof = () => pool.query(`
    SELECT card_sources, retired, xmin::text FROM topic_title_card_provenance WHERE topic_id = 'proven'`)
    .then(({ rows }) => rows);
  const original = await snapshot();
  const proof = await existingProof();
  assert.deepEqual(await certify(source), counts(3, 2, 1));
  assert.deepEqual(await titles(), {
    missing: "Original missing proof", marker: "Original NULL marker", proven: "Original explicit proof",
  });
  assert.deepEqual(await snapshot(), original);
  assert.deepEqual(await existingProof(), proof);
});

test("the hosted acknowledgement is mandatory and refusal leaves all proof bytes intact", migrationDbTest, async t => {
  const { pool, source } = await legacyMap(t);
  const before = await proofBytes(pool);
  await assert.rejects(certify({
    connect() { assert.fail("refusal must occur before connecting"); },
  }, null), /requires acknowledgeHostedProductionBeforeCardPlacement: true/);
  await assert.rejects(certify(source, { acknowledgeHostedProductionBeforeCardPlacement: "true" }), /requires/);
  assert.deepEqual(await proofBytes(pool), before);
});

const cardProof = `UPDATE topic_title_card_provenance
  SET card_sources = '[{"cardId":"placed","contentHash":"hash"}]' WHERE topic_id = $1`;

for (const [label, write, reason] of [
  ["nonempty card proof", cardProof, /card-derived or retired title proof/],
  ["retired proof even after a rename", "UPDATE topic_title_card_provenance SET retired = true WHERE topic_id = $1",
    /card-derived or retired title proof/],
  ["card membership", "INSERT INTO card_topics (user_id, card_id, topic_id, content_hash) VALUES ('owner', 'placed', $1, 'hash')",
    /card topic membership/],
]) {
  test(`guard refuses before writing when there is a ${label}`, migrationDbTest, async t => {
    const { pool, source } = await legacyMap(t);
    await pool.query(write, ["marker"]);
    const before = await proofBytes(pool);
    await assert.rejects(certify(source), reason);
    assert.deepEqual(await proofBytes(pool), before);
    const { rows: [{ checkpoint }] } = await pool.query("SELECT to_regclass('hosted_legacy_topic_title_certification') AS checkpoint");
    assert.equal(checkpoint, null);
  });
}

test("a real unfiled placement without a new title still stops certification", migrationDbTest, async t => {
  const { pool, source, topics, card: { cardId, contentHash } } = await legacyMap(t);
  const placed = await topics.placeCards([{ cardId, contentHash }], [{ cardId, parentIds: [] }]);
  assert.deepEqual(placed.createdTopics, []);
  const before = await proofBytes(pool);
  await assert.rejects(certify(source), /card placement record/);
  assert.deepEqual(await proofBytes(pool), before);
});

test("the placement guard fails closed while a placement writer holds the table", migrationDbTest, async t => {
  const { pool, source } = await legacyMap(t);
  const before = await proofBytes(pool);
  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("LOCK TABLE card_placements IN ROW EXCLUSIVE MODE");
    await assert.rejects(certify(source), error => {
      assert.match(error.message, /could not verify absence of card placement/);
      assert.equal(error.cause?.code, "55P03");
      return true;
    });
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  assert.deepEqual(await proofBytes(pool), before);
});

test("the next batch refuses when card evidence appears and earlier proofs stay committed", migrationDbTest, async t => {
  const { pool, source } = await setup(t);
  await seedBatchAndTail(pool);
  await addTitle(pool, "later", "Card proof");
  let commits = 0;
  const watched = observe(source, async (connection, sql, values) => {
    const result = await connection.query(sql, values);
    if (sql === "COMMIT" && ++commits === 1) await pool.query(cardProof, ["later"]);
    return result;
  });
  await assert.rejects(certify(watched), /card-derived or retired title proof/);
  assert.equal(commits, 1);
  assert.deepEqual(await proofCounts(pool), { certified: 512, masked: 1 });
  const { rows } = await pool.query("SELECT card_sources FROM topic_title_card_provenance WHERE topic_id = 'later'");
  assert.deepEqual(rows[0].card_sources, [{ cardId: "placed", contentHash: "hash" }]);
});

test("a concurrent legacy rename waits for certification and masks the rewritten title", migrationDbTest, async t => {
  const { pool, source, titles } = await legacyMap(t);
  let rename;
  const writer = await pool.connect();
  try {
    const { rows: [{ pid }] } = await writer.query("SELECT pg_backend_pid() AS pid");
    const watched = observe(source, async (connection, sql, values) => {
      const result = await connection.query(sql, values);
      if (sql.includes("WITH titles AS MATERIALIZED")) {
        rename = writer.query("UPDATE topics SET title = 'Legacy rename' WHERE id = 'marker'");
        rename.catch(() => {});
        for (let attempt = 0; attempt < 50; attempt++) {
          const { rows: [{ blocked }] } = await connection.query("SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked", [pid]);
          if (blocked) return result;
          await delay(10);
        }
        assert.fail("legacy writer did not wait on the title batch");
      }
      return result;
    });
    assert.deepEqual(await certify(watched), counts(3, 2, 1));
    await rename;
  } finally {
    writer.release();
  }
  assert.equal((await titles()).marker, null);
  assert.deepEqual(await certify(source), counts(0, 0, 0, 0));
  assert.equal((await titles()).marker, null);
});

test("resume rolls back the interrupted batch and never revisits a committed title", migrationDbTest, async t => {
  const { pool, source } = await setup(t);
  await seedBatchAndTail(pool);
  let commits = 0;
  const broken = observe(source, (connection, sql, values) => {
    if (sql === "COMMIT" && ++commits === 2) throw new Error("interrupted commit");
    return connection.query(sql, values);
  });
  await assert.rejects(certify(broken), /interrupted commit/);
  assert.deepEqual(await proofCounts(pool), { certified: 512, masked: 1 });
  await pool.query("UPDATE topics SET title = 'Renamed after its batch' WHERE id = '0001'");
  assert.deepEqual(await certify(source), counts(1, 1, 0));
  assert.deepEqual(await certify(source), counts(0, 0, 0, 0));
  assert.deepEqual(await proofCounts(pool), { certified: 512, masked: 1 });
  assert.equal((await pool.query("SELECT card_sources FROM topic_title_card_provenance WHERE topic_id = '0001'"))
    .rows[0].card_sources, null);
});
