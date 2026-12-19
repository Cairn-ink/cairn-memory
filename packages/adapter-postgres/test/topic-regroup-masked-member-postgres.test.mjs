import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
const probe = { comparisons: 0, disabled: false };
const probeKey = Symbol.for("cairn.postgres.regroup-mask-test");
globalThis[probeKey] = probe;
const withholdsUrl = new URL("../../core/src/privacy/withholds.mjs", import.meta.url).href;
const cacheUrl = new URL("../src/regroup-mask-cache.mjs", import.meta.url).href;

const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== withholdsUrl && url !== cacheUrl) return loaded;
    const source = Buffer.from(loaded.source).toString();
    const access = `globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(probeKey))})]`;
    if (url === cacheUrl) return { ...loaded, source: source
      .replace("get(owner, key) {", `get(owner, key) { if (${access}.disabled) return;`)
      .replace("set(owner, key, verdict) {", `set(owner, key, verdict) { if (${access}.disabled) return;`) };
    const comparison = "const outcome = await compare(texts, legacyTexts, inputs, skips);";
    assert.ok(source.includes(comparison));
    return { ...loaded, source: source.replace(comparison, `${access}.comparisons++; ${comparison}`) };
  },
});
const [{ topicRegroupFixture }, { capabilities, regroupTopics }, { createMemoryService }, { buildDocumentCard },
  { coreDigest, coreFingerprintLabels, hostedV1Digest, sha256Hex, userFingerprintKey },
  { factIncarnationBody }, { regroupMode }, pg, { migrationDatabase, migrationDbTest }] = await Promise.all([
  import("@cairn-ink/conformance/topics-regroup"), import("../../core/src/index.mjs"),
  import("../../core/src/service/index.mjs"), import("../../core/src/routing/index.mjs"),
  import("../../core/src/privacy/fingerprint.mjs"), import("../../core/src/suppression-fact.mjs"),
  import("../../core/src/topics/regroup-plan.mjs"), import("../src/index.mjs"), import("./migration-database.mjs"),
]).finally(() => hooks.deregister());

const rawText = "The kiln log records firing times on every shift. The kiln contact is fixture@example.net.";
const markedText = "The kiln contact is [REDACTED].";
const address = { client: "fixture", sessionId: "kiln", messageId: "log" };
const author = { kind: "mcp", client: null, sessionId: null };
const vector = Float32Array.from({ length: 1536 }, (_, index) => Number(index === 0));

