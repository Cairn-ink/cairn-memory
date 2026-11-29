import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { cardVectorPayloadSamples, checkCardVectorDispatch, checkWithheldCardVectorRow, contextReadCardVectorCursorCases }
  from "@cairn-ink/conformance/context-read-card-vector";
import { coreDigest } from "@cairn-ink/core";
import { DOCUMENT_CARD_SEARCH_TEXT_VERSION, buildDocumentCard } from "@cairn-ink/core/routing";
import { createSqliteAdapter, openSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const project = { ...scope, namespace: "workspace" };
const model = "model";
const embedding = { model, vector: Float32Array.from([0.1289, 0.9925, -0.358, -0.7138, 0.0214, 0.539]) };
const vectorBytes = Buffer.alloc(embedding.vector.length * 4);
for (const [i, value] of embedding.vector.entries()) vectorBytes.writeFloatLE(value, i * 4);
const options = { capabilities: { documentCards: true, contextRead: true } };

const factory = {
  name: "sqlite-context-card-vector",
  async open({ capabilities }) {
    const { path, remove } = scratch();
    try {
      const adapter = await openSqliteAdapter(path, { capabilities, monotonicMs: () => 0 });
      return { adapter, nativeErrorMap: {}, busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "hashed",
        harness: {}, async close() {
          try { await adapter.close(); }
          finally { remove(); }
        },
      };
    } catch (error) {
      remove();
      throw error;
    }
  },
};

for (const candidate of contextReadCardVectorCursorCases) {
  test(`${candidate.id} ${candidate.title}`, async () => {
    assert.equal(await runCase(factory, candidate), null);
  });
}

function card(id, overrides = {}) {
  return { id, scope, origin: "manual", title: "Notes", body: "A distant headland.", contentHash: `hash-${id}`,
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [], ...overrides };
}

async function fixture(t, extra) {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  const connection = await openStorage(path);
  storage = createSqliteAdapter(connection, { ...options, ...extra });
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  const write = work => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const put = (record, vector) => write(tx => storage.documentCards.put(tx, record.scope, record, vector));
  const access = (work, writable = false) => (writable ? write : read)(tx => connection.port(tx, scope.owner, { write: writable }, work));
  const stored = () => access(db => db.prepare(`SELECT card_id, model, text_version, content_hash, dimensions, vector
    FROM cairn_document_card_vectors ORDER BY card_id, model`).all());
  const readVector = (depth = 10, call = {}, target = scope, query = embedding.vector) =>
    read(tx => storage.contextRead.cardVector(tx, { owner: scope.owner, namespaces: [target.namespace], accessGenerations: [1] },
      query, model, depth, call));
  return { path, storage, write, put, access, stored, readVector };
}

async function putMemory({ storage, write }, receipts = []) {
  const text = "The source describes a headland.";
  return write(tx => storage.memories.insert(tx, scope, { text, textHash: `sha256:${sha256(text)}`, kind: "fact",
    origin: "explicit", confidence: 1, source: { kind: "import", client: null, sessionId: null }, embedding: null }, receipts, 1));
}

function rawSource(target = scope, sessionId = "root") {
  const source = { client: "fixture", sessionId, messageId: "message" };
  const key = { scope: target, client: source.client, sessionId, eventId: "event", payloadDigest: "a".repeat(64) };
  const message = { id: source.messageId, role: "user", content: "Notes\nA distant headland.", occurredAtMs: 1 };
  return { source, key, message };
}

async function archive({ storage, write }, { key, message }) {
  assert.equal((await write(tx => storage.raw.archive(tx, key, [message]))).archived, 1);
}

async function routerCard({ storage }, { source, key, message }) {
  const { card: built } = await buildDocumentCard(message, { scope: key.scope, client: source.client,
    canonicalSessionKey: storage.hashSessionKey(key.scope, source.client, source.sessionId) });
  return card(built.id, { scope: key.scope, origin: "router", sourceMessage: source });
}

async function expectErased({ path, storage, stored }) {
  assert.equal((await stored()).length, 0);
  await storage.close();
  assert.equal(readFileSync(path).includes(vectorBytes), false);
}

for (const sample of cardVectorPayloadSamples) {
  test(`excludes an injected vector after forgetting ${sample.name}`, async t => {
    const f = await fixture(t);
    const raw = rawSource();
    await archive(f, raw);
    const record = card("notes", { body: sample.body,
      sentences: sample.passageEnd === undefined ? [] : [{ start: 0, end: sample.passageEnd, source: raw.source }] });
    await f.put(record, embedding);
    const [row] = await f.stored();
    assert.ok(row);
    await seedFact(f.storage, { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget-payload",
      text: { digests: [await coreDigest(sample.text(record))] } });
    await f.access(db => db.prepare(`INSERT OR REPLACE INTO cairn_document_card_vectors
      (owner_id, namespace_key, card_id, model, text_version, content_hash, dimensions, vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(...scopeKey(scope), row.card_id, row.model, row.text_version, row.content_hash, row.dimensions, row.vector), true);
    await checkWithheldCardVectorRow(f.storage, scope, embedding);
  });
}

test("the stored-vector probe is scoped to the read set and accepts any model", async t => {
  const f = await fixture(t);
  const probe = (owner, namespaces) => f.storage.uow.run(owner, { readOnly: true }, tx =>
    f.storage.contextRead.cardVectorsStored(tx, { owner, namespaces, accessGenerations: namespaces.map(() => 1) }, {}));
  await f.put(card("unembedded"));
  assert.equal(await probe(scope.owner, [null, project.namespace]), false);
  await f.put(card("embedded", { scope: project }), { ...embedding, model: "other-model" });
  assert.equal(await probe(scope.owner, [null]), false);
  assert.equal(await probe("other", [project.namespace]), false);
  assert.equal(await probe(scope.owner, [null, project.namespace]), true);
});

for (const name of ["stale content hash", "old text version", "non-active card", "usable vector"]) {
  test(`card query dispatch with one stored row (${name})`, async t => {
    const f = await fixture(t, { capabilities: { ...options.capabilities, semanticRetrieval: true }, monotonicMs: () => 0 });
    const record = card("notes");
    await f.put(record);
    await f.access(db => {
      if (name === "non-active card") {
        // Keep the current hash on the hidden card so only its state disqualifies the vector.
        assert.equal(db.prepare(`UPDATE cairn_document_cards SET state = 'hidden', hidden_reason = 'hidden'
          WHERE owner_id = ? AND namespace_key = ? AND id = ?`).run(...scopeKey(scope), record.id).changes, 1);
      }
      const textVersion = DOCUMENT_CARD_SEARCH_TEXT_VERSION - Number(name === "old text version");
      const contentHash = name === "stale content hash" ? "old-hash" : record.contentHash;
      // Version 1 is the first valid version. Seed a retained older row directly.
      if (textVersion < 1) db.exec("PRAGMA ignore_check_constraints = ON");
      try {
        db.prepare(`INSERT INTO cairn_document_card_vectors
          (owner_id, namespace_key, card_id, model, text_version, content_hash, dimensions, vector)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(...scopeKey(scope), record.id, model, textVersion, contentHash, embedding.vector.length, vectorBytes);
      } finally {
        if (textVersion < 1) db.exec("PRAGMA ignore_check_constraints = OFF");
      }
    }, true);
    await checkCardVectorDispatch(f.storage, scope, embedding, name === "usable vector" ? 1 : 0);
  });
}

