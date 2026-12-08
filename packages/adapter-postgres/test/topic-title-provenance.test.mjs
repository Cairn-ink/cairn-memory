import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { regroupTopics } from "../../core/src/index.mjs";
import { topicRegroupFixture } from "../../conformance/src/topics-regroup-cases.mjs";
import { verifyCardTitleReaders, verifyRegroupCardEvidence, verifyStaleRegroupAlias } from "../../conformance/src/topic-title-provenance-cases.mjs";
import {
  applyMigrations, createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresRawPorts,
  createPostgresSuppressionStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const hash = value => createHash("sha256").update(value).digest("hex");

async function fixture(t, migrate = true) {
  const database = await migrationDatabase(t, { migrate });
  const { pool, source } = database;
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const hashSessionKey = (client, sessionId) => hash(JSON.stringify([client, sessionId]));
  const options = { lineageSecret: "fixture-capture-proof", hashSessionKey, sessionKey: hashSessionKey };
  const documentCards = createPostgresDocumentCardStore(options);
  return { ...database, documentCards, scope, embeddingDimensions: 1536,
    uow: createPostgresUnitOfWork(source), memories: createPostgresMemoryStore(options),
    raw: createPostgresRawPorts(options).raw, suppressions: createPostgresSuppressionStore(options),
    placement: createPostgresTopicStore({ ...options, documentCards }),
    hashSession: (_scope, client, sessionId) => hashSessionKey(client, sessionId),
    hardDelete: id => pool.query("DELETE FROM document_cards WHERE user_id = $1 AND id = $2", [scope.owner, id]),
  };
}

for (const kind of ["withdrawal", "span", "tombstone", "alias", "coalesced", "stale-offer", "changed-hash", "hard-delete"]) {
  test("card title readers: " + kind, migrationDbTest, async t => verifyCardTitleReaders(await fixture(t), kind));
}

for (const kind of ["join", "full", "rename", "alias"]) {
  test("regroup title provenance: " + kind, migrationDbTest, async t => verifyRegroupCardEvidence(await fixture(t), kind));
}

test("0031 certifies legacy titles; missing and malformed new proofs mask", migrationDbTest, async t => {
  const adapter = await fixture(t, false);
  const { pool, source, migrations } = adapter;
  const before = migrations.filter(({ id }) => id < "0031");
  await applyMigrations(source, before);
  const topics = topicRegroupFixture({ ...adapter, regroup: regroupTopics });
  const { memoryId, revision } = await topics.save("Legacy title evidence");
  await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, 'legacy', 1, 'Legacy title', 'legacy title')",
    [scope.owner]);
  await pool.query("INSERT INTO topic_title_sources VALUES ($1, 'legacy', $2, $3)", [scope.owner, memoryId, revision]);
  await applyMigrations(source, migrations);
  const missing = await topics.topic("Missing proof");
  const invalid = await topics.topic("Malformed proof");
  const { rows } = await pool.query("SELECT to_regclass('topic_title_card_provenance') AS proof_table");
  if (rows[0].proof_table) {
    await pool.query("DELETE FROM topic_title_card_provenance WHERE user_id = $1 AND topic_id = $2", [scope.owner, missing.id]);
    await pool.query("UPDATE topic_title_card_provenance SET card_sources = $3 WHERE user_id = $1 AND topic_id = $2",
      [scope.owner, invalid.id, '[{"cardId":"missing-hash"}]']);
  }
  const titles = new Map((await topics.catalog()).items.map(({ id, title }) => [id, title]));
  assert.equal(titles.get("legacy"), "Legacy title");
  assert.equal(titles.get(missing.id), null);
  assert.equal(titles.get(invalid.id), null);
});

test("stale regroup cannot restore a purged card island alias", migrationDbTest, async t => verifyStaleRegroupAlias(await fixture(t)));

test("legacy title backfill releases the topic and card DDL locks", migrationDbTest, async t => {
  const { pool, source, migrations } = await fixture(t, false);
  await applyMigrations(source, migrations.filter(({ id }) => id < "0031"));
  const insertTopic = "INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, $2, 1, $2, $2)";
  const insertCard = `INSERT INTO document_cards (user_id, scope_id, id, content_hash, title, body, origin,
    source_memories, sentences, stale) VALUES ('card-owner', 'card-owner', $1, $1, $1, $1, 'import', '[]', '[]', '[]')`;
  await pool.query("INSERT INTO users (id) VALUES ('card-owner')");
  await pool.query(insertTopic, [scope.owner, "legacy"]);
  await pool.query(insertCard, ["delete-me"]);
  await applyMigrations(source, migrations.filter(({ id }) => id < "0032"));
  await pool.query(insertTopic, [scope.owner, "other-writer"]);

  let writers;
  const observed = {
    async connect() {
      const connection = await source.connect();
      return { ...connection, async query(sql, values) {
        const result = await connection.query(sql, values);
        if (writers === undefined && sql.includes("INSERT INTO topic_title_card_provenance")) {
          // The migration body has finished, but its transaction has yet to commit.
          const client = await pool.connect();
          try {
            await client.query("SET lock_timeout = '300ms'");
            const statements = [
              [insertTopic, [scope.owner, "new-topic"]],
              ["UPDATE topics SET title = 'Changed' WHERE user_id = $1 AND id = 'other-writer'", [scope.owner]],
              [insertCard, ["new-card"]],
              ["DELETE FROM document_cards WHERE scope_id = 'card-owner' AND id = 'delete-me'"],
            ];
            writers = [];
            for (const [statement, params] of statements) {
              try { writers.push((await client.query(statement, params)).rowCount); }
              catch (error) { writers.push(error.code); }
            }
          } finally {
            client.release();
          }
        }
        return result;
      } };
    },
  };
  await applyMigrations(observed, migrations);
  assert.deepEqual(writers, [1, 1, 1, 1], "Each ordinary write completes before the backfill commits");
  await pool.query(insertTopic, [scope.owner, "after-migration"]);
  assert.deepEqual((await pool.query(`SELECT topic_id, card_sources FROM topic_title_card_provenance
    WHERE topic_id IN ('legacy', 'after-migration') ORDER BY topic_id`)).rows,
  [{ topic_id: "after-migration", card_sources: null }, { topic_id: "legacy", card_sources: [] }]);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM pg_trigger WHERE tgname = 'retire_deleted_card_titles'")).rows[0].count, 1);
});
