import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { capabilities, factIncarnationBody } from "../../core/src/index.mjs";
import { buildDocumentCard } from "../../core/src/routing/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresCapturePorts, createPostgresConflictEdgeStore, createPostgresDocumentCardStore, createPostgresFingerprintKeyProvider,
  createPostgresImportStore, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresQuantityLedgerStore, createPostgresRawPorts, createPostgresRawReads,
  createPostgresSupersessionStore, createPostgresSuppressionStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const undoDbTest = { ...migrationDbTest, timeout: 120_000 };
const scope = { owner: "owner", namespace: null };
const client = "export-provider";
const now = Date.UTC(2025, 0, 2);
const sha256Hex = text => createHash("sha256").update(text).digest("hex");
const importEvent = (importId, chat, batch = 0) => ({
  client, sessionId: `${importId}:${chat}`, eventId: `${importId}:${chat}:${batch}`,
});
const turn = (id, content, role = "user", occurredAtMs = now - 1000) => ({ id, content, role, occurredAtMs });
const address = ({ client, sessionId }, { id: messageId }) => ({ client, sessionId, messageId });
const page = { cursor: null, limit: 25 };
const undo = (service, importId) => service.undoImport(scope, { client, importId });
const sessionKey = ({ client, sessionId }) => JSON.stringify([client, sessionId]);
const hashSessionKey = (client, sessionId) => sha256Hex(sessionKey({ client, sessionId }));

async function fixture(t, { captureCards = false, sessionRefs = "plain" } = {}) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const uow = createPostgresUnitOfWork(source);
  const read = body => uow.run(scope.owner, { readOnly: true }, body);
  const write = body => uow.run(scope.owner, { pauseLock: true }, body);
  const keys = createPostgresFingerprintKeyProvider(null, { uow });
  const imports = createPostgresImportStore();
  let outputs = new Map();

  function adapters(lineageSecret, importStore = imports) {
    const options = { lineageSecret, hashSessionKey, nearDuplicate: false };
    const suppressions = createPostgresSuppressionStore({ ...options, sessionRefs });
    const documentCards = createPostgresDocumentCardStore(options);
    const { raw, sessionLineage } = createPostgresRawPorts({ ...options, purgeCards: documentCards.purgeCards });
    const memories = createPostgresMemoryStore({ ...options, purgeCards: documentCards.purgeCards });
    const placement = createPostgresTopicStore({ ...options, documentCards, now: () => now });
    const service = createMemoryService({
      storage: {
        name: "postgres", uow, keys, ...(importStore && { imports: importStore }), memories,
        sessionLineage, documentCards, placement,
        raw: { ...raw, ...createPostgresRawReads(options) },
        quantityLedger: createPostgresQuantityLedgerStore(),
        ...createPostgresMemoryReads(options), ...createPostgresMemoryCandidates(options),
        capture: createPostgresCapturePorts({ ...options, now: () => now }),
        pause: createPostgresPauseStore(),
        suppressions,
        capabilities: capabilities({ rawArchive: true, sessionLineage: true, quantityLedger: true,
          embeddingRequiredOnInsert: true, documentCards: true, placement: true, nearDuplicate: false }),
      },
      config: { documentCards: { enabled: captureCards } },
      documentCardSessionKey: sessionKey,
      clock: { nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex,
        hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex") },
      gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
      model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1,
        async call(stage, { input }) {
          assert.equal(stage, "extract");
          return { items: input.messages.flatMap(({ content, index }, position) => outputs.has(content)
            ? [{ content: outputs.get(content), kind: "fact", confidence: 1, sourceIndices: [index ?? position] }]
            : []) };
        },
      },
      embedder: { model: "fixture", dimensions: 1536,
        async embed(texts) { return texts.map(() => Float32Array.of(1, ...Array(1535).fill(0))); } },
    });
    async function capture(event, messages, extracted = []) {
      outputs = new Map(extracted);
      const admitted = await service.enqueueCapture(scope, { ...event, messages });
      if (admitted.status !== "accepted") return admitted;
      return service.runCapture(scope, event);
    }
    return { service, memories, documentCards, placement, capture, suppressions };
  }
  const initial = adapters("fixture-lineage-initial");
  const card = (id, body, sourceMessage, sourceMemories = []) => ({
    id, scope, origin: sourceMessage ? "router" : "manual", title: body, body,
    contentHash: sha256Hex(body), date: null, sourceMessage, sourceMemories, sentences: [], stale: [],
  });
  const putCard = async value => {
    assert.equal((await write(tx => initial.documentCards.put(tx, scope, value))).status, "inserted");
    return value;
  };
  const placeCards = (cards, items) => write(async tx => {
    const { indexRevision } = await initial.placement.catalog(tx, scope, page);
    return initial.placement.applyCardPlacement(tx, scope, {
      indexRevision, cards: cards.map(({ id: cardId, contentHash }) => ({ cardId, contentHash })),
    }, { items });
  });
  const placeCard = async (value, title) => {
    const { createdTopics } = await placeCards([value],
      [{ cardId: value.id, parentIds: [], newL1: { title, parentL2Ids: [] } }]);
    assert.equal(createdTopics.length, 1);
    return createdTopics[0].id;
  };
  const importCard = async (event, message, links) => {
    const { card: canonical } = await buildDocumentCard(message,
      { scope, client: event.client, canonicalSessionKey: sessionKey(event) });
    return putCard(card(canonical.id, message.content, address(event, message), links));
  };
  const attach = (id, event, message) => write(tx => initial.memories.touchDuplicate(tx, scope, id,
    [{ ...address(event, message), occurredAtMs: message.occurredAtMs, role: message.role }], { confidence: 1 }, now));
  const forget = async id => assert.equal((await initial.service.forget(scope, id, {
    kind: "mcp", client: null, sessionId: null,
  })).status, "forgotten");
  return { pool, read, write, ...initial, rotated: () => adapters("fixture-lineage-rotated"),
    withoutImports: () => adapters("fixture-lineage-initial", null).service,
    card, putCard, importCard, placeCard, placeCards, attach, forget };
}

async function captureMemory(f, event, messages, text = messages[0].content) {
  const result = await f.capture(event, messages, [[messages[0].content, text]]);
  assert.equal(result.status, "done", result.code);
  assert.equal(result.result.memories.length, 1);
  return result.result.memories[0];
}

async function topicTitles(f, topic) {
  return f.read(async tx => ({
    members: (await f.placement.members(tx, scope, topic, page)).topic.title,
    list: (await f.placement.list(tx, scope, page)).items.find(item => item.id === topic)?.title,
    catalog: (await f.placement.catalog(tx, scope, page)).items.find(item => item.id === topic)?.title,
  }));
}