test("put stores content-bound Float32 bytes and unchanged puts preserve them", async t => {
  const f = await fixture(t);
  const record = card("original");
  assert.equal((await f.put(record, embedding)).status, "inserted");
  assert.equal((await f.put(record)).status, "unchanged");
  const [row, extra] = await f.stored();
  assert.equal(extra, undefined);
  assert.equal(row.card_id, record.id);
  assert.equal(row.model, model);
  assert.equal(row.text_version, DOCUMENT_CARD_SEARCH_TEXT_VERSION);
  assert.equal(row.content_hash, record.contentHash);
  assert.equal(row.dimensions, embedding.vector.length);
  assert.deepEqual(Buffer.from(row.vector), vectorBytes);
  await f.storage.close();
  assert.equal(readFileSync(f.path).includes(vectorBytes), true);
});

test("put validates embedding values and can fill an unchanged card", async t => {
  const f = await fixture(t);
  const record = card("original");
  for (const invalid of [null, { ...embedding, model: "" }, { ...embedding, vector: [] },
    { ...embedding, vector: new Int32Array(3) }, { ...embedding, vector: new Float32Array([NaN]) }]) {
    await assert.rejects(f.put(record, invalid), { code: "invalid_input" });
  }
  assert.equal((await f.put(record)).status, "inserted");
  assert.deepEqual((await f.readVector()).coverage, { eligible: 1, embedded: 0, complete: false });
  assert.equal((await f.put(record, embedding)).status, "unchanged");
  const result = await f.readVector();
  assert.deepEqual(result.coverage, { eligible: 1, embedded: 1, complete: true });
  assert.equal(result.rows[0].ref.revision, 1);
});