async function fixture({ pool, source }, owner) {
  const scope = { owner, namespace: null };
  const options = { lineageSecret: randomUUID() };
  const uow = pg.createPostgresUnitOfWork(source);
  const memories = pg.createPostgresMemoryStore(options);
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, fingerprintKeys: () => [] });
  const openPlacement = () => pg.createPostgresTopicStore({ ...options, documentCards, fingerprintKeys: () => [] });
  const placement = openPlacement();
  const suppressions = pg.createPostgresSuppressionStore(options);
  const { raw } = pg.createPostgresRawPorts(options);
  const read = run => uow.run(owner, { readOnly: true }, run);
  const write = run => uow.run(owner, { pauseLock: true }, run);
  const snapshot = (store = placement) => read(tx => store.regroupSnapshot(tx, scope));
  const store = topicRegroupFixture({ scope, uow, memories, documentCards, placement, regroup: regroupTopics, embeddingDimensions: 1536 });
  const unused = () => assert.fail("Unexpected service dependency");
  const service = createMemoryService({
    storage: { name: "postgres", uow, memories, suppressions, raw, pause: pg.createPostgresPauseStore(),
      ...pg.createPostgresMemoryReads(options), capabilities: capabilities({ rawArchive: true, embeddingRequiredOnInsert: true }) },
    clock: { nowMs: () => 20, monotonicMs: () => 20, sha256Hex, hmacHex: unused },
    model: { model: "fixture", contextWindow: 8192, countTokens: unused, call: unused },
    embedder: { model: "fixture", dimensions: vector.length, embed: unused },
    gate: { async assertOpen() {} }, tokens: { countTokens: unused }, config: {},
  });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  async function archive(source, content) {
    assert.equal((await write(tx => raw.archive(tx,
      { ...source, scope, eventId: source.messageId, payloadDigest: "a".repeat(64) },
      [{ id: source.messageId, role: "user", content, occurredAtMs: 1 }]))).archived, 1);
  }
  await archive(address, rawText);
  const kiln = await store.topic("Kiln upkeep", { newIsland: "Workshop" });
  const glaze = await store.topic("Glaze work", { parentIds: [kiln.islandId] });
  async function fileReceipt(text, receipt, item) {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, {
      text, textHash, source: author, origin: "explicit", kind: "fact", confidence: 1,
      embedding: { model: "fixture", vector },
    }, [{ ...receipt, role: "user", occurredAtMs: 1 }], 3));
    return store.file({ memoryId, revision }, item);
  }
  await fileReceipt("The workshop keeps a separate maintenance checklist.", address, { parentIds: [kiln.id] });

  async function mark(spelling = markedText, unknown = false) {
    const digests = [await hostedV1Digest(spelling)];
    let keyId;
    if (unknown) {
      const key = await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
      digests.push(await coreDigest(spelling, key));
      keyId = key.id;
    }
    const fact = { ...scope, actionId: "mark:" + digests[0].value, kind: "text", origin: "forget", mode: "exact",
      text: { digests, maskedSpans: 1, ...(keyId && { keyId }) } };
    await write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
  }

  async function repairableIsland() {
    const repair = await store.topic("Storage inventory", { newIsland: "Storage room" });
    const retired = await store.save("The obsolete inventory room was downstairs.");
    await pool.query(`UPDATE topic_title_sources SET memory_id = $3, memory_revision = $4
      WHERE user_id = $1 AND topic_id = $2`, [owner, repair.islandId, retired.memoryId, retired.revision]);
    await forget(retired.memoryId);
    return repair;
  }

  async function forget(id) {
    assert.equal((await service.forget(scope, id, author)).status, "forgotten");
  }

  async function forgetSource() {
    // Keyless forget matches the complete archived message by digest.
    await forget((await store.save(rawText)).memoryId);
    const { rowCount } = await pool.query(`SELECT 1 FROM core_forgotten_sources
      WHERE user_id = $1 AND core_namespace IS NULL AND (client, session_id, message_id) = ($2, $3, $4)`,
    [owner, address.client, address.sessionId, address.messageId]);
    assert.equal(rowCount, 1);
  }

  async function rows(ids = null) {
    const filters = {
      topics: "id = ANY($2)", topic_edges: "(parent_id = ANY($2) OR child_id = ANY($2))",
      topic_title_sources: "topic_id = ANY($2)", memory_topics: "topic_id = ANY($2)",
      topic_title_card_provenance: "topic_id = ANY($2)",
    };
    return Object.fromEntries(await Promise.all(Object.entries(filters).map(async ([table, condition]) => [table,
      (await pool.query(`SELECT to_jsonb(t)::text AS data, t.xmin::text, t.ctid::text FROM ${table} t
        WHERE user_id = $1 AND ($2::text[] IS NULL OR ${condition}) ORDER BY data`, [owner, ids])).rows])));
  }

  return { ...store, kiln, glaze, mark, repairableIsland, forgetSource, rows, snapshot,
    write, scope, placement, openPlacement, documentCards, fileReceipt, archive };
}

function assertProtected(snapshot, { kiln, glaze }) {
  assert.ok(snapshot.topics.every(({ id }) => id !== kiln.id && id !== glaze.id));
  assert.ok(snapshot.islands.every(({ id }) => id !== kiln.islandId));
  assert.deepEqual(snapshot.modeBasis.islands.find(({ id }) => id === kiln.islandId), { id: kiln.islandId, named: true });
  for (const [topic, members] of [[kiln, 2], [glaze, 1]]) {
    assert.deepEqual(snapshot.modeBasis.topics.find(({ id }) => id === topic.id),
      { id: topic.id, named: true, parentIds: [kiln.islandId], members });
  }
}

function repairProposal({ islands }) {
  return { islands: islands.map(({ id, title, topicIds }) => ({
    keepId: id, title: title ?? "Repaired storage room", topicIds, nameFrom: topicIds.slice(0, 1),
  })) };
}