function forgetSession(f, event, sessionRefs) {
  const session = sessionRefs === "hashed"
    ? { client: event.client, sessionKeyHash: hashSessionKey(event.client, event.sessionId) }
    : { client: event.client, sessionId: event.sessionId };
  const fact = { ...scope, kind: "session", origin: "forget", actionId: "forget-session", session };
  return f.write(tx => f.suppressions.writeFact(tx, fact, sha256Hex(factIncarnationBody(fact))));
}

const memoryRead = (f, id) => f.service.read(scope, { type: "memory", id });

async function assertSentenceAbsentFromStorage(f, sentence, expectedRaw = 0) {
  const { rows: [counts] } = await f.pool.query(`SELECT
    (SELECT count(*)::int FROM raw_messages WHERE strpos(content, $1) > 0) AS raw,
    (SELECT count(*)::int FROM memories WHERE strpos(text, $1) > 0) AS memories,
    (SELECT count(*)::int FROM document_cards WHERE strpos(body, $1) > 0 OR strpos(title, $1) > 0) AS cards,
    (SELECT count(*)::int FROM core_document_card_amendments
      WHERE strpos(sentence, $1) > 0 OR strpos(quote, $1) > 0) AS amendments`, [sentence]);
  assert.deepEqual(counts, { raw: expectedRaw, memories: 0, cards: 0, amendments: 0 });
}

const pluginEvent = id => ({ client: "plugin", sessionId: id, eventId: id });
const linkMemory = (f, card, link) => f.write(tx => f.documentCards.linkMemories(tx, scope, card.id, [link]));

const forgetTables = [
  "core_suppression_facts", "core_fact_digests", "core_forgotten_sources", "capture_raw_fences",
  "suppressions", "memory_forget_log",
];
const quoteIdentifier = name => '"' + name.replaceAll('"', '""') + '"';

async function countsIn(pool, tables) {
  const counts = await Promise.all(tables.map(async table => {
    const { rows: [row] } = await pool.query(`SELECT count(*)::int AS count FROM ${quoteIdentifier(table)}`);
    return [table, row.count];
  }));
  return Object.fromEntries(counts);
}

async function importReferenceCounts(pool, importId, memoryIds) {
  const { rows: tables } = await pool.query(`SELECT table_name, array_agg(column_name::text) AS columns
    FROM information_schema.columns WHERE table_schema = 'public' GROUP BY table_name HAVING
      bool_or(column_name IN ('memory_id', 'source_memories'))
      OR (bool_or(column_name = 'client') AND bool_or(column_name = 'session_id'))
      OR (bool_or(column_name = 'source_client') AND bool_or(column_name = 'source_session_id'))`);
  const counts = new Map();
  for (const { table_name: table, columns } of tables) {
    if (forgetTables.includes(table) || table === "capture_raw_lineage") continue;
    const conditions = [];
    const values = [];
    const parameter = value => "$" + values.push(value);
    if (columns.includes("memory_id")) {
      conditions.push(`memory_id = ANY(${parameter(memoryIds)}::text[])`);
    }
    if (columns.includes("source_memories")) {
      conditions.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(source_memories::jsonb) AS link
        WHERE link->>'id' = ANY(${parameter(memoryIds)}::text[]))`);
    }
    for (const prefix of ["", "source_"]) {
      if (columns.includes(prefix + "client") && columns.includes(prefix + "session_id")) {
        conditions.push(`${prefix}client = ${parameter(client)}
          AND starts_with(${prefix}session_id, ${parameter(importId + ":")})`);
      }
    }
    const { rows: [row] } = await pool.query(`SELECT count(*)::int AS count FROM ${quoteIdentifier(table)}
      WHERE (${conditions.join(" OR ")}) ${table === "topic_title_sources" ? "AND memory_revision <> 0" : ""}`, values);
    counts.set(table, row.count);
  }
  return Object.fromEntries(counts);
}

async function seedQuantity(pool, memoryId, sourceMessage, key) {
  await pool.query(`INSERT INTO core_quantity_ledger (user_id, memory_id, receipt_id,
    source_client, source_session_id, source_message_id, ledger_key, text_hash, date_ms, ordinal, kind,
    measure, category, value, unit, quantity_group, period, comparator)
    VALUES ($1, $2, $3, $4, $5, $6, $3, 'hash', $7, 0, 'fact', '"length"', '""', 1, '"m"', 'length', '', '')`,
  [scope.owner, memoryId, key, sourceMessage?.client, sourceMessage?.sessionId, sourceMessage?.messageId, now]);
}

test("undo removes import outputs and active schema references with one index advance per chunk", undoDbTest, async t => {
  const f = await fixture(t);
  const imported = importEvent("first", "a");
  const message = turn("plant", "The fern is on the windowsill.");
  const amendmentMessage = turn("sun", "It gets morning sun.");
  const memory = await captureMemory(f, imported, [message, amendmentMessage]);
  const orphanId = "orphan-memory";
  await f.pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role)
    VALUES ($1, $2, $3, $4, $5, 'user')`, [scope.owner, orphanId, client, imported.sessionId, message.id]);
  const outside = pluginEvent("outside");
  const outsideMessage = turn("other", "The rose gets afternoon sun.");
  const survivor = await captureMemory(f, outside, [outsideMessage]);
  await seedQuantity(f.pool, survivor.id, address(imported, message), "source");
  await seedQuantity(f.pool, memory.id, null, "memory");
  await seedQuantity(f.pool, survivor.id, address(outside, outsideMessage), "unrelated");
  const conflict = createPostgresConflictEdgeStore();
  assert.deepEqual(await f.write(tx => conflict.insert(tx, scope, {
    left: memory, right: survivor, relation: "contradicts", source: "explicit-hint",
  }, now)), { inserted: true });
  const card = await f.importCard(imported, message, [memory]);
  const topic = await f.placeCard(card, "Fern care");
  await f.write(async tx => {
    const { indexRevision } = await f.placement.catalog(tx, scope, page);
    await f.placement.applyPlacement(tx, scope, {
      indexRevision, memoryRevisions: [{ memoryId: memory.id, revision: memory.revision }],
    }, { items: [{ memoryId: memory.id, parentIds: [topic] }] });
    assert.equal((await f.documentCards.amend(tx, scope, card.id, {
      amendmentId: "sun", date: "2025-01-02", sentence: amendmentMessage.content, quote: amendmentMessage.content,
      sourceMessage: address(imported, amendmentMessage),
    })).status, "inserted");
  });
  for (let index = 0; index < 50; index++) {
    const event = importEvent("first", `queued-${index}`);
    const result = await f.service.enqueueCapture(scope, { ...event, messages: [turn("queued", "A queued message.")] });
    assert.equal(result.status, "accepted");
  }

  const census = () => importReferenceCounts(f.pool, "first", [memory.id, orphanId]);
  const beforeReferences = await census();
  const outputTables = ["capture_events", "core_memory_receipts", "core_quantity_ledger", "document_cards",
    "core_document_card_amendments", "memories", "memory_placements", "memory_topics", "raw_messages", "topic_title_sources"];
  for (const table of outputTables) assert.ok(beforeReferences[table] > 0, table);
  const forgetState = () => countsIn(f.pool, forgetTables);
  const beforeForget = await forgetState();
  assert.deepEqual(Object.values(beforeForget), forgetTables.map(() => 0));
  const state = async () => (await f.pool.query("SELECT index_revision::int, fact_epoch FROM core_owner_state")).rows[0];
  const before = await state();
  assert.deepEqual(await undo(f.service, "first"), {
    sessions: 51, chunks: 2, rawDeleted: 2, receiptsDeleted: 2, memoriesDeleted: 1, memoriesRepointed: 0,
    cardsDeleted: 1, amendmentsDeleted: 1, eventsDeleted: 51, eventMessagesBlanked: 0,
  });
  assert.deepEqual(await state(), { index_revision: before.index_revision + 2, fact_epoch: before.fact_epoch });
  assert.deepEqual(await forgetState(), beforeForget);
  assert.deepEqual(await countsIn(f.pool, ["card_placements", "card_topics", "memory_conflicts"]), {
    card_placements: 0, card_topics: 0, memory_conflicts: 0,
  });
  assert.deepEqual((await f.pool.query("SELECT ledger_key FROM core_quantity_ledger")).rows, [{ ledger_key: "unrelated" }]);
  assert.deepEqual((await f.pool.query("SELECT memory_revision FROM topic_title_sources WHERE memory_id = $1",
    [memory.id])).rows, [{ memory_revision: 0 }]);
  assert.equal((await undo(f.service, "first")).chunks, 0);
  assert.deepEqual(await state(), { index_revision: before.index_revision + 2, fact_epoch: before.fact_epoch });
  assert.deepEqual(await census(), Object.fromEntries(Object.keys(beforeReferences).map(table => [table, 0])));
});