for (const [name, change] of [
  ["body", { body: "The headland is closer than it looks." }],
  ["content hash", { contentHash: "new-hash" }],
]) {
  test(`${name} changes remove old card vectors from storage and the database file`, async t => {
    const f = await fixture(t);
    const record = card("edited");
    await f.put(record, embedding);
    await f.put(record, { ...embedding, model: "other-model" });
    assert.equal((await f.stored()).length, 2);
    assert.equal((await f.put({ ...record, ...change })).status, "replaced");
    await expectErased(f);
  });
}

for (const operation of ["hide", "purge", "tombstone"]) {
  test(`${operation} removes card vectors from storage and the database file`, async t => {
    const f = await fixture(t);
    const source = rawSource();
    const record = await routerCard(f, source);
    await archive(f, source);
    await f.put(record, embedding);
    assert.equal((await f.stored()).length, 1);
    const { documentCards } = f.storage;
    await f.write(tx => operation === "hide"
      ? documentCards.hideWhere(tx, scope, { sourceMessage: source.source }, "forget", { retainText: true })
      : operation === "purge" ? documentCards.purgeById(tx, scope, record.id, "forget")
        : documentCards.hide(tx, scope, record.id, "delete"));
    assert.equal((await f.put(record, embedding)).status, "tombstoned");
    await expectErased(f);
  });
}

test("erasing a source Memory removes the card vector and its bytes", async t => {
  const f = await fixture(t);
  const { id, revision } = await putMemory(f);
  const record = card("linked", { sourceMemories: [{ id, revision }] });
  await f.put(record, embedding);
  assert.equal((await f.readVector()).rows[0].ref.id, record.id);
  await f.write(tx => f.storage.memories.erase(tx, scope, id));
  assert.deepEqual((await f.readVector()).coverage, { eligible: 0, embedded: 0, complete: true });
  await expectErased(f);
});

test("an import-denied sentence source erases stored vectors and prevents new vectors", async t => {
  const f = await fixture(t);
  const { source, message } = rawSource();
  const text = "A distant headland.";
  const sentences = [{ start: 0, end: text.length, source }];
  const record = card("bound", { body: text, sentences });
  await f.put(record, embedding);
  assert.equal((await f.stored()).length, 1);

  const { documentCards, raw } = f.storage;
  await f.write(async tx => {
    assert.deepEqual(await raw.importArchive(tx, scope, source, [message], { withheld: [0], forgotten: [0] }),
      { archived: 0, existing: 0, withheld: 1 });
    assert.equal(await f.storage.contextRead.cardVectorsStored(tx,
      { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] }, {}), false);
    assert.equal((await documentCards.put(tx, scope, card("late", { body: text, sentences }), embedding)).status, "inserted");
    assert.equal(await documentCards.putEmbedding(tx, scope, { id: record.id, scope, bodyRevision: 1 }, record.contentHash,
      { ...embedding, dimensions: embedding.vector.length }), "hidden");
  });
  assert.deepEqual((await f.readVector()).rows, []);
  await expectErased(f);
});

test("erasing a receipt-bearing Memory removes a card vector linked only by Raw address", async t => {
  const f = await fixture(t);
  const source = rawSource();
  await archive(f, source);
  const { id } = await f.write(async tx => {
    const { capture } = f.storage;
    const { key, message } = source;
    assert.equal((await capture.admit(tx, key, [message])).status, "admitted");
    const { status, token } = await capture.claim(tx, key, [message], { leaseMs: 100 });
    assert.equal(status, "claimed");
    await capture.assertEligible(tx, key, [0]);
    const content = "The source describes a headland.";
    const result = await capture.finish(tx, token, [{ content, textHash: `sha256:${sha256(content)}`, kind: "fact",
      origin: "explicit", confidence: 1, source: { kind: "capture", client: key.client, sessionId: key.sessionId },
      embedding: null, receipts: [{ ...source.source, role: message.role, occurredAtMs: 1 }] }]);
    return result.memories[0];
  });
  const record = await routerCard(f, source);
  await f.put(record, embedding);
  assert.equal((await f.stored()).length, 1);
  await f.write(tx => f.storage.memories.erase(tx, scope, id));
  await expectErased(f);
});

