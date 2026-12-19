import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test as nodeTest } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { syntheticHooks } from "@cairn-ink/conformance/host-write-hooks";
import { capabilities, CoreError, factIncarnationBody } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { maskMemoryText } from "../../core/src/privacy/text.mjs";
import { buildDocumentCard, documentCardVisible } from "../../core/src/routing/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { captureMaskingHooksTest, captureMaskingTests } from "../../core/test/helpers/service-capture-masking.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const test = (name, run) => nodeTest(name, { ...migrationDbTest, timeout: 180_000 }, run);
const hashSessionKey = (client, sessionId) =>
  createHash("sha256").update(JSON.stringify([client, sessionId])).digest("hex");

// The shared fixture uses one-dimensional embeddings and also seeds one row
// without an embedding. Postgres requires a 1536-dimensional vector for memories.
function hostedEmbedding(embedding) {
  const vector = new Float32Array(1536);
  vector.set(embedding?.vector ?? [1]);
  return { model: embedding?.model ?? "fixture", vector };
}

async function open(t, { capabilities: requested, hooks }, { readableKey = () => true } = {}) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const clock = assemblyClock();
  const key = requested.fingerprintKey ? await userFingerprintKey(randomUUID(), scope.owner, coreFingerprintLabels) : null;
  // readableKey lets a test make the owner's key loader throw at read time, after capture.
  const fingerprintKeys = owner => {
    if (!readableKey()) throw new CoreError("fingerprint_unavailable");
    return owner === scope.owner && key ? [key] : [];
  };
  const contextRead = requested.contextRead ? pg.createPostgresContextReadStore({
    storeId: randomUUID(), cursorKey: randomBytes(32), hashSessionKey, fingerprintKeys }) : undefined;
  const options = { lineageSecret: randomUUID(), now: clock.nowMs, hashSessionKey, nearDuplicate: false, fingerprintKeys };
  const capture = pg.createPostgresCapturePorts(options);
  const memories = pg.createPostgresMemoryStore(options);
  const documentCards = requested.documentCards ? pg.createPostgresDocumentCardStore(options) : undefined;
  const { raw, sessionLineage } = pg.createPostgresRawPorts({ ...options, purgeCards: documentCards?.purgeCards,
    fingerprintKeys: owner => fingerprintKeys(owner).map(key => ({ key, pipeline: "core" })) });
  const storage = {
    name: "postgres",
    // Postgres provides no inspect port, and core requires the inspect capability to match the port.
    capabilities: capabilities({ ...requested, inspect: false, sessionLineage: true, hostWriteHooks: !!hooks }),
    uow: pg.createPostgresUnitOfWork(source),
    keys: { async userKey(owner) {
      if (!readableKey()) throw new CoreError("fingerprint_unavailable");
      return owner === scope.owner ? key : null;
    } },
    ...(contextRead && { contextRead }),
    hashSessionKey: (_scope, client, sessionId) => hashSessionKey(client, sessionId),
    pause: pg.createPostgresPauseStore(),
    ...pg.createPostgresMemoryReads(options),
    lexical: pg.createPostgresMemoryCandidates(options).lexical,
    suppressions: pg.createPostgresSuppressionStore({ ...options, sessionRefs: "hashed" }),
    sessionLineage,
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    capture: { ...capture, finish(tx, lease, items) {
      return capture.finish(tx, lease, items.map(item => ({ ...item, embedding: hostedEmbedding(item.embedding) })));
    } },
    memories: { ...memories,
      insert(tx, scope, row, ...rest) {
        return memories.insert(tx, scope, { ...row, embedding: hostedEmbedding(row.embedding) }, ...rest);
      },
      replaceContent(tx, scope, id, revision, row, ...rest) {
        return memories.replaceContent(tx, scope, id, revision, { ...row, embedding: hostedEmbedding(row.embedding) }, ...rest);
      },
    },
    ...(documentCards && { documentCards: { ...documentCards, put(tx, scope, card, embedding) {
      return documentCards.put(tx, scope, card, embedding && hostedEmbedding(embedding));
    } } }),
    ...(hooks && { hostWriteHookPort: pg.createPostgresHostWriteHookPort({
      context: new AsyncLocalStorage(), rawVisibility: options,
    }) }),
  };
  return { storage, clock, pool, key,
    documentCardSessionKey: ({ client, sessionId }) => hashSessionKey(client, sessionId),
    async stored() {
      const { rows } = await pool.query("SELECT message_id, content FROM raw_messages WHERE user_id = $1", [scope.owner]);
      return Object.fromEntries(rows.map(({ message_id, content }) => [message_id, content]));
    },
  };
}

