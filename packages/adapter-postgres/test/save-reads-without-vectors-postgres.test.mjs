import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { capabilities, factIncarnationBody } from "../../core/src/index.mjs";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const hashSessionKey = (client, sessionId) =>
  createHash("sha256").update(JSON.stringify([client, sessionId])).digest("hex");
const axis = (...parts) => Float32Array.from({ length: 1536 }, (_, i) => parts[i] ?? 0);
const forgotten = "The orchard gate code changes every spring.";
const legacyForgotten = "The quarry closes on Fridays.";
const alike = "Each spring somebody picks another number for the orchard entrance.";
const other = "The lighthouse keeper paints the stairs in June.";
const stairs = "Every summer the steps of the beacon tower are given a fresh coat.";
const vectors = new Map([[forgotten, axis(1)], [legacyForgotten, axis(0, 1)], [alike, axis(0.99, 0, 0.05)], [other, axis(0, 0, 0, 1)],
  [stairs, axis(0, 0, 0, 0.99, 0.05)]]);

async function open(t) {
  const { pool, source } = await migrationDatabase(t);
  // Every record of the forgotten list that a statement delivers, and whether its vector came along.
  const delivered = [];
  const uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, async query(sql, values) {
      const result = await connection.query(sql, values);
      for (const { body, kind, legacy } of result?.rows ?? []) {
        if (body?.kind !== "text" && kind !== "text") continue;
        delivered.push({ legacy: legacy === true, rowCheck: sql.includes(" AS needs_digests"),
          vector: (body.embedding ?? body.text?.embedding ?? null) !== null });
      }
      return result;
    } };
  } });
  const options = { lineageSecret: randomUUID(), hashSessionKey, nearDuplicate: false, vectorSuppression: true };
  const suppressions = pg.createPostgresSuppressionStore({ ...options, sessionRefs: "hashed" });
  const memories = pg.createPostgresMemoryStore(options), reads = pg.createPostgresMemoryReads(options);
  const { raw, sessionLineage } = pg.createPostgresRawPorts(options);
  const storage = {
    name: "postgres", uow, suppressions, sessionLineage, memories, ...reads,
    capabilities: capabilities({ rawArchive: true, sessionLineage: true, vectorSuppression: true, inspect: false }),
    keys: { async userKey() { return null; } },
    hashSessionKey: (_scope, client, sessionId) => hashSessionKey(client, sessionId),
    pause: pg.createPostgresPauseStore(), lexical: pg.createPostgresMemoryCandidates(options).lexical,
    raw: { ...raw, ...pg.createPostgresRawReads(options) }, capture: pg.createPostgresCapturePorts(options),
  };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  async function forget(text, actionId) {
    const fact = { ...scope, kind: "text", mode: "full", origin: "forget", actionId,
      text: { digests: [await coreDigest(text)], embedding: [...vectors.get(text)] } };
    const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
    return uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, fact, incarnation));
  }
  // Saved before the forget: a later save is new.
  async function remember(id, text) {
    await pool.query(`INSERT INTO memories
        (id, user_id, text, text_hash, kind, source_kind, embedding, embedding_model, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'fact', 'mcp', $5, 'fixture', now() - interval '1 day', now() - interval '1 day')`,
    [id, scope.owner, text, (await coreDigest(text)).value, JSON.stringify([...vectors.get(text)])]);
  }
  await forget(forgotten, "forget");
  await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, redaction_version)
    VALUES ('legacy', $1, 'text', 'forget', $2, $3, 1)`,
  [scope.owner, (await coreDigest(legacyForgotten)).value, JSON.stringify([...axis(0, 1)])]);
  let items = [];
  const service = createMemoryService({ storage, clock: assemblyClock(), gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    config: { documentCards: { enabled: false } },
    model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1, async call() {
      return { items: items.map(content => ({ content, kind: "fact", confidence: 1, sourceIndices: [0] })) };
    } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      return texts.map(text => vectors.get(text) ?? [...vectors].find(([known]) => known.toLowerCase() === text.toLowerCase())?.[1] ?? axis(0, 0, 0, 0, 1));
    } } });
  let number = 0;
  return { pool, uow, suppressions, memories, delivered, forget, remember, cards: pg.createPostgresDocumentCardStore(options),
    async save(content, extracted = [content]) {
      items = extracted;
      const event = { client: "client", sessionId: `session-${++number}`, eventId: `event-${number}` };
      const admission = await service.enqueueCapture(scope, { ...event,
        messages: [{ id: `message-${number}`, role: "user", content, occurredAtMs: 1 }] });
      const run = await service.runCapture(scope, event);
      const { rows } = await pool.query("SELECT text FROM memories WHERE user_id = $1 ORDER BY text", [scope.owner]);
      return { admission, run, saved: rows.map(({ text }) => text) };
    } };
}

const snapshotOf = (store, tx, candidates = {}) => store.suppressions.snapshot(tx, scope, candidates);
async function policyOf(store, tx, text) {
  const digest = await coreDigest(text);
  return store.memories.readWritePolicy(tx, scope,
    [{ textHash: `sha256:${digest.value}`, embedding: vectors.get(text), digests: [digest] }],
    { kind: "mcp", client: "client", sessionId: "session" }, "full");
}

test("a save reads the forgotten texts without their vectors", migrationDbTest, async t => {
  const store = await open(t);
  const { saved } = await store.save(`We met today. ${other}`, [other]);
  assert.deepEqual(saved, [other]);
  const lists = store.delivered.filter(({ rowCheck }) => !rowCheck);
  for (const legacy of [false, true]) {
    assert.notEqual(lists.filter(row => row.legacy === legacy).length, 0, "the save read this half of the list");
  }
  assert.deepEqual(lists.filter(({ vector }) => vector), []);
});

test("what a save compares is the stored fact, apart from the vector", migrationDbTest, async t => {
  const store = await open(t);
  const session = { client: "client", sessionId: "session" };
  const { passages } = await store.uow.run(scope.owner, { readOnly: true }, tx => snapshotOf(store, tx, session));
  const { rows: [{ body }] } = await store.pool.query("SELECT body FROM core_suppression_facts WHERE user_id = $1", [scope.owner]);
  assert.equal(body.text.embedding.length, 1536);
  delete body.text.embedding;
  assert.equal(passages.length, 2);
  const [core, legacy] = passages.map(({ fact }) => JSON.parse(JSON.stringify(fact)));
  assert.deepEqual({ kind: core.kind, mode: core.mode, origin: core.origin, text: core.text },
    { kind: body.kind, mode: body.mode, origin: body.origin, text: body.text });
  assert.deepEqual(legacy.text, { digests: [{ alg: "sha256", value: (await coreDigest(legacyForgotten)).value,
    pipeline: "hosted-v1", redactionVersion: 1, keyId: null }], embedding: null, shingles: null, keyId: null });
});

test("a list without vectors is not used again where a transaction compares meanings", migrationDbTest, async t => {
  const store = await open(t);
  await store.remember("alike", alike);
  await store.uow.run(scope.owner, {}, async tx => {
    for (const round of [1, 2]) {
      const { passages } = await snapshotOf(store, tx, { client: "client", sessionId: "session" });
      assert.equal(passages.some(({ fact }) => fact.text.embedding), false, `round ${round}`);
      assert.deepEqual((await policyOf(store, tx, alike)).blockedPositions, [0], `round ${round}`);
      assert.deepEqual((await policyOf(store, tx, other)).blockedPositions, [], `round ${round}`);
      const facts = await store.suppressions.factsFor(tx, scope, { memoryId: "alike" });
      assert.equal(facts.length, 1, `round ${round}`);
      assert.equal(facts[0].fact.text.embedding.length, 1536);
    }
  });
});

test("a save still withholds the forgotten text and what means the same", migrationDbTest, async t => {
  const store = await open(t);
  assert.deepEqual((await store.save(`We met today. ${other}`, [other])).saved, [other]);
  assert.deepEqual((await store.save(`We met again. ${alike}`, [alike])).saved, [other]);
  assert.deepEqual((await store.save(forgotten)).saved, [other]);
  assert.deepEqual((await store.save(legacyForgotten)).saved, [other]);
  const { rows } = await store.pool.query("SELECT content FROM raw_messages WHERE user_id = $1 AND content <> ''", [scope.owner]);
  assert.deepEqual(rows.map(({ content }) => content), [`We met today. ${other}`]);
});

test("a card is read without vectors, and a forget compares its memories by meaning", migrationDbTest, async t => {
  const store = await open(t);
  await store.remember("other", other);
  const body = "Notes about the coast.";
  await store.uow.run(scope.owner, {}, tx => store.cards.put(tx, scope, { id: "card", scope, origin: "manual", title: "Coast", body,
    contentHash: createHash("sha256").update(body).digest("hex"), date: null, sourceMessage: null,
    sourceMemories: [{ id: "other", revision: 1 }], sentences: [], stale: [] }));
  store.delivered.length = 0;
  const read = work => store.uow.run(scope.owner, { readOnly: true }, work);
  assert.deepEqual((await read(tx => store.cards.list(tx, scope))).map(({ id }) => id), ["card"]);
  const lists = store.delivered.filter(({ rowCheck }) => !rowCheck);
  assert.notEqual(lists.length, 0);
  assert.deepEqual(lists.filter(({ vector }) => vector), []);

  const { factId } = await store.forget(stairs, "by meaning");
  const stateFor = async factIds => {
    const [{ input }] = await read(tx => store.cards.listForPurge(tx, scope, undefined, { actionId: "by meaning", factIds }));
    return input.memoryStates.get("other").status;
  };
  assert.equal(await stateFor([]), "visible");
  assert.equal(await stateFor([factId]), "suppressed");
  assert.deepEqual(await read(tx => store.cards.list(tx, scope)), []);
});