test("Postgres regroup protects a topic with a masked-only member", { ...migrationDbTest, timeout: 180_000 }, async t => {
  const db = await migrationDatabase(t);
  await t.test("nine stored islands give eight visible islands and no model call", async () => {
    const f = await fixture(db, "member-overflow");
    for (let i = 1; i <= 8; i++) await f.topic("Studio inventory " + i, { newIsland: "Studio room " + i });
    const original = await f.snapshot();
    assert.equal(regroupMode(original), "full");
    await f.mark();
    const before = await f.rows();
    const masked = await f.snapshot();
    assert.equal(masked.islands.length, 8);
    assertProtected(masked, f);
    assert.equal(masked.modeBasis.islands.length, 9);
    assert.equal(regroupMode(masked), "idle");
    assert.deepEqual(await f.run(repairProposal), { status: "idle", mode: "idle" });
    assert.equal(f.calls(), 0);
    assert.deepEqual(await f.rows(), before);
  });

  for (const verdict of ["masked", "unavailable"]) {
    await t.test(verdict + " member stays out of the request and the protected rows survive apply", async () => {
      const f = await fixture(db, "member-" + verdict);
      const repair = await f.repairableIsland();
      await f.mark(markedText, verdict === "unavailable");
      const before = await f.rows([f.kiln.id, f.glaze.id, f.kiln.islandId]);
      assertProtected(await f.snapshot(), f);
      const requests = [];
      const result = await f.run(input => {
        requests.push(input);
        return repairProposal(input);
      });
      assert.equal(result.status, "applied");
      assert.equal(result.mode, "full");
      assert.equal(result.islandsRenamed, 1);
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0].topics.map(({ title }) => title), ["Storage inventory"]);
      assert.deepEqual(requests[0].islands.map(({ title }) => title), [null]);
      assert.equal((await f.snapshot()).islands.find(({ id }) => id === repair.islandId).title, "Repaired storage room");
      assert.deepEqual(await f.rows([f.kiln.id, f.glaze.id, f.kiln.islandId]), before);
    });
  }

  for (const ordinaryForget of [false, true]) {
    await t.test(ordinaryForget ? "an original-text forget does not protect the member's topic" : "no marked fact leaves the topic in full regroup", async () => {
      const f = await fixture(db, "member-control-" + ordinaryForget);
      await f.repairableIsland();
      if (ordinaryForget) await f.forgetSource();
      const snapshot = await f.snapshot();
      assert.equal(snapshot.modeBasis, undefined);
      assert.equal(snapshot.topics.find(({ id }) => id === f.kiln.id).members, ordinaryForget ? 1 : 2);
      assert.equal(regroupMode(snapshot), "full");
      const requests = [];
      const result = await f.run(input => {
        requests.push(input);
        return repairProposal(input);
      });
      assert.equal(result.status, "applied");
      assert.equal(result.mode, "full");
      assert.equal(requests.length, 1);
      assert.ok(requests[0].topics.some(({ title }) => title === "Kiln upkeep"));
      assert.ok(requests[0].islands.some(({ title }) => title === "Workshop"));
    });
  }
});