test("undo repoints a surviving memory to its oldest remaining receipt", undoDbTest, async t => {
  const f = await fixture(t);
  const imported = importEvent("first", "chat");
  const text = "The archive is on the second floor.";
  const memory = await captureMemory(f, imported, [turn("source", text)]);
  const newer = pluginEvent("a-newer");
  const older = pluginEvent("z-older");
  for (const [event, time] of [[newer, now - 500], [older, now - 2000]]) {
    const duplicate = await captureMemory(f, event, [turn("copy", text, "user", time)]);
    assert.equal(duplicate.id, memory.id);
  }
  assert.equal((await f.read(tx => f.memories.get(tx, scope, memory.id))).source.sessionId, imported.sessionId);
  const result = await undo(f.service, "first");
  assert.equal(result.memoriesDeleted, 0);
  assert.equal(result.memoriesRepointed, 1);
  const row = await f.read(tx => f.memories.get(tx, scope, memory.id));
  assert.equal(row.text, text);
  assert.deepEqual({ client: row.source.client, sessionId: row.source.sessionId },
    { client: older.client, sessionId: older.sessionId });
  const { rows } = await f.pool.query("SELECT session_id FROM core_memory_receipts WHERE memory_id = $1 ORDER BY session_id",
    [memory.id]);
  assert.deepEqual(rows.map(row => row.session_id), [newer.sessionId, older.sessionId]);
});

test("undo hides the title opened by an import card whose source memory survives", undoDbTest, async t => {
  const f = await fixture(t);
  const imported = importEvent("first", "workshop");
  const outside = { client: "plugin", sessionId: "workshop", eventId: "outside" };
  const message = turn("imported", "The workshop has a new lathe.");
  const other = turn("outside", "The lathe was inspected on Tuesday.");
  const { id } = await captureMemory(f, imported, [message]);
  assert.equal((await f.capture(outside, [other])).status, "done");
  await f.attach(id, outside, other);
  const { revision } = await f.read(tx => f.memories.get(tx, scope, id));
  const card = await f.importCard(imported, message, [{ id, revision }]);
  const title = "The workshop's new lathe";
  const topic = await f.placeCard(card, title);
  assert.deepEqual(await topicTitles(f, topic), { members: title, list: title, catalog: title });

  const result = await undo(f.service, "first");
  assert.equal(result.cardsDeleted, 1);
  assert.equal((await f.read(tx => f.memories.get(tx, scope, id))).source.sessionId, outside.sessionId);
  assert.deepEqual(await topicTitles(f, topic), { members: null, list: undefined, catalog: null });
});

test("undo retires a title when the card has gained links since opening the topic", undoDbTest, async t => {
  const f = await fixture(t);
  const first = await captureMemory(f, pluginEvent("bench"), [turn("bench", "The bench is made of oak.")]);
  const second = await captureMemory(f, pluginEvent("vise"), [turn("vise", "The vise has brass jaws.")]);
  const imported = importEvent("first", "workshop");
  const message = turn("notes", "Here are the workshop notes.");
  assert.equal((await f.capture(imported, [message])).status, "done");
  const card = await f.importCard(imported, message, [first]);
  const title = "Oak bench";
  const topic = await f.placeCard(card, title);
  assert.equal((await linkMemory(f, card, second)).status, "linked");
  assert.deepEqual(await topicTitles(f, topic), { members: title, list: title, catalog: title });

  await undo(f.service, "first");
  assert.deepEqual(await topicTitles(f, topic), { members: null, list: undefined, catalog: null });
});

test("undo retires a title after a source hidden at placement is linked", undoDbTest, async t => {
  const f = await fixture(t);
  const first = await captureMemory(f, pluginEvent("bench"), [turn("bench", "The bench is made of oak.")]);
  const hidden = await captureMemory(f, pluginEvent("vise"), [turn("vise", "The vise has brass jaws.")]);
  const supersessions = createPostgresSupersessionStore();
  await f.write(tx => supersessions.markHistorical(tx, scope, hidden.id, now));
  const { rows: [historical] } = await f.pool.query("SELECT currentness, revision FROM memories WHERE id = $1", [hidden.id]);
  assert.equal(historical.currentness, "historical");
  const imported = importEvent("first", "workshop");
  const message = turn("notes", "Here are the workshop notes.");
  assert.equal((await f.capture(imported, [message])).status, "done");
  const card = await f.importCard(imported, message, [first]);
  const title = "Workshop bench";
  const topic = await f.placeCard(card, title);
  assert.equal((await topicTitles(f, topic)).catalog, title);
  assert.equal((await linkMemory(f, card, { id: hidden.id, revision: historical.revision })).status, "linked");
  const { rows } = await f.pool.query("SELECT source_memories FROM document_cards WHERE id = $1", [card.id]);
  assert.ok(rows[0].source_memories.some(source => source.id === hidden.id));

  await undo(f.service, "first");
  assert.deepEqual(await topicTitles(f, topic), { members: null, list: undefined, catalog: null });
});