captureMaskingTests(test, "Postgres", open);
captureMaskingHooksTest(test, open, syntheticHooks);

// Postgres-specific keyed cases. Hosted Postgres runs with fingerprint keys; the shared helper uses keyless facts.
// A keyed forget also stores character shingles, and core treats a message as an original match when it contains
// at least 60% of them. The masked-only message therefore keeps its masked span large: its original spelling
// shares about half of the forgotten spelling's shingles, and only its masked spelling equals the forgotten text.
const event = { client: "client", sessionId: "studio-turn", eventId: "studio-event" };
const turn = [
  { id: "m-hidden", role: "user", content: "Kiln contact: fixture@example.net", occurredAtMs: 1 },
  { id: "m-glaze", role: "user", content: "The glazing schedule starts on Monday.", occurredAtMs: 2 },
  { id: "m-clay", role: "user", content: "Clay deliveries arrive at noon.", occurredAtMs: 3 },
  { id: "m-door", role: "user", content: "The studio door sticks in winter.", occurredAtMs: 4 },
  { id: "m-brush", role: "user", content: "Brushes are stored in the cabinet.", occurredAtMs: 5 },
];
const clearIds = turn.slice(1).map(({ id }) => id).sort();
const hiddenFragments = [turn[0].content, "fixture@example.net", "kiln contact"];
const memorySource = { kind: "mcp", client: null, sessionId: null };
const embedding1536 = (axis = 0) => Float32Array.from({ length: 1536 }, (_, i) => Number(i === axis));
const settle = promise => promise.then(value => ({ value }), error => ({ error: error?.code ?? String(error) }));
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };

/** Capture the five-message turn for a keyed owner after forgetting the masked spelling of its first message. */
async function keyedCapture(t) {
  let keyReadable = true;
  const requests = [];
  const { storage, clock, pool, key, stored } = await open(t, {
    capabilities: { rawArchive: true, documentCards: true, fingerprintKey: true, contextRead: true,
      embeddingRequiredOnInsert: false, inspect: false },
  }, { readableKey: () => keyReadable });
  const service = createMemoryService({ storage, clock, gate: { assertOpen() {} },
    tokens: { countTokens: () => 1 }, contextReadCounter: { count: text => text.length },
    contextReadFormat: ({ items }) => JSON.stringify(items),
    documentCardSessionKey: ({ client, sessionId }) => hashSessionKey(client, sessionId),
    config: { rawCapture: { enabled: false }, documentCards: { enabled: false }, explicitWindowFence: { enabled: false } },
    model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1, async call(stage, { input }) {
      requests.push({ stage, input });
      return { items: [] };
    } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) { return texts.map(() => embedding1536()); } },
  });
  const write = work => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  const [hidden] = turn;
  // Forget the masked spelling; core writes a keyed, marked text fact.
  const forgotten = maskMemoryText(hidden.content);
  assert.notEqual(forgotten, hidden.content);
  const textHash = "sha256:" + (await coreDigest(forgotten)).value;
  const { id } = await write(tx => storage.memories.insert(tx, scope, { text: forgotten, textHash, kind: "fact",
    // Its own vector axis keeps the forgotten memory away from the saves below.
    origin: "explicit", confidence: 1, source: memorySource, embedding: { model: "fixture", vector: embedding1536(1) } }, [], 1));
  assert.equal((await service.forget(scope, id, memorySource)).status, "forgotten");
  const { rows: facts } = await pool.query(`SELECT body FROM core_suppression_facts WHERE user_id = $1 AND kind = 'text'`,
    [scope.owner]);
  assert.ok(facts.some(({ body }) => body.text.maskedSpans !== undefined && body.text.keyId === key.id));
  const { passages } = await read(tx => storage.suppressions.snapshot(tx, scope, {}));
  assert.ok(passages.some(({ fact }) => fact.text?.keyId === key.id && Array.isArray(fact.text.shingles)));

  assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages: turn }), { status: "accepted" });
  assert.equal((await service.runCapture(scope, event)).status, "done");
  const sent = requests.filter(({ stage }) => stage === "extract").flatMap(({ input }) => input.messages.map(({ content }) => content));
  assert.deepEqual(sent.toSorted(), turn.slice(1).map(({ content }) => content).sort(),
    "only the clear messages are sent to the model");

  // Evidence that would come from the masked-only message: a memory with its receipt and a router card from it.
  const saved = await service.save(scope, "Kiln maintenance happens monthly.", memorySource, "fact", {
    receipt: { client: event.client, sessionId: event.sessionId, messageId: hidden.id, role: "user", occurredAtMs: 1 } });
  assert.equal(saved.status, "suppressed");
  const { rows: retained } = await pool.query(`SELECT m.id, m.text FROM memories m
    JOIN core_memory_receipts r ON (r.user_id, r.memory_id) = (m.user_id, m.id)
    WHERE m.user_id = $1 AND r.client = $2 AND r.session_id = $3 AND r.message_id = $4`,
  [scope.owner, event.client, event.sessionId, hidden.id]);
  assert.equal(retained.length, 1);
  const [{ id: savedId, text }] = retained;
  assert.equal(text, "Kiln maintenance happens monthly.");
  for (const marker of [savedId, text, hidden.content]) assert.ok(!JSON.stringify(saved).includes(marker));
  const control = await service.save(scope, "Kiln shelves are cleaned weekly.", memorySource, "fact");
  assert.equal(control.status, "saved");
  async function routerCard(message) {
    // The Postgres card store checks router card ids against its default canonical session key.
    const { card } = await buildDocumentCard(message, { scope, client: event.client,
      canonicalSessionKey: JSON.stringify([event.client, event.sessionId]) });
    assert.ok(card);
    const record = { id: card.id, scope, origin: "router", title: card.title, body: card.body,
      contentHash: "sha256:" + await sha256Hex(card.body), date: null, sourceMemories: [], sentences: [], stale: [],
      sourceMessage: { client: event.client, sessionId: event.sessionId, messageId: message.id } };
    assert.equal((await write(tx => storage.documentCards.put(tx, scope, record,
      { model: "fixture", vector: embedding1536() }))).status, "inserted");
    return record;
  }
  const card = await routerCard(hidden);
  const clearCard = await routerCard(turn[1]);
  const hostedRead = pg.createHostedContextRead(service);
  return {
    storage, stored, card, clearCard, savedId, controlId: control.item.id,
    loseKey() { keyReadable = false; },
    listed: () => settle(service.listRawMessages(scope, { limit: 10 })
      .then(({ items }) => items.map(({ messageId }) => messageId).sort())),
    find: word => settle(service.find(scope, word, { kinds: ["raw"], limit: 8 })
      .then(({ raw }) => raw.map(({ messageId }) => messageId))),
    // Hosted Postgres Context Read: memory items only, with raw: false.
    hostedRead: word => settle(hostedRead(scope.owner, { query: word, maxItems: 8, maxTokens: 1000 })),
    // The same request through the service, so receipt coverage and diagnostics are checked too.
    serviceRead: word => settle(service.readContext(readSet, { query: word, representation: "memory-compact-v1",
      raw: false, intent: "current", types: ["memory"], budget: { maxItems: 8, maxTokens: 1000 } })),
    // Compact representations are memory-only, so the card request uses the default representation.
    cardRead: () => settle(service.readContext(readSet, { query: "kiln", raw: false, intent: "current", types: ["card"],
      budget: { maxItems: 5, maxTokens: 1000 } })),
    // Postgres card delivery reads and the card verdict they use.
    cardGet: ({ id }) => settle(read(async tx => (await storage.documentCards.get(tx, scope, id))?.id ?? null)),
    cardList: () => settle(read(async tx => (await storage.documentCards.list(tx, scope)).map(({ id }) => id).sort())),
    cardVerdict: ({ id }) => read(async tx => {
      const [input] = await storage.documentCards.visibilityInputs(tx, scope, [{ type: "card", id, namespace: null }]);
      const { visible, reason, disposition } = await documentCardVisible({ ...input, requestedScope: scope });
      return { visible, reason, disposition };
    }),
  };
}

const delivers = (outcome, fragments) => {
  const text = JSON.stringify(outcome).toLowerCase();
  return fragments.filter(fragment => text.includes(fragment.toLowerCase()));
};