test("Postgres regroup reuses masked comparisons under the writer lock", { ...migrationDbTest, timeout: 180_000 }, async t => {
  const db = await migrationDatabase(t);
  await t.test("unchanged member, title and card evidence evaluates just once", async () => {
    const f = await fixture(db, "warm-verdicts");
    const titleSource = { ...address, messageId: "inventory" };
    await f.archive(titleSource, "The storekeeper uses the inventory binder.");
    await f.fileReceipt("We stock replacement pieces in the cabinet.", titleSource,
      { parentIds: [], newL1: { title: "Replacement pieces", parentL2Ids: [] } });
    const sourceMessage = { ...address, messageId: "rotas" };
    const rawBody = "The duty rota is pinned to the wall.";
    await f.archive(sourceMessage, rawBody);
    const { card } = await buildDocumentCard({ id: sourceMessage.messageId, role: "user", content: rawBody }, {
      scope: f.scope, client: sourceMessage.client,
      canonicalSessionKey: JSON.stringify([sourceMessage.client, sourceMessage.sessionId]),
    });
    assert.ok(card);
    const body = "A separate duty checklist is posted next to the rota.";
    const contentHash = "sha256:" + await sha256Hex(body);
    const proof = { cardId: card.id, contentHash };
    const { memoryId, revision } = await f.save("The evening shift follows a separate checklist.");
    await f.write(async tx => {
      assert.equal((await f.documentCards.put(tx, f.scope, {
        id: card.id, title: "Duty checklist", body, contentHash, scope: f.scope, origin: "router", date: null,
        sourceMessage, sourceMemories: [{ id: memoryId, revision }], sentences: [], stale: [],
      })).status, "inserted");
      const { indexRevision } = await f.placement.catalog(tx, f.scope, { limit: 10, cursor: null });
      await f.placement.applyCardPlacement(tx, f.scope, { indexRevision, cards: [proof] }, {
        items: [{ cardId: card.id, parentIds: [], newL1: { title: "Duty checklist", parentL2Ids: [] } }],
      });
    });
    await f.mark("An unrelated studio contact is [REDACTED].");
    probe.comparisons = 0;
    const first = await f.snapshot();
    assert.ok(first.topics.some(({ title, members }) => title === "Duty checklist" && members === 1));
    assert.ok(probe.comparisons >= 4, "member Raw, title Raw, card Raw and card text");
    probe.comparisons = 0;
    const second = await f.write(tx => f.placement.regroupSnapshot(tx, f.scope));
    assert.equal(probe.comparisons, 0);
    assert.equal(JSON.stringify(second), JSON.stringify(first));
  });

  await t.test("a new marked fact causes a miss and protects the newly hidden member", async () => {
    const f = await fixture(db, "new-mark");
    await f.mark("The studio supervisor is [REDACTED].");
    assert.equal((await f.snapshot()).topics.find(({ id }) => id === f.kiln.id).members, 2);
    await f.mark();
    probe.comparisons = 0;
    await assert.rejects(() => f.write(tx => f.placement.regroupSnapshot(tx, f.scope)), { code: "topic_index_moved" });
    assert.equal(probe.comparisons, 0);
    const refreshed = await f.snapshot();
    assertProtected(refreshed, f);
    assert.ok(probe.comparisons > 0);
    probe.comparisons = 0;
    assert.deepEqual(await f.write(tx => f.placement.regroupSnapshot(tx, f.scope)), refreshed);
    assert.equal(probe.comparisons, 0);
  });

  await t.test("ordinary source forget changes the locked snapshot even with warm verdicts", async () => {
    const f = await fixture(db, "forget-with-verdicts");
    await f.mark();
    assertProtected(await f.snapshot(), f);
    await f.forgetSource();
    const locked = await f.write(tx => f.placement.regroupSnapshot(tx, f.scope));
    assert.equal(locked.modeBasis, undefined);
    assert.equal(locked.topics.find(({ id }) => id === f.kiln.id).members, 1);
    probe.disabled = true;
    try {
      assert.equal(JSON.stringify(await f.write(tx => f.placement.regroupSnapshot(tx, f.scope))), JSON.stringify(locked));
    } finally {
      probe.disabled = false;
    }
  });

  await t.test("bounded verdicts are recomputed after eviction and whole owners are evicted", async () => {
    const { cachedMaskVerdict, createRegroupMaskReads, REGROUP_MASK_ENTRIES, REGROUP_MASK_OWNERS } = await import(cacheUrl);
    const reads = createRegroupMaskReads();
    const cache = reads.forTransaction({ readOnly: true });
    const locked = reads.forTransaction({ readOnly: false });
    let evaluations = 0;
    const compare = async () => { evaluations++; return "masked"; };
    await cachedMaskVerdict(cache, "first", "oldest", compare);
    for (let i = 0; i < REGROUP_MASK_ENTRIES; i++) cache.set("first", String(i), "clear");
    await assert.rejects(() => cachedMaskVerdict(locked, "first", "oldest", compare), { code: "topic_index_moved" });
    assert.equal(evaluations, 1);
    assert.equal(await cachedMaskVerdict(cache, "first", "oldest", compare), "masked");
    assert.equal(await cachedMaskVerdict(locked, "first", "oldest", compare), "masked");
    assert.equal(evaluations, 2);
    assert.equal(locked.get("first", String(REGROUP_MASK_ENTRIES - 1)), "clear");
    for (let i = 0; i < REGROUP_MASK_OWNERS; i++) cache.set("owner-" + i, "current", "clear");
    await assert.rejects(() => cachedMaskVerdict(locked, "first", "oldest", compare), { code: "topic_index_moved" });
    await assert.rejects(() => cachedMaskVerdict(locked, "first", String(REGROUP_MASK_ENTRIES - 1), compare), { code: "topic_index_moved" });
    assert.equal(evaluations, 2);
  });
});