test("undo retires both levels opened in a shared batch and preserves an older title", undoDbTest, async t => {
  const f = await fixture(t);
  const bench = await captureMemory(f, pluginEvent("bench"), [turn("bench", "The bench is made of oak.")]);
  const vise = await captureMemory(f, pluginEvent("vise"), [turn("vise", "The vise has brass jaws.")]);
  const olderCard = await f.putCard(f.card("older", "Older bench notes", null, [bench]));
  const olderTitle = "Older bench";
  const olderTopic = await f.placeCard(olderCard, olderTitle);
  const other = await f.putCard(f.card("outside", "Vise maintenance", null, [vise]));
  const imported = importEvent("first", "workshop");
  const message = turn("notes", "Here are the workshop notes.");
  assert.equal((await f.capture(imported, [message])).status, "done");
  const card = await f.importCard(imported, message, [bench]);
  const titles = ["Woodworking", "Workshop equipment"];
  const { createdTopics } = await f.placeCards([card, other], [card, other].map(({ id: cardId }) => ({
    cardId, parentIds: [], newL1: { title: titles[1], parentL2Ids: [], newL2Title: titles[0] },
  })));
  assert.deepEqual(createdTopics.map(({ level }) => level), ["L2", "L1"]);
  for (const { id, title } of createdTopics) {
    assert.deepEqual(await topicTitles(f, id), { members: title, list: title, catalog: title });
  }
  const { rows: [dates] } = await f.pool.query(`SELECT t.created_at < c.created_at AS older
    FROM topics t CROSS JOIN document_cards c WHERE t.id = $1 AND c.id = $2`, [olderTopic, card.id]);
  assert.equal(dates.older, true);

  await undo(f.service, "first");
  const remaining = await Promise.all(createdTopics.map(({ id }) => topicTitles(f, id)));
  assert.deepEqual(await topicTitles(f, olderTopic), { members: olderTitle, list: olderTitle, catalog: olderTitle });
  assert.deepEqual(await f.read(tx => f.placement.forCard(tx, scope, other.id)), [createdTopics[1].id]);
  assert.deepEqual(remaining, createdTopics.map(() => ({ members: null, list: null, catalog: null })));
  const { rows: retired } = await f.pool.query(`SELECT memory_revision FROM topic_title_sources WHERE topic_id = ANY($1)`,
  [createdTopics.map(({ id }) => id)]);
  assert.deepEqual(retired.map(({ memory_revision }) => memory_revision), [0, 0, 0, 0]);
});

test("forget across clients remains effective when a receipted import is undone and replayed", undoDbTest, async t => {
  const f = await fixture(t, { captureCards: true });
  const imported = importEvent("first", "workshop");
  const control = importEvent("first", "garden");
  const outside = { client: "plugin", sessionId: "workshop", eventId: "outside" };
  const secret = "The hatch opens at eight each morning.";
  const message = turn("plan", "Remember this maintenance plan. " + (secret + " ").repeat(7).trimEnd());
  const neighbor = turn("neighbor", "The hinges were replaced last Friday.");
  const safe = turn("garden", "The garden has two rain barrels.");
  const { id } = await captureMemory(f, outside, [turn("outside", secret)]);
  const duplicate = await captureMemory(f, imported, [message, neighbor], secret);
  assert.equal(duplicate.id, id);
  assert.equal((await f.read(tx => f.memories.get(tx, scope, id))).source.client, outside.client);
  const { rows: receipts } = await f.pool.query("SELECT session_id FROM core_memory_receipts WHERE memory_id = $1", [id]);
  assert.ok(receipts.some(row => row.session_id === imported.sessionId));
  await captureMemory(f, control, [safe]);
  const [card] = (await f.read(tx => f.documentCards.list(tx, scope))).filter(value => value.sourceMessage?.sessionId === imported.sessionId);
  assert.ok(card?.body.includes(secret), "The original capture produced a card containing the sentence");
  const topic = await f.placeCard(card, secret);
  assert.equal((await f.write(tx => f.documentCards.amend(tx, scope, card.id, {
    amendmentId: "change", date: "2025-01-02", sentence: secret, quote: secret,
    sourceMessage: address(imported, neighbor),
  }))).status, "inserted");

  await f.forget(id);
  const existingForget = await countsIn(f.pool, forgetTables);
  const tombstonedReceipt = async () => (await f.pool.query(`SELECT memory_id, message_id, forgotten_at
    FROM core_memory_receipts WHERE client = $1 AND session_id = $2 AND forgotten_at IS NOT NULL`,
  [client, imported.sessionId])).rows;
  const tombstones = await tombstonedReceipt();
  assert.equal(tombstones.length, 1);
  const forgottenCard = async () => (await f.pool.query(`SELECT c.title, c.body, c.hidden_reason, c.tombstoned,
    a.sentence, a.quote, a.purged FROM document_cards c JOIN core_document_card_amendments a
      ON a.user_id = c.user_id AND a.card_id = c.id WHERE c.id = $1`, [card.id])).rows;
  const hidden = await forgottenCard();
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0].tombstoned, true);
  assert.equal(hidden[0].purged, true);
  const storedMessages = async () => (await f.pool.query("SELECT raw_request FROM capture_events WHERE event_id = $1", [imported.eventId]))
    .rows[0].raw_request.messages;
  const before = await storedMessages();
  assert.ok(before.some(item => item.content.includes(neighbor.content)), "The receipt scrub left unrelated text");
  const counts = await undo(f.service, "first");
  assert.equal(counts.eventMessagesBlanked, 1);
  assert.deepEqual(await storedMessages(), before.map(item => ({ ...item, content: "" })));
  assert.deepEqual(await countsIn(f.pool, forgetTables), existingForget);
  assert.deepEqual(await tombstonedReceipt(), tombstones);
  assert.deepEqual(await forgottenCard(), hidden);

  const replay = await f.capture(importEvent("third", "workshop"), [message, neighbor], [[message.content, secret]]);
  assert.ok(["done", "suppressed"].includes(replay.status), JSON.stringify(replay));
  await captureMemory(f, importEvent("third", "garden"), [safe]);
  const raw = (await f.service.listRawMessages(scope, page)).items;
  assert.ok(raw.some(item => item.content === safe.content && item.sessionId === "third:garden"));
  const memories = (await f.pool.query("SELECT text FROM memories")).rows;
  assert.ok(memories.some(item => item.text === safe.content));
  const cards = await f.read(tx => f.documentCards.list(tx, scope));
  const titles = await f.read(tx => f.placement.catalog(tx, scope, page));
  const memberPage = await f.read(tx => f.placement.members(tx, scope, topic, page));
  assert.deepEqual({
    raw: raw.some(item => item.content.includes(secret)),
    memories: memories.some(item => item.text.includes(secret)),
    cards: cards.some(item => [item.title, item.body].some(text => text.includes(secret))),
    amendments: cards.some(item => item.amendments.some(amendment => [amendment.sentence, amendment.quote]
      .some(text => text.includes(secret)))),
    titles: titles.items.some(item => item.title?.includes(secret)) || memberPage.topic?.title?.includes(secret) === true,
  }, { raw: false, memories: false, cards: false, amendments: false, titles: false });
  await assertSentenceAbsentFromStorage(f, secret, 1);
  assert.deepEqual((await f.pool.query(
    "SELECT session_id, message_id FROM raw_messages WHERE strpos(content, $1) > 0", [secret])).rows,
    [{ session_id: "third:workshop", message_id: message.id }]);
});

