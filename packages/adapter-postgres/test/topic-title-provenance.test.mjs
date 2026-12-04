import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { regroupTopics } from "../../core/src/index.mjs";
import { topicRegroupFixture } from "../../conformance/src/topics-regroup-cases.mjs";
import { verifyCardTitleReaders, verifyRegroupCardEvidence } from "../../conformance/src/topic-title-provenance-cases.mjs";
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

test("0029 certifies legacy titles; missing and malformed new proofs mask", migrationDbTest, async t => {
  const adapter = await fixture(t, false);
  const { pool, source, migrations } = adapter;
  const before = migrations.filter(({ id }) => !id.startsWith("0029"));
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
