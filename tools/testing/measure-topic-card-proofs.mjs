import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { buildDocumentCard } from "../../packages/core/src/routing/index.mjs";
import { readClassificationCatalog } from "../../packages/core/src/topics/catalog.mjs";
import {
  createPostgresDocumentCardStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../../packages/adapter-postgres/src/index.mjs";
import { migrationDatabase } from "../../packages/adapter-postgres/test/migration-database.mjs";

const owner = "owner";
const scope = { owner, namespace: null };
const topicCount = 200;
const cardCounts = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1, 5, 1000];
const sessionKey = (client, sessionId) => JSON.stringify([client, sessionId]);
const hash = text => createHash("sha256").update(text).digest("hex");
const vector = JSON.stringify(Array.from({ length: 1536 }, (_, i) => Math.sin(i) / 32));
const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function seed(pool, cardCount) {
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  const cards = [];
  for (let i = 0; i < cardCount; i++) {
    const client = "fixture";
    const sessionId = `session-${Math.floor(i / 8)}`;
    const messageId = `message-${i}`;
    const content = `I compared the copper samples in batch ${i}. The last sample held its shape under load.`;
    const { card } = await buildDocumentCard({ id: messageId, role: "user", content }, {
      scope, client, canonicalSessionKey: sessionKey(client, sessionId),
    });
    assert.ok(card);
    cards.push({ position: i, id: card.id, memory: `link-${i}`, client, session: sessionId, message: messageId,
      title: card.title, body: card.body, content_hash: hash(card.body), content, text_hash: hash(content),
      sentences: card.sentences.map(({ start, end }) => ({ start, end, source: { client, sessionId, messageId } })) });
  }
  const json = JSON.stringify(cards);
  const evidence = `jsonb_to_recordset($2::jsonb) AS cards(position integer, id text, memory text, client text,
    session text, message text, title text, body text, content_hash text, content text, text_hash text, sentences jsonb)`;
  await pool.query(`INSERT INTO memories (id, user_id, text, kind, text_hash, embedding, embedding_model,
      source_kind, source_client, source_session_id)
    SELECT memory, $1, content, 'fact', text_hash, $3, 'fixture', 'plugin', client, session FROM ${evidence}`,
  [owner, json, vector]);
  await pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, occurred_at)
    SELECT $1, memory, client, session, message, 'user', now() FROM ${evidence}`, [owner, json]);
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
    SELECT id, $1, client, session, message, 'user', content, now() FROM ${evidence}`, [owner, json]);
  await pool.query(`INSERT INTO document_cards (user_id, scope_id, id, content_hash, title, body, origin,
      source_client, source_session_id, source_message_id, source_memories, sentences, stale)
    SELECT $1, $1, id, content_hash, title, body, 'router', client, session, message,
      jsonb_build_array(jsonb_build_object('id', memory, 'revision', 1)), sentences, '[]' FROM ${evidence}`, [owner, json]);

  // Keep list membership fixed. All titles require card proof, sharing cards when there are fewer cards than topics.
  const positions = "generate_series(0, $2::integer - 1) AS g(i)";
  await pool.query(`INSERT INTO memories (id, user_id, text, kind, text_hash, embedding, embedding_model, source_kind)
    SELECT 'member-' || i, $1, 'Member ' || i, 'fact', 'member-' || i, $3, 'fixture', 'mcp' FROM ${positions}`,
  [owner, topicCount, vector]);
  await pool.query(`INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT $1, 'topic-' || i, 1, 'Topic ' || i, 'topic ' || i FROM ${positions}`, [owner, topicCount]);
  await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status)
    SELECT $1, 'member-' || i, 1, 'filed' FROM ${positions}`, [owner, topicCount]);
  await pool.query(`INSERT INTO memory_topics (user_id, memory_id, memory_revision, topic_id)
    SELECT $1, 'member-' || i, 1, 'topic-' || i FROM ${positions}`, [owner, topicCount]);
  const contributors = `generate_series(0, $3::integer - 1) AS g(i) JOIN ${evidence}
    ON CASE WHEN $4::integer < $3 THEN position = i % $4 ELSE position % $3 = i END`;
  await pool.query(`INSERT INTO topic_title_sources (user_id, topic_id, memory_id, memory_revision)
    SELECT $1, 'topic-' || i, memory, 1 FROM ${contributors}`, [owner, json, topicCount, cardCount]);
  await pool.query(`INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
    SELECT $1, 'topic-' || i, jsonb_agg(jsonb_build_object('cardId', id, 'contentHash', content_hash) ORDER BY position)
    FROM ${contributors} GROUP BY i`, [owner, json, topicCount, cardCount]);
  await pool.query("ANALYZE");
}

async function database(cleanups) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await migrationDatabase({ after: cleanup => cleanups.push(cleanup) });
    } catch (error) {
      await cleanups.pop()?.();
      if (attempt === 3) throw error;
      console.error(`Database migration attempt ${attempt} failed (${error.code ?? error.name})`);
    }
  }
}

async function measure(cardCount) {
  const cleanups = [];
  try {
    const { pool, source } = await database(cleanups);
    await seed(pool, cardCount);
    let queries;
    const uow = createPostgresUnitOfWork({ async connect() {
      const connection = await source.connect();
      return { ...connection, async query(sql, values) {
        const start = performance.now();
        const result = await connection.query(sql, values);
        queries.push({ sql: sql.replace(/\s+/gu, " ").trim().slice(0, 120), ms: performance.now() - start });
        return result;
      } };
    } });
    const documentCards = createPostgresDocumentCardStore({ lineageSecret: "fixture", sessionKey });
    const placement = createPostgresTopicStore({ documentCards });
    for (const surface of ["hosted-list", "classification-catalog"]) {
      const samples = [];
      for (let run = 0; run <= 5; run++) {
        queries = [];
        const start = performance.now();
        const result = await uow.run(owner, { readOnly: true }, async tx => {
          if (surface === "hosted-list") {
            return (await placement.list(tx, scope, { cursor: null, limit: topicCount, projection: "hosted" })).items;
          }
          const { catalogView } = await readClassificationCatalog(placement, tx, scope, 100);
          return catalogView.map.map(({ moc }) => moc);
        });
        const ms = performance.now() - start;
        assert.equal(result.length, topicCount);
        assert.ok(result.every(({ title }) => typeof title === "string"));
        if (run) samples.push({ ms, queries });
      }
      console.log(JSON.stringify({ surface, topics: topicCount, cards: cardCount,
        ms: median(samples.map(sample => sample.ms)), queries: median(samples.map(sample => sample.queries.length)),
        queryMs: median(samples.map(sample => sample.queries.reduce((total, query) => total + query.ms, 0))), samples }));
    }
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

assert.ok(process.env.CORE_PG_TEST_URL, "CORE_PG_TEST_URL must point to a disposable Postgres server");
assert.ok(cardCounts.every(count => Number.isSafeInteger(count) && count > 0));
for (const count of cardCounts) await measure(count);