for (const rotate of [false, true]) {
  test(`forget followed by undo and re-import honors the forgotten content ${rotate ? "after rotation" : "through lineage"}`,
    undoDbTest, async t => {
    const f = await fixture(t, { captureCards: true });
    const imported = importEvent("first", "workshop");
    const secret = "The hatch opens at eight each morning.";
    const message = turn("plan", "Remember this maintenance plan. " + (secret + " ").repeat(7).trimEnd());
    const neighbor = turn("neighbor", "The hinges were replaced last Friday.", "assistant");
    const safe = turn("garden", "The garden has two rain barrels.");
    const { id } = await captureMemory(f, imported, [message, neighbor], secret);
    await captureMemory(f, importEvent("first", "garden"), [safe]);
    const [card] = (await f.read(tx => f.documentCards.list(tx, scope)))
      .filter(value => value.sourceMessage?.sessionId === imported.sessionId);
    assert.ok(card?.body.includes(secret));
    const topic = await f.placeCard(card, secret);
    await f.forget(id);
    const active = rotate ? f.rotated() : f;
    const undoResult = await undo(active.service, "first");
    assert.equal(undoResult.eventsDeleted, 1);
    const { rows: [kept] } = await f.pool.query(`SELECT raw_request, "window", raw_window_messages FROM capture_events
      WHERE event_id = $1`, [imported.eventId]);
    assert.deepEqual(kept.raw_request.messages.map(({ id, role, content }) => ({ id, role, content })),
      [message, neighbor].map(({ id, role }) => ({ id, role, content: "" })));
    assert.equal(kept.window, null);
    assert.equal(kept.raw_window_messages, null);
    const replayEvent = importEvent("second", "workshop");
    const replay = await active.capture(replayEvent, [message, neighbor], [[message.content, secret]]);
    assert.ok(["done", "suppressed"].includes(replay.status), JSON.stringify(replay));
    await captureMemory(active, importEvent("second", "garden"), [safe]);
    const { items: raw } = await active.service.listRawMessages(scope, page);
    const { rows: memories } = await f.pool.query("SELECT text FROM memories");
    const cards = await f.read(tx => active.documentCards.list(tx, scope));
    const titles = await f.read(tx => active.placement.catalog(tx, scope, page));
    assert.ok(raw.some(item => item.sessionId === "second:garden" && item.content === safe.content));
    assert.ok(memories.some(item => item.text === safe.content));
    assert.ok(raw.every(item => !item.content.includes(secret)));
    assert.ok(memories.every(item => !item.text.includes(secret)));
    assert.ok(cards.every(item => !item.body.includes(secret) && !item.title.includes(secret)));
    assert.ok(titles.items.every(item => !item.title?.includes(secret)));
    const topicViews = await topicTitles(f, topic);
    assert.equal(topicViews.catalog, null);
    assert.ok(Object.values(topicViews).every(title => !title?.includes(secret)));
    // After rotation and blanking, unforgotten messages may return. The checks above still require the forgotten text to be absent.
    if (!rotate) {
      assert.ok(raw.every(item => item.sessionId !== replayEvent.sessionId));
    }
    await assertSentenceAbsentFromStorage(f, secret);
  });
}

test("undo removes only the import amendment from a native card", undoDbTest, async t => {
  const f = await fixture(t);
  const native = pluginEvent("native");
  const note = turn("note", "The seed trays stay on the top shelf.");
  const memory = await captureMemory(f, native, [note]);
  const card = await f.importCard(native, note, [memory]);
  const topic = await f.placeCard(card, "Seed trays");
  const imported = importEvent("first", "garden");
  const update = turn("update", "The trays now have clear lids.");
  assert.equal((await f.capture(imported, [update])).status, "done");
  const addAmendment = (event, message) => f.write(tx => f.documentCards.amend(tx, scope, card.id, {
    amendmentId: message.id, date: "2025-01-02", sentence: message.content, quote: message.content,
    sourceMessage: address(event, message),
  }));
  const cardRow = async () => (await f.pool.query("SELECT * FROM document_cards WHERE id = $1", [card.id])).rows;
  const amendments = async () => (await f.pool.query(
    "SELECT * FROM core_document_card_amendments WHERE card_id = $1 ORDER BY insertion_sequence", [card.id])).rows;

  assert.equal((await addAmendment(native, note)).status, "inserted");
  const before = await f.read(tx => f.documentCards.get(tx, scope, card.id));
  const storedCard = await cardRow();
  const storedAmendments = await amendments();
  assert.deepEqual(await f.read(tx => f.placement.forCard(tx, scope, card.id)), [topic]);
  assert.equal((await addAmendment(imported, update)).status, "inserted");
  assert.equal((await amendments()).length, 2);

  const result = await undo(f.service, "first");
  assert.deepEqual(await cardRow(), storedCard);
  assert.deepEqual(await f.read(tx => f.documentCards.get(tx, scope, card.id)), before);
  assert.deepEqual(await amendments(), storedAmendments);
  assert.deepEqual(await f.read(tx => f.placement.forCard(tx, scope, card.id)), [topic]);
  assert.deepEqual(await topicTitles(f, topic), { members: "Seed trays", list: "Seed trays", catalog: "Seed trays" });
  assert.deepEqual([result.cardsDeleted, result.amendmentsDeleted], [0, 1]);
});

