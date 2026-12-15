import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { buildDocumentCard } from "../../packages/core/src/routing/index.mjs";
import { readClassificationCatalog } from "../../packages/core/src/topics/catalog.mjs";
import {
  createPostgresDocumentCardStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../../packages/adapter-postgres/src/index.mjs";
import { migrationDatabase } from "../../packages/adapter-postgres/test/migration-database.mjs";

const owner = "owner";
const scope = { owner, namespace: null };
const hash = text => createHash("sha256").update(text).digest("hex");
const canonicalSessionKey = (client, sessionId) => JSON.stringify([client, sessionId]);
const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
const counts = process.env.TOPIC_TITLE_SAMPLE?.split(",").map(Number) ?? [];
const [topics, cardsPerTitle] = counts;

/** Each process owns a fresh database and observes SQL statements issued by each actual reader. */
test("measures the hosted list and the classification catalog", { skip: !counts.length }, async t => {
  assert.ok(process.env.CORE_PG_TEST_URL && counts.length === 2 &&
    counts.every(value => Number.isSafeInteger(value) && value >= 1));
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  const bindings = [];
  for (let topic = 0; topic < topics; topic++) {
    for (let contributor = 0; contributor < cardsPerTitle; contributor++) {
      const sessionId = `session-${topic}-${contributor}`;
      const messageId = "turn";
      const client = "fixture";
      const content = `Material for ${sessionId}.`;
      const { card } = await buildDocumentCard({ id: messageId, role: "user", content }, {
        scope, client, canonicalSessionKey: canonicalSessionKey(client, sessionId),
      });
      assert.ok(card);
      bindings.push({ topic: `topic-${topic}`, memory: `memory-${topic}-${contributor}`, client,
        session: sessionId, message: messageId, card: card.id, hash: hash(card.body), contributor, content });
    }
  }
  const json = JSON.stringify(bindings);
  const fixture = `jsonb_to_recordset($2::jsonb) AS evidence(topic text, memory text, client text,
    session text, message text, card text, hash text, contributor integer, content text)`;
  await pool.query(`INSERT INTO memories (id, user_id, text, kind, text_hash, embedding, embedding_model, source_kind)
    SELECT memory, $1, content, 'fact', memory, $3, 'fixture', 'mcp' FROM ${fixture}`, [owner, json, vector]);
  await pool.query(`INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT $1, topic, 1, topic, topic FROM ${fixture} WHERE contributor = 0`, [owner, json]);
  await pool.query(`INSERT INTO topic_title_sources
    SELECT $1, topic, memory, 1 FROM ${fixture}`, [owner, json]);
  await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status)
    SELECT $1, memory, 1, 'filed' FROM ${fixture} WHERE contributor = 0`, [owner, json]);
  await pool.query(`INSERT INTO memory_topics (user_id, memory_id, memory_revision, topic_id)
    SELECT $1, memory, 1, topic FROM ${fixture} WHERE contributor = 0`, [owner, json]);
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    SELECT card, $1, client, session, message, 'user', content FROM ${fixture}`, [owner, json]);
  await pool.query(`INSERT INTO document_cards (user_id, scope_id, id, content_hash, title, body, origin,
      source_client, source_session_id, source_message_id, source_memories, sentences, stale)
    SELECT $1, $1, card, hash, content, content, 'router', client, session, message,
      jsonb_build_array(jsonb_build_object('id', memory, 'revision', 1)), '[]', '[]' FROM ${fixture}`, [owner, json]);
  if ((await pool.query("SELECT to_regclass('topic_title_card_provenance') AS proof")).rows[0].proof) {
    // The trigger marks each new topic uncertified first.
    await pool.query(`INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
      SELECT $1, topic, jsonb_agg(jsonb_build_object('cardId', card, 'contentHash', hash) ORDER BY contributor)
      FROM ${fixture} GROUP BY topic
      ON CONFLICT (user_id, topic_id) DO UPDATE SET card_sources = EXCLUDED.card_sources, retired = false`, [owner, json]);
  }
  await pool.query("ANALYZE");

  let queries = 0;
  const uow = createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(...args) { queries++; return connection.query(...args); } };
  } });
  const documentCards = createPostgresDocumentCardStore({ lineageSecret: "fixture", sessionKey: canonicalSessionKey });
  const placement = createPostgresTopicStore({ documentCards });
  for (const surface of ["hosted-list", "classification-catalog"]) {
    queries = 0;
    const start = performance.now();
    const result = await uow.run(owner, { readOnly: true }, async tx => {
      if (surface === "hosted-list") {
        const { items } = await placement.list(tx, scope, { cursor: null, limit: topics, projection: "hosted" });
        return items;
      }
      const { catalogView } = await readClassificationCatalog(placement, tx, scope, Math.min(100, topics));
      return catalogView.map.map(({ moc }) => moc);
    });
    const ms = performance.now() - start;
    assert.equal(result.length, topics);
    assert.ok(result.every(({ title }) => typeof title === "string"));
    t.diagnostic(JSON.stringify({ surface, topics, cardsPerTitle, ms, queries }));
  }
});
