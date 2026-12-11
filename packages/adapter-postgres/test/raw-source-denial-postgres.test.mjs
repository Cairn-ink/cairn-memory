import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities } from "../../core/src/index.mjs";
import { buildDocumentCard, documentCardVisible } from "../../core/src/routing/index.mjs";
import { findMethod } from "../../core/src/service/find.mjs";
import { listRawMessagesMethod } from "../../core/src/service/reads.mjs";
import {
  createPostgresDocumentCardCandidates, createPostgresDocumentCardStore, createPostgresMemoryReads,
  createPostgresRawReads, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres excludes retained sources by durable Raw address", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "owner", namespace: null };
  const selection = { owner: scope.owner, namespaces: [null] };
  const sourceMessage = { client: "client", sessionId: "session", messageId: "message" };
  const address = [sourceMessage.client, sourceMessage.sessionId, sourceMessage.messageId];
  const message = { id: sourceMessage.messageId, role: "user", content: "Petrel nesting notes", occurredAtMs: 1000 };
  const rawRef = { type: "raw", namespace: null, id: "raw" };
  const page = { cursor: null, limit: 10 };
  const term = "petrel";
  const digest = text => createHash("sha256").update(text).digest("hex");
  const sessionKey = (client, sessionId) => digest(JSON.stringify([client, sessionId]));
  const options = { lineageSecret: randomUUID(), hashSessionKey: sessionKey, sessionKey };
  const uow = createPostgresUnitOfWork(source);
  const read = work => uow.run(scope.owner, { readOnly: true }, work);
  const raw = createPostgresRawReads(options);
  const documentCards = createPostgresDocumentCardStore(options);
  const documentCardCandidates = createPostgresDocumentCardCandidates(options);
  const { fence, snapshot } = createPostgresMemoryReads(options);
  const storage = { uow, raw, fence, snapshot, documentCards, documentCardCandidates,
    capabilities: capabilities({ rawArchive: true, documentCards: true, documentCardSearch: true }) };
  const listRawMessages = listRawMessagesMethod(storage);
  const find = findMethod({ storage });
  const embedding = { model: "fixture", vector: Float32Array.of(1, ...Array(1535).fill(0)) };

  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [scope.owner, "other"]);
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
    VALUES ($1, $2, $3, $4, $5, 'user', $6, to_timestamp(1))`, [rawRef.id, scope.owner, ...address, message.content]);
  const { card } = await buildDocumentCard(message, { scope, client: sourceMessage.client,
    canonicalSessionKey: sessionKey(sourceMessage.client, sourceMessage.sessionId) });
  const record = { id: card.id, scope, title: card.title, body: card.body, date: card.date,
    contentHash: digest(card.body), origin: "router", sourceMessage, sourceMemories: [],
    sentences: card.sentences.map(({ start, end }) => ({ start, end, source: sourceMessage })), stale: [] };
  assert.equal((await uow.run(scope.owner, { pauseLock: true },
    tx => documentCards.put(tx, scope, record, embedding))).status, "inserted");
  const cardRef = { type: "card", id: card.id, namespace: null };

  const checks = {
    "Raw list": async () => (await read(tx => raw.listRaw(tx, selection, page))).items.map(({ ref }) => ref.id),
    "Raw search": async () => (await read(tx => raw.raw(tx, selection, term, "search", page))).segments.map(({ ref }) => ref.id),
    "Raw context candidates": async () => (await read(tx => raw.raw(tx, selection, term, "context", page))).segments.map(({ ref }) => ref.id),
    "Raw fetch by ref": async () => (await read(tx => fence.readVisibleRaw(tx, selection, [rawRef]))).map(({ ref }) => ref.id),
    "listRawMessages": async () => (await listRawMessages(scope, page)).items.map(({ ref }) => ref.id),
    "router card source verdict": async () => {
      const [input] = await read(tx => documentCards.visibilityInputs(tx, scope, [cardRef]));
      if (!input) return [];
      const verdict = await documentCardVisible(input);
      if (!verdict.visible) {
        assert.ok(["source_withheld", "uncertain"].includes(verdict.reason), verdict.reason);
        return [];
      }
      return [card.id];
    },
    "find card candidates": async () => (await find(scope, term, { kinds: ["card"] })).cards.map(({ id }) => id),
    "lexical card candidates": async () =>
      (await read(tx => documentCardCandidates.lexical(tx, selection, term, 10))).rows.map(({ ref }) => ref.id),
    "vector card candidates": async () =>
      (await read(tx => documentCardCandidates.vector(tx, selection, embedding.vector, embedding.model, 10))).rows.map(({ ref }) => ref.id),
  };
  const rawChecks = new Set(Object.keys(checks).slice(0, 5));
  async function checkVisible() {
    for (const [name, results] of Object.entries(checks)) {
      assert.deepEqual(await results(), [rawChecks.has(name) ? rawRef.id : card.id], name);
    }
  }

  const deny = (owner, namespace) => pool.query(`INSERT INTO core_forgotten_sources
    (user_id, core_namespace, client, session_id, message_id) VALUES ($1, $2, $3, $4, $5)`, [owner, namespace, ...address]);
  await checkVisible();
  await deny(scope.owner, "project");
  await checkVisible();
  await deny("other", null);
  await checkVisible();
  await deny(scope.owner, null);

  assert.equal((await pool.query("SELECT content FROM raw_messages WHERE id = $1", [rawRef.id])).rows[0].content, message.content);
  assert.equal((await pool.query("SELECT 1 FROM core_suppression_facts")).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM core_memory_receipts")).rowCount, 0);
  for (const [name, results] of Object.entries(checks)) {
    await t.test(name, async () => assert.deepEqual(await results(), []));
  }
});