for (const sessionRefs of ["plain", "hashed"]) {
  test(`undo preserves ${sessionRefs} core session forget across lineage rotation`, undoDbTest, async t => {
    const f = await fixture(t, { sessionRefs });
    const imported = importEvent("first", "workshop");
    const other = importEvent("first", "garden");
    const message = turn("bench", "The bench is made of oak.");
    const control = turn("barrels", "The garden has two rain barrels.");
    const memory = await captureMemory(f, imported, [message]);
    await captureMemory(f, other, [control]);
    const native = pluginEvent("native");
    const note = turn("note", "The inventory sheet is on a clipboard.");
    const survivor = await captureMemory(f, native, [note]);
    await f.attach(survivor.id, imported, message);
    assert.equal((await memoryRead(f, survivor.id)).status, "found");
    await forgetSession(f, imported, sessionRefs);
    const hidden = await memoryRead(f, survivor.id);
    assert.deepEqual(hidden, { status: "not_found" });
    assert.deepEqual(await countsIn(f.pool, ["core_suppression_facts", "capture_raw_fences", "suppressions"]), {
      core_suppression_facts: 1, capture_raw_fences: 0, suppressions: 0,
    });
    assert.ok((await f.service.listRawMessages(scope, page)).items.every(row => row.sessionId !== imported.sessionId));

    const result = await undo(f.service, "first");
    const rotated = f.rotated();
    const replay = await rotated.capture(importEvent("second", "workshop"), [message], [[message.content, message.content]]);
    assert.ok(["done", "suppressed"].includes(replay.status), JSON.stringify(replay));
    assert.equal(await f.read(tx => f.memories.get(tx, scope, memory.id)), null);
    assert.equal(result.eventsDeleted, sessionRefs === "plain" ? 1 : 0);
    const { rows } = await f.pool.query(`SELECT event_id, raw_request, "window", raw_window_messages FROM capture_events
      WHERE client = $1 AND starts_with(session_id, 'first:') ORDER BY event_id`, [client]);
    const kept = sessionRefs === "plain" ? [[imported, message]] : [[other, control], [imported, message]];
    assert.deepEqual(rows.map(({ event_id, raw_request, window, raw_window_messages }) =>
      [event_id, raw_request.messages.map(({ id, content }) => [id, content]), window, raw_window_messages]),
    kept.map(([event, item]) => [event.eventId, [[item.id, ""]], null, null]));
    await captureMemory(rotated, importEvent("second", "garden"), [control]);
    assert.deepEqual(await memoryRead(rotated, survivor.id), hidden);
    await assertSentenceAbsentFromStorage(f, message.content);
  });
}

test("undo preserves the forgotten-source denial of a surviving memory and its topic title", undoDbTest, async t => {
  const f = await fixture(t);
  const imported = importEvent("first", "workshop");
  const native = pluginEvent("native");
  const text = "The hatch opens at eight each morning.";
  const message = turn("hatch", text);
  const note = turn("note", "The maintenance log is on the clipboard.");
  const memory = await captureMemory(f, native, [note]);
  assert.equal((await f.capture(imported, [message])).status, "done");
  await f.attach(memory.id, imported, message);
  const card = await f.importCard(imported, message, [memory]);
  const topic = await f.placeCard(card, text);
  const control = await f.putCard(f.card("control", "Workshop inventory", null));
  await f.placeCards([control], [{ cardId: control.id, parentIds: [topic] }]);
  assert.equal((await memoryRead(f, memory.id)).status, "found");
  assert.equal((await topicTitles(f, topic)).catalog, text);

  const forgotten = await captureMemory(f, pluginEvent("forgotten"), [turn("redact", text)]);
  await f.forget(forgotten.id);
  const hidden = await memoryRead(f, memory.id);
  assert.deepEqual(hidden, { status: "not_found" });
  const title = { members: null, list: null, catalog: undefined };
  assert.deepEqual(await topicTitles(f, topic), title);
  assert.deepEqual((await f.pool.query("SELECT tombstoned FROM document_cards WHERE id = $1", [card.id])).rows,
    [{ tombstoned: true }]);
  assert.deepEqual((await f.pool.query(`SELECT message_id FROM core_forgotten_sources
    WHERE client = $1 AND session_id = $2`, [client, imported.sessionId])).rows, [{ message_id: message.id }]);
  const receipts = async () => (await f.pool.query(`SELECT session_id, message_id, forgotten_at FROM core_memory_receipts
    WHERE memory_id = $1 ORDER BY session_id`, [memory.id])).rows;
  const beforeReceipts = await receipts();
  assert.equal(beforeReceipts.length, 2);
  assert.ok(beforeReceipts.every(receipt => receipt.forgotten_at === null));

  const result = await undo(f.service, "first");
  assert.deepEqual(await receipts(), beforeReceipts);
  const { source } = await f.read(tx => f.memories.get(tx, scope, memory.id));
  assert.deepEqual([source.client, source.sessionId], [native.client, native.sessionId]);
  assert.equal(result.eventsDeleted, 1);
  assert.equal(result.receiptsDeleted, 0);
  assert.deepEqual(await memoryRead(f, memory.id), hidden);
  assert.deepEqual(await topicTitles(f, topic), title);
});

for (const purge of [false, true]) {
  test(`undo retires the title opened by a ${purge ? "tombstoned" : "forget-hidden"} import card`, undoDbTest, async t => {
    const f = await fixture(t);
    const imported = importEvent("first", "workshop");
    const message = turn("bench", "The bench is made of oak.");
    const memory = await captureMemory(f, pluginEvent("native"), [turn("note", "The inventory is on a clipboard.")]);
    assert.equal((await f.capture(imported, [message])).status, "done");
    const card = await f.importCard(imported, message, [memory]);
    const title = "Oak workbench";
    const topic = await f.placeCard(card, title);
    const control = await f.putCard(f.card("control", "Workshop inventory", null, [memory]));
    await f.placeCards([control], [{ cardId: control.id, parentIds: [topic] }]);
    await forgetSession(f, imported, "plain");
    await f.write(tx => f.documentCards.hideWhere(tx, scope, { session: imported }, "forget",
      purge ? { purge: true } : { retainText: true }));
    const storedCard = async () => (await f.pool.query("SELECT * FROM document_cards WHERE id = $1", [card.id])).rows;
    const before = await storedCard();
    assert.equal(before[0].hidden_reason, "forget");
    assert.equal(before[0].tombstoned, purge);
    assert.deepEqual(await topicTitles(f, topic), { members: null, list: null, catalog: null });

    assert.equal((await undo(f.service, "first")).cardsDeleted, 0);
    assert.deepEqual(await storedCard(), before);
    assert.deepEqual(await topicTitles(f, topic), { members: null, list: null, catalog: null });
  });
}