for (const operation of ["deleteConversation", "eraseSessions", "fenceSession", "rawSpan", "purgeWithheld"]) {
  test(`${operation} removes a Raw source's card vector and its bytes`, async t => {
    const f = await fixture(t);
    const source = rawSource();
    await archive(f, source);
    await f.put(await routerCard(f, source), embedding);
    assert.equal((await f.readVector()).coverage.embedded, 1);
    if (operation === "rawSpan" || operation === "purgeWithheld") {
      const fact = { ...scope, kind: "rawSpan", origin: "forget", actionId: "source-forget",
        sessionKeyHash: f.storage.hashSessionKey(scope, source.source.client, source.source.sessionId),
        messageKey: source.message.id, startUtf16: 0, endUtf16: source.message.content.length,
        contentDigest: sha256(source.message.content) };
      if (operation === "rawSpan") await seedFact(f.storage, fact);
      else await f.write(tx => f.storage.raw.purgeWithheld(tx, scope, [{ fact, factId: "fact", incarnation: "fixture",
        epoch: 1n, createdAtMs: 1 }]));
    } else {
      const { raw } = f.storage;
      await f.write(tx => raw[operation](tx, scope, operation === "eraseSessions" ? [source.source] : source.source));
    }
    await expectErased(f);
  });
}

test("forgetting a Raw root removes the fork's card vector across namespaces", async t => {
  const f = await fixture(t);
  const root = rawSource(scope), fork = rawSource(project, "fork");
  await archive(f, root);
  await f.write(tx => f.storage.raw.recordLineage(tx, root.key, [root.message]));
  await archive(f, fork);
  await f.put(await routerCard(f, fork), embedding);
  assert.equal((await f.readVector(10, {}, project)).coverage.embedded, 1);
  await f.write(tx => f.storage.raw.deleteConversation(tx, scope, root.source));
  assert.deepEqual((await f.readVector(10, {}, project)).coverage, { eligible: 0, embedded: 0, complete: true });
  await expectErased(f);
});

test("recording late Raw lineage removes vectors whose forgotten root becomes known", async t => {
  const f = await fixture(t);
  const root = rawSource(scope), fork = rawSource(project, "fork");
  await archive(f, root);
  await archive(f, fork);
  await f.put(await routerCard(f, fork), embedding);
  await f.write(tx => f.storage.raw.deleteConversation(tx, scope, root.source));
  assert.equal((await f.readVector(10, {}, project)).coverage.embedded, 1);
  await f.write(tx => f.storage.raw.recordLineage(tx, root.key, [root.message]));
  assert.deepEqual((await f.readVector(10, {}, project)).coverage, { eligible: 0, embedded: 0, complete: true });
  await expectErased(f);
});

test("a deny-only import erases a card vector citing the denied source in the same transaction", async t => {
  const f = await fixture(t);
  const { source, message } = rawSource();
  const { raw, contextRead } = f.storage;
  const { id, revision } = await putMemory(f, [
    { ...source, role: message.role, occurredAtMs: message.occurredAtMs },
  ]);
  const record = card("linked", { sourceMemories: [{ id, revision }] });
  await f.put(record, embedding);
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const vector = tx => contextRead.cardVector(tx, readSet, embedding.vector, model, 10, {});
  assert.deepEqual((await f.readVector()).rows.map(({ ref }) => ref.id), [record.id]);
  await f.write(async tx => {
    assert.deepEqual((await vector(tx)).rows.map(({ ref }) => ref.id), [record.id]);
    assert.deepEqual(await raw.recordForgottenImportSources(tx, scope, source, [message], { forgotten: [0] }),
      { denied: 1 });
    assert.equal(await contextRead.cardVectorsStored(tx, readSet, {}), false);
    assert.deepEqual((await vector(tx)).rows, []);
  });
  assert.deepEqual((await f.readVector()).rows, []);
  await expectErased(f);
});

test("coverage ignores hidden, withheld and forgotten-source cards, including unembedded cards", async t => {
  const f = await fixture(t);
  const { id, revision } = await putMemory(f);
  const record = card("linked", { sourceMemories: [{ id, revision }] });
  await f.put(record);
  assert.deepEqual((await f.readVector()).coverage, { eligible: 1, embedded: 0, complete: false });
  await seedFact(f.storage, { ...scope, kind: "identity", actionId: "forget", origin: "forget", memoryId: id });
  assert.deepEqual(await f.readVector(), { rows: [], coverage: { eligible: 0, embedded: 0, complete: true } });

  await f.put(card("visible"), embedding);
  const hiddenSource = rawSource(scope, "hidden"), withheldSource = rawSource(scope, "withheld");
  await archive(f, hiddenSource);
  await archive(f, withheldSource);
  for (const source of [hiddenSource, withheldSource]) await f.put(await routerCard(f, source), embedding);
  await f.write(tx => f.storage.documentCards.hideWhere(tx, scope, { sourceMessage: hiddenSource.source }, "hide", { retainText: true }));
  await f.write(tx => f.storage.raw.archive(tx, withheldSource.key, [{ ...withheldSource.message, content: "Changed Raw content." }]));
  assert.equal((await f.stored()).length, 2);
  const result = await f.readVector();
  assert.deepEqual(result.coverage, { eligible: 1, embedded: 1, complete: true });
  assert.deepEqual(result.rows.map(({ ref }) => ref.id), ["visible"]);
});