for (const keyMode of ["keyed", "key unreadable at read time"]) {
  const readable = keyMode === "keyed";
  test(`Postgres ${keyMode}: a masked-only message captured in a five-message turn is stored and hidden on every read`, async t => {
    const f = await keyedCapture(t);
    if (!readable) f.loseKey();
    await t.test("Raw storage keeps the masked-only message intact", async () => {
      assert.deepEqual(await f.stored(), Object.fromEntries(turn.map(({ id, content }) => [id, content])));
    });
    await t.test("listRawMessages", async () => {
      const listed = await f.listed();
      t.diagnostic(`listRawMessages (${keyMode}): ${JSON.stringify(listed)}`);
      assert.ok(!JSON.stringify(listed).includes("m-hidden"));
      // With a keyed text fact present, every Raw text check needs the owner's key; unavailable hides every row.
      assert.deepEqual(listed, { value: readable ? clearIds : [] });
    });
    await t.test("find (MemoryService.find, kinds [\"raw\"])", async () => {
      const hidden = await f.find("kiln");
      const clear = await f.find("glazing");
      t.diagnostic(`find (${keyMode}): kiln ${JSON.stringify(hidden)}, glazing ${JSON.stringify(clear)}`);
      assert.deepEqual(hidden, { value: [] });
      assert.deepEqual(clear, { value: readable ? ["m-glaze"] : [] });
    });
    await t.test("Context Read", async () => {
      // The Postgres Context Read store has no Raw channel, so Context Read never serves Raw turns here.
      assert.equal(f.storage.contextRead.raw, undefined);
      assert.notEqual(f.storage.capabilities.contextRawRead, true);
      const hosted = await f.hostedRead("kiln");
      const full = await f.serviceRead("kiln");
      t.diagnostic(`hosted Context Read (${keyMode}): ${JSON.stringify(hosted)}`);
      for (const outcome of [hosted, full]) assert.deepEqual(delivers(outcome, hiddenFragments), [], JSON.stringify(outcome));
      // Positive control: a clear memory without a receipt is delivered by the same read. Memory reads compare the
      // digests stored with each memory row and load no key, so this holds when the key is unreadable too.
      assert.ok(hosted.value.memories.some(({ id }) => id === f.controlId), JSON.stringify(hosted));
      assert.ok(full.value.assembly.items.some(({ body }) => body === "Kiln shelves are cleaned weekly."));
      t.diagnostic(`memory with the masked-only receipt delivered (${keyMode}): ${
        hosted.value.memories.some(({ id }) => id === f.savedId)}`);
      // Postgres Context Read refuses card evidence, so no card text reaches it.
      const cards = await f.cardRead();
      assert.deepEqual(delivers(cards, hiddenFragments), []);
      assert.deepEqual(cards, { error: "capability_unavailable" });
    });
    await t.test("card delivery (document card get and list)", async () => {
      const verdicts = { hidden: await f.cardVerdict(f.card), clear: await f.cardVerdict(f.clearCard) };
      t.diagnostic(`card verdicts (${keyMode}): ${JSON.stringify(verdicts)}`);
      assert.equal(verdicts.hidden.visible, false);
      if (readable) assert.equal(verdicts.hidden.disposition, "masked-only");
      if (readable) {
        assert.deepEqual(await f.cardGet(f.card), { value: null });
        assert.deepEqual(await f.cardGet(f.clearCard), { value: f.clearCard.id });
        assert.deepEqual(await f.cardList(), { value: [f.clearCard.id] });
      } else {
        // Card get and list load the owner's key whenever the owner has text facts; an unreadable key rejects the
        // whole read, so no card is delivered.
        const unavailable = { error: "fingerprint_unavailable" };
        assert.deepEqual([await f.cardGet(f.card), await f.cardGet(f.clearCard), await f.cardList()],
          [unavailable, unavailable, unavailable]);
      }
    });
  });
}

test("Postgres: an unmarked fact adds no signatures to a capture over a fact-free control", async t => {
  const counts = {};
  for (const facts of ["none", "unmarked"]) {
    const { storage, clock } = await open(t, { capabilities: { rawArchive: true, fingerprintKey: false,
      embeddingRequiredOnInsert: false, inspect: false } });
    const service = createMemoryService({ storage, clock, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
      config: { rawCapture: { enabled: false }, explicitWindowFence: { enabled: false } },
      model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1,
        async call() { return { items: [{ content: turn[1].content, kind: "fact", confidence: 1, sourceIndices: [0] }] }; } },
      embedder: { model: "fixture", dimensions: 1, async embed(texts) { return texts.map(() => Float32Array.of(1)); } },
    });
    if (facts === "unmarked") {
      const fact = { ...scope, origin: "forget", kind: "text", mode: "exact", actionId: "text",
        text: { digests: [await coreDigest("The workshop closes for inventory.")] } };
      await storage.uow.run(scope.owner, { pauseLock: true }, async tx =>
        storage.suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
    }
    const sign = t.mock.method(globalThis.crypto.subtle, "sign");
    try {
      assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages: [turn[1]] }), { status: "accepted" });
      const result = await service.runCapture(scope, event);
      assert.equal(result.status, "done");
      assert.equal(result.result.memories.length, 1);
      counts[facts] = sign.mock.callCount();
    } finally {
      sign.mock.restore();
    }
  }
  t.diagnostic(`signatures: no facts ${counts.none}, unmarked fact ${counts.unmarked}`);
  assert.equal(counts.unmarked, counts.none);
});