test("undo keeps a text forget made before the import", undoDbTest, async t => {
  const f = await fixture(t, { captureCards: true });
  const text = "The hatch opens at eight each morning.";
  const original = await captureMemory(f, pluginEvent("native"), [turn("hatch", text)]);
  await f.forget(original.id);
  const state = async tables => Object.fromEntries(await Promise.all(tables.map(async table => {
    const { rows } = await f.pool.query(`SELECT to_jsonb(t) AS state FROM ${quoteIdentifier(table)} t ORDER BY state`);
    return [table, rows];
  })));
  const beforeImport = await state(forgetTables);
  const imported = importEvent("first", "workshop");
  const message = turn("imported-hatch", text);
  const control = turn("control", "A separate inventory lists six clamps.");
  const result = await f.capture(imported, [message, control], [[text, text], [control.content, control.content]]);
  assert.equal(result.status, "done", result.code);
  assert.deepEqual((await f.service.listRawMessages(scope, page)).items.map(({ content }) => content), [control.content]);
  assert.deepEqual((await f.pool.query("SELECT text FROM memories")).rows, [{ text: control.content }]);
  await assertSentenceAbsentFromStorage(f, text);
  // The newly blanked import now denies its own address. Every older row must survive.
  const afterImport = await state(forgetTables);
  const added = afterImport.core_forgotten_sources.filter(({ state }) => state.message_id === message.id);
  assert.equal(added.length, 1);
  const { created_at, ...denied } = added[0].state;
  assert.ok(created_at);
  assert.deepEqual(denied, { user_id: scope.owner, core_namespace: scope.namespace, client: imported.client,
    session_id: imported.sessionId, message_id: message.id });
  assert.deepEqual({ ...afterImport, core_forgotten_sources:
    afterImport.core_forgotten_sources.filter(row => row !== added[0]) }, beforeImport);
  const undoState = () => state([...forgetTables, "capture_raw_lineage"]);
  const beforeUndo = await undoState();
  const tombstones = async () => (await f.pool.query("SELECT * FROM core_memory_receipts WHERE forgotten_at IS NOT NULL")).rows;
  const beforeTombstones = await tombstones();
  assert.equal(beforeTombstones.length, 1);

  assert.equal((await undo(f.service, "first")).rawDeleted, 1);
  assert.deepEqual(await undoState(), beforeUndo);
  assert.deepEqual(await tombstones(), beforeTombstones);
  assert.deepEqual((await f.service.listRawMessages(scope, page)).items, []);
  await assertSentenceAbsentFromStorage(f, text);
});

test("undo leaves another import of the same conversation intact", undoDbTest, async t => {
  const f = await fixture(t);
  const first = importEvent("first", "workshop");
  const second = importEvent("second", "workshop");
  const message = turn("notes", "The bench is made of oak.");
  const shared = await captureMemory(f, first, [message]);
  assert.equal((await captureMemory(f, second, [message])).id, shared.id);
  const firstCard = await f.importCard(first, message, [shared]);
  const secondCard = await f.importCard(second, message, [shared]);
  const result = await undo(f.service, "first");
  assert.equal(result.sessions, 1);
  assert.equal(result.memoriesDeleted, 0);
  const { items: raw } = await f.service.listRawMessages(scope, page);
  assert.deepEqual(raw.map(({ sessionId, content }) => [sessionId, content]), [[second.sessionId, message.content]]);
  assert.deepEqual((await f.read(tx => f.documentCards.list(tx, scope))).map(({ id }) => id), [secondCard.id]);
  assert.equal(await f.read(tx => f.documentCards.get(tx, scope, firstCard.id)), null);
  const { rows: [event] } = await f.pool.query("SELECT event_id, raw_request FROM capture_events");
  assert.equal(event.event_id, second.eventId);
  assert.equal(event.raw_request.messages[0].content, message.content);
  assert.equal((await f.read(tx => f.memories.get(tx, scope, shared.id))).source.sessionId, second.sessionId);
});

test("undo restores a predecessor when its superseder is hard-deleted", undoDbTest, async t => {
  const f = await fixture(t);
  const original = await captureMemory(f, pluginEvent("outside"), [turn("original", "The shop opens at nine.")]);
  const replacement = await captureMemory(f, importEvent("first", "shop"), [turn("next", "The shop opens at ten.")]);
  const supersessions = createPostgresSupersessionStore();
  await f.write(async tx => {
    await supersessions.record(tx, scope, { previous: original, replacement }, [], now);
    await supersessions.markHistorical(tx, scope, original.id, now);
  });
  const before = await f.read(tx => f.memories.get(tx, scope, original.id));
  assert.equal(before.historical, true);
  assert.equal((await undo(f.service, "first")).memoriesDeleted, 1);
  const after = await f.read(tx => f.memories.get(tx, scope, original.id));
  assert.equal(after.historical, false);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(await f.read(tx => f.memories.get(tx, scope, replacement.id)), null);
  assert.deepEqual(await countsIn(f.pool, ["memory_supersessions"]), { memory_supersessions: 0 });
});

test("undo keeps a manual card and removes its import memory link and amendment", undoDbTest, async t => {
  const f = await fixture(t);
  const imported = importEvent("first", "workshop");
  const message = turn("bench", "The bench is made of oak.");
  const memory = await captureMemory(f, imported, [message]);
  const native = await captureMemory(f, pluginEvent("native"), [turn("note", "The inventory is on a clipboard.")]);
  const card = await f.putCard(f.card("reference", "Woodworking notes", null, [memory, native]));
  const title = "Workshop equipment";
  const topic = await f.placeCard(card, title);
  const change = { amendmentId: "update", date: "2025-01-02", sentence: message.content, quote: message.content,
    sourceMessage: address(imported, message) };
  assert.equal((await f.write(tx => f.documentCards.amend(tx, scope, card.id, change))).status, "inserted");
  const before = await f.read(tx => f.documentCards.get(tx, scope, card.id));
  const nativeLink = { id: native.id, revision: native.revision };
  assert.deepEqual(before.sourceMemories, [{ id: memory.id, revision: memory.revision }, nativeLink]);
  assert.deepEqual(before.amendments, [change]);
  assert.deepEqual(await topicTitles(f, topic), { members: title, list: title, catalog: title });

  const result = await undo(f.service, "first");
  assert.deepEqual(await f.read(tx => f.documentCards.get(tx, scope, card.id)), {
    ...before, sourceMemories: [nativeLink], amendments: [],
  });
  assert.deepEqual([result.cardsDeleted, result.amendmentsDeleted], [0, 1]);
  assert.deepEqual(await f.read(tx => f.placement.forCard(tx, scope, card.id)), [topic]);
  assert.deepEqual(await topicTitles(f, topic), { members: null, list: null, catalog: null });
  assert.deepEqual((await f.pool.query("SELECT memory_revision FROM topic_title_sources WHERE topic_id = $1", [topic])).rows,
    [{ memory_revision: 0 }, { memory_revision: 0 }]);
  await assertSentenceAbsentFromStorage(f, message.content);
});

test("undo retires a title opened by a manual card whose only import tie is an amendment", undoDbTest, async t => {
  const f = await fixture(t);
  const native = await captureMemory(f, pluginEvent("native"), [turn("note", "The inventory is on a clipboard.")]);
  const card = await f.putCard(f.card("reference", "Woodworking notes", null, [native]));
  const imported = importEvent("first", "workshop");
  const update = turn("update", "The bench is made of oak.");
  assert.equal((await f.capture(imported, [update])).status, "done");
  const before = await f.read(tx => f.documentCards.get(tx, scope, card.id));
  assert.equal((await f.write(tx => f.documentCards.amend(tx, scope, card.id, {
    amendmentId: "update", date: "2025-01-02", sentence: update.content, quote: update.content,
    sourceMessage: address(imported, update),
  }))).status, "inserted");
  const topic = await f.placeCard(card, "Workshop equipment");
  assert.equal((await topicTitles(f, topic)).catalog, "Workshop equipment");

  const result = await undo(f.service, "first");
  assert.deepEqual([result.cardsDeleted, result.amendmentsDeleted], [0, 1]);
  assert.deepEqual(await f.read(tx => f.documentCards.get(tx, scope, card.id)), before);
  assert.deepEqual(await topicTitles(f, topic), { members: null, list: null, catalog: null });
  await assertSentenceAbsentFromStorage(f, update.content);
});