test("coverage rejects stale hashes, models, dimensions and text versions", async t => {
  const f = await fixture(t);
  for (const id of ["good", "stale", "model", "dimensions", "version"]) {
    await f.put(card(id), id === "model" ? { ...embedding, model: "another-model" }
      : id === "dimensions" ? { ...embedding, vector: new Float32Array([1]) } : embedding);
  }
  await f.access(db => {
    db.prepare(`UPDATE cairn_document_card_vectors SET content_hash = 'old' WHERE card_id = 'stale'`).run();
    db.prepare(`UPDATE cairn_document_card_vectors SET text_version = ? WHERE card_id = 'version'`)
      .run(DOCUMENT_CARD_SEARCH_TEXT_VERSION + 1);
  }, true);
  const result = await f.readVector();
  assert.deepEqual(result.coverage, { eligible: 5, embedded: 1, complete: false });
  assert.deepEqual(result.rows.map(({ ref }) => ref.id), ["good"]);
});

test("card vectors rank by distance, microsecond time and descending UTF-8 ID, at the current revisions", async t => {
  const f = await fixture(t, { now: () => 1 });
  const same = { model, vector: new Float32Array([1, 0]) };
  for (const id of ["\ue000", "\u{10000}", "latest"]) await f.put(card(id), same);
  await f.put(card("far"), { model, vector: new Float32Array([-1, 0]) });
  await f.put(card("latest", { body: "A new body.", contentHash: "new" }), same);
  await f.access(db => db.prepare("UPDATE cairn_document_cards SET updated_at_us = ? WHERE owner_id = ? AND id = ?")
    .run(9007199254740993n, scope.owner, "latest"), true);
  await f.access(db => db.prepare("UPDATE cairn_document_cards SET updated_at_us = ? WHERE owner_id = ? AND id IN (?, ?)")
    .run(9007199254740992n, scope.owner, "\ue000", "\u{10000}"), true);
  const result = await f.readVector(3, {}, scope, same.vector);
  assert.deepEqual(result.coverage, { eligible: 4, embedded: 4, complete: true });
  assert.deepEqual(result.rows.map(({ ref, distance }) => [ref.id, ref.revision, ref.bodyRevision, distance]),
    [["latest", 2, 2, 0], ["\u{10000}", 1, 1, 0], ["\ue000", 1, 1, 0]]);
  assert.equal((await f.readVector(4, {}, scope, same.vector)).rows[3].distance, 2);
  assert.equal((await f.readVector(0, {}, scope, same.vector)).rows.length, 0);
});

test("card vector deadline and abort discard partially ranked rows on cold and warm calls", async t => {
  let time = 0;
  const f = await fixture(t, { monotonicMs: () => time++ });
  for (const id of ["first", "second", "third"]) await f.put(card(id), embedding);
  time = 0;
  const cold = await f.readVector(10, { deadlineAtMs: 5 });
  assert.deepEqual(cold.rows, []);
  assert.equal(cold.coverage.complete, false);
  assert.ok(time < 9);
  assert.equal((await f.readVector()).coverage.complete, true);
  time = 0;
  const warm = await f.readVector(10, { deadlineAtMs: 3 });
  assert.deepEqual(warm.rows, []);
  assert.equal(warm.coverage.complete, false);
  assert.ok(time < 6);
  const aborted = await f.readVector(10, { signal: AbortSignal.abort() });
  assert.deepEqual(aborted, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
});

test("a card vector read is isolated by owner and namespace", async t => {
  const f = await fixture(t);
  await f.put(card("same"), embedding);
  await f.put(card("same", { scope: project }), { ...embedding, vector: embedding.vector.map(x => -x) });
  const foreign = { ...scope, owner: "other-owner" };
  const other = card("same", { scope: foreign });
  await f.storage.uow.run(foreign.owner, {}, tx => f.storage.documentCards.put(tx, foreign, other, embedding));
  assert.equal((await f.readVector()).rows.length, 1);
  assert.equal((await f.readVector(10, {}, project)).rows[0].distance, 2);
  assert.deepEqual((await f.readVector(10, {}, { ...scope, namespace: "empty" })).coverage,
    { eligible: 0, embedded: 0, complete: true });
});