test("undo hard-deletes a manual card with an import-attributed sentence span", undoDbTest, async t => {
  const f = await fixture(t);
  const imported = importEvent("first", "workshop");
  const message = turn("bench", "The bench is made of oak.");
  assert.equal((await f.capture(imported, [message])).status, "done");
  const ownText = "Woodworking notes. ";
  const body = ownText + message.content;
  const excerpt = await f.putCard({ ...f.card("excerpt", body, null), title: "Woodworking notes",
    sentences: [{ start: ownText.length, end: body.length, source: address(imported, message) }] });
  assert.equal((await f.read(tx => f.documentCards.get(tx, scope, excerpt.id))).body, body);

  assert.equal((await undo(f.service, "first")).cardsDeleted, 1);
  assert.equal(await f.read(tx => f.documentCards.get(tx, scope, excerpt.id)), null);
  await assertSentenceAbsentFromStorage(f, message.content);
});

test("undo hard-deletes capture cards from other sessions that cite a removed memory", undoDbTest, async t => {
  const f = await fixture(t);
  const memory = await captureMemory(f, importEvent("first", "workshop"), [turn("bench", "The bench is made of oak.")]);
  const outside = pluginEvent("outside");
  const note = turn("note", "Woodworking notes");
  const draft = turn("draft", "Earlier draft of the workshop notes");
  assert.equal((await f.capture(outside, [note, draft])).status, "done");
  const card = await f.importCard(outside, note, [memory]);
  const topic = await f.placeCard(card, "Oak equipment");
  const hidden = await f.importCard(outside, draft, [memory]);
  await f.write(tx => f.documentCards.hide(tx, scope, hidden.id, "archived"));
  assert.ok((await topicTitles(f, topic)).catalog);

  assert.equal((await undo(f.service, "first")).cardsDeleted, 2);
  assert.deepEqual(await countsIn(f.pool, ["document_cards", "card_placements", "card_topics"]), {
    document_cards: 0, card_placements: 0, card_topics: 0,
  });
  assert.equal((await topicTitles(f, topic)).catalog, null);
  assert.deepEqual((await f.pool.query("SELECT memory_revision FROM topic_title_sources WHERE topic_id = $1",
    [topic])).rows, [{ memory_revision: 0 }]);
});

test("undo deletes an import memory matched by an explicit save without a receipt", undoDbTest, async t => {
  const f = await fixture(t);
  const message = turn("bench", "The bench is made of oak.");
  const memory = await captureMemory(f, importEvent("first", "workshop"), [message]);
  const saved = await f.service.save(scope, message.content, { kind: "mcp", client: null, sessionId: null });
  assert.equal(saved.status, "duplicate");
  assert.equal(saved.item.id, memory.id);
  assert.deepEqual(await countsIn(f.pool, ["core_memory_receipts"]), { core_memory_receipts: 1 });

  assert.equal((await undo(f.service, "first")).memoriesDeleted, 1);
  assert.equal((await memoryRead(f, memory.id)).status, "not_found");
  await assertSentenceAbsentFromStorage(f, message.content);
});

test("undo validates IDs and treats SQL wildcard characters as literal", undoDbTest, async t => {
  const f = await fixture(t);
  await assert.rejects(() => undo(f.withoutImports(), "first"), { code: "capability_unavailable" });
  const events = ["literal%", "literal_", "literalX", "literal"].map(id => importEvent(id, "conversation"));
  const wrongClient = { ...events[0], client: "other-provider" };
  for (const event of [...events, wrongClient]) {
    assert.equal((await f.capture(event, [turn("notes", "These are the workshop notes.")])).status, "done");
  }
  for (const id of ["", "literal:conversation", "a".repeat(201)]) {
    await assert.rejects(() => undo(f.service, id), { code: "invalid_input" });
  }
  assert.equal((await undo(f.service, "unrelated")).sessions, 0);
  assert.equal((await undo(f.service, "literal%")).sessions, 1);
  assert.equal((await undo(f.service, "literal_")).sessions, 1);
  const { rows } = await f.pool.query("SELECT client, session_id FROM capture_events ORDER BY client, session_id COLLATE \"C\"");
  assert.deepEqual(rows, [events[3], events[2], wrongClient].map(({ client, sessionId }) => ({ client, session_id: sessionId })));
});

test("undo matches only sessions with the import ID followed by a colon", undoDbTest, async t => {
  const f = await fixture(t);
  const expected = [importEvent("ab", "x"), { client, sessionId: "a", eventId: "a" }];
  for (const event of [importEvent("a", "x"), ...expected]) {
    assert.equal((await f.capture(event, [turn("note", "The inventory is on a clipboard.")])).status, "done");
  }
  const result = await undo(f.service, "a");
  assert.deepEqual([result.sessions, result.rawDeleted, result.eventsDeleted], [1, 1, 1]);
  for (const table of ["capture_events", "raw_messages"]) {
    const { rows } = await f.pool.query(`SELECT session_id FROM ${quoteIdentifier(table)} ORDER BY session_id COLLATE "C"`);
    assert.deepEqual(rows.map(({ session_id }) => session_id), expected.map(({ sessionId }) => sessionId).sort());
  }
});

test("re-capturing a changed message in an import session changes the card body", undoDbTest, async t => {
  const f = await fixture(t, { captureCards: true });
  const original = importEvent("first", "workshop");
  const revised = importEvent("first", "workshop", 1);
  const firstText = "Use the iron latch to hold the cover in place.";
  const secondText = "Use the brass latch to hold the cover in place.";
  const document = sentence => "Remember this maintenance plan. " + (sentence + " ").repeat(9).trimEnd();
  const first = turn("plan", document(firstText));
  const second = turn(first.id, document(secondText));
  const firstMemory = await captureMemory(f, original, [first], firstText);
  const [before] = await f.read(tx => f.documentCards.list(tx, scope));
  assert.equal(before?.body, first.content);
  const secondMemory = await captureMemory(f, revised, [second], secondText);
  const [after] = await f.read(tx => f.documentCards.list(tx, scope));
  assert.equal(after.id, before.id);
  assert.notEqual(after.contentHash, before.contentHash);
  assert.equal(after.body, second.content);
  assert.deepEqual(after.sourceMemories.map(({ id }) => id).sort(), [firstMemory.id, secondMemory.id].sort());
});

test.todo("undo after a disjoint-link body replace retires the old title");
