import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { capabilities, coreDigest } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { qualifyEvidence } from "../../core/src/service/context-read-evidence.mjs";
import { evidenceFence, snapshotRefs } from "../../core/src/service/context-read-fetch.mjs";
import { readSetBinding } from "../../core/src/service/context-read-input.mjs";
import { readTokenSigner } from "../../core/src/service/context-read-tokens.mjs";
import * as pg from "../src/index.mjs";
import { canonicalReceiptId } from "../src/memory-rows.mjs";
import { hostedContextReadDeps } from "./hosted-context-read-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "reader", namespace: null };
const other = { owner: "other", namespace: null };
const readSetFor = ({ owner }) => ({ owner, namespaces: [null], accessGenerations: [1] });
const storedAt = 1_750_000_000_000;
const mcp = { kind: "mcp", client: null, sessionId: null };
const digest = text => createHash("sha256").update(text).digest("hex");

function open(source, identity) {
  const contextRead = pg.createPostgresContextReadStore(identity);
  const uow = pg.createPostgresUnitOfWork(source);
  const memories = pg.createPostgresMemoryStore({ allowNonNullNamespace: true });
  const reads = pg.createPostgresMemoryReads();
  const storage = {
    name: "postgres", contextRead, uow, memories, ...reads,
    capabilities: capabilities({ contextRead: true, embeddingRequiredOnInsert: true }),
    lexical: pg.createPostgresMemoryCandidates().lexical,
    pause: pg.createPostgresPauseStore(), suppressions: pg.createPostgresSuppressionStore(),
    keys: { async userKey() { return null; } },
  };
  return { storage, contextRead, uow, memories, fence: reads.fence, service: createMemoryService(hostedContextReadDeps(storage)) };
}

async function fixture(t) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [scope.owner, other.owner]);
  const identity = { storeId: "hosted", cursorKey: new Uint8Array(randomBytes(32)) };
  const statements = [];
  const ports = open({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(sql, values) {
      statements.push(sql);
      return connection.query(sql, values);
    } };
  } }, identity);
  const { uow, memories, contextRead, service } = ports;
  const read = (target, body) => uow.run(target.owner, { readOnly: true }, body);
  const state = target => read(target, tx => contextRead.snapshotState(tx, readSetFor(target), ["memory"]));
  const fetch = (input, target = scope) => service.fetchEvidence(readSetFor(target), input);
  let nextAxis = 0;
  async function insert(text, { target = scope, source = mcp, receipts = [] } = {}) {
    const vector = Array(1536).fill(0);
    vector[nextAxis++] = 1;
    const row = await uow.run(target.owner, {}, tx => memories.insert(tx, target, {
      text, kind: "fact", origin: "explicit", textHash: `sha256:${digest(text)}`, confidence: 0.4, source,
      embedding: { model: "fixture", vector },
    }, receipts, storedAt));
    return { type: "memory", scope: target, id: row.id, revision: row.revision };
  }
  async function mint(ref, text) {
    const set = readSetFor(ref.scope);
    const row = { type: "memory", ref, text, qualification: null, sourceAccess: "available", receipts: [],
      metadata: { state: "active", reviewState: "none", filing: { status: "unfiled" }, kind: "fact",
        origin: "explicit", confidence: 0.4 },
      receiptCoverage: { status: "complete", included: 0, omitted: 0 },
    };
    return read(ref.scope, async tx => {
      const signer = readTokenSigner(await contextRead.identity(tx));
      return signer.encode("snapshot", {
        v: 1, scope: await signer.bind("snapshot-scope", readSetBinding(set)), intent: "current",
        refs: snapshotRefs(set, [ref]), access: set.accessGenerations,
        generations: await contextRead.snapshotState(tx, set, ["memory"]),
        fences: [await evidenceFence(signer, await qualifyEvidence(row, signer), row, false)],
      });
    });
  }
  return { ...ports, pool, identity, statements, read, state, fetch, insert, mint };
}

const direct = (ref, intent = "current") => ({ refs: [ref], intent });
const address = (messageId, client = "capture", sessionId = "ordinary-session") =>
  ({ client, sessionId, messageId, role: "user", occurredAtMs: storedAt });

async function archiveTurn(pool, receipt, text, role = receipt.role) {
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
    VALUES ($1, $2, $3, $4, $1, $5, $6, to_timestamp($7::double precision / 1000))`,
  [receipt.messageId, scope.owner, receipt.client, receipt.sessionId, role, text, receipt.occurredAtMs]);
}

function compactRead(f, refs, { indexed = refs, beforeDelivery } = {}) {
  let packed;
  let matched;
  const deps = hostedContextReadDeps({
    ...f.storage,
    contextRead: {
      ...f.contextRead,
      async observeIndex(tx, { owner, namespaces }) {
        const visible = await f.fence.assertVisible(tx, { owner, namespaces },
          indexed.map(({ id, scope, type }) => ({ id, namespace: scope.namespace, type })));
        const ids = new Set(visible.map(({ id }) => id));
        matched = refs.filter(({ id }) => ids.has(id));
        return { ready: true, indexState: JSON.stringify(indexed.filter(({ id }) => ids.has(id))),
          byType: { memory: { eligible: ids.size, indexed: ids.size } },
          maintenance: { available: false, state: "ready", buildState: "ready", reason: null, progress: null } };
      },
      async lexical(_tx, _readSet, _selection, _query, depth) {
        return { rows: matched.slice(0, depth).map((ref, index) => ({ ref, score: matched.length - index })), matched: matched.length };
      },
    },
    uow: { async run(owner, options, body) {
      // Ranking and evidence preparation precede metering. The next UoW after
      // the final compact format call is the delivery transaction.
      if (packed && beforeDelivery) {
        assert.equal(options.readOnly, true);
        const write = beforeDelivery;
        beforeDelivery = undefined;
        await write(packed);
      }
      return f.uow.run(owner, options, body);
    } },
  });
  const format = deps.contextReadFormat;
  deps.contextReadFormat = assembly => {
    packed = assembly;
    return format(assembly);
  };
  return createMemoryService(deps).readContext(readSetFor(scope), {
    query: "note", types: ["memory"], intent: "current", semantic: false, raw: false,
    representation: "memory-compact-v1",
  });
}

async function assertPostPackWithheld(f, target, text, write) {
  const keptText = "A separate note remains visible";
  const kept = await f.insert(keptText);
  const refs = [target, kept];
  let wrote = false;
  let stale = false;
  const response = await compactRead(f, refs, { async beforeDelivery(pack) {
    assert.deepEqual(pack.items.map(item => item.body).sort(), [text, keptText].sort());
    await write();
    wrote = true;
  } }).catch(error => {
    assert.equal(error.code, "snapshot_stale");
    stale = true;
    return compactRead(f, refs);
  });
  assert.ok(wrote, "the write committed between packing and delivery");
  const block = JSON.stringify(response.assembly);
  assert.ok(block.includes(keptText), "the delivered block contains the kept memory");
  assert.ok(!block.includes(text), "the delivered block contains no withheld memory text");
  assert.ok(stale, "delivery rejected the stale pack");
}

test("post-pack delivery rechecks a legacy suppression without a generation change", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "A personal note suppressed by a legacy writer";
  const ref = await f.insert(text);
  await f.pool.query("UPDATE core_owner_state SET legacy_facts_ready = true WHERE user_id = $1", [scope.owner]);
  const version = async () => (await f.pool.query("SELECT index_revision, fact_epoch FROM core_owner_state WHERE user_id = $1",
    [scope.owner])).rows[0];
  await assertPostPackWithheld(f, ref, text, async () => {
    const generation = await version();
    await f.pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding)
      SELECT 'legacy-forget', user_id, 'text', 'forget', text_hash, embedding FROM memories WHERE user_id = $1 AND id = $2`,
    [scope.owner, ref.id]);
    assert.deepEqual(await version(), generation);
  });
});

test("post-pack delivery rechecks a normal service forget", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "Sensitive text removed by the normal forget path";
  const ref = await f.insert(text);
  await assertPostPackWithheld(f, ref, text, async () => {
    assert.equal((await f.service.forget(scope, ref.id, mcp, { expectedRevision: ref.revision })).status, "forgotten");
  });
});

test("post-pack delivery rechecks a durable Raw purge while the memory row remains", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "Sensitive text removed by the durable purge path";
  const receipt = address("purged-message");
  const ref = await f.insert(text, { receipts: [receipt] });
  await archiveTurn(f.pool, receipt, text);
  const { raw } = pg.createPostgresRawPorts({ lineageSecret: "fixture" });
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "purge",
    text: { digests: [await coreDigest(text)] } };
  await assertPostPackWithheld(f, ref, text, async () => {
    const purged = await f.uow.run(scope.owner, { pauseLock: true }, tx => raw.purgeWithheld(tx, scope, [{ fact }]));
    assert.equal(purged.rawDeleted, 1);
    assert.equal((await f.read(scope, tx => f.memories.get(tx, scope, ref.id))).text, text);
    assert.equal((await f.pool.query("SELECT 1 FROM core_forgotten_sources WHERE user_id = $1 AND message_id = $2",
      [scope.owner, receipt.messageId])).rowCount, 1);
  });
});

test("hosted evidence withholds active receipt metadata and compact dates", migrationDbTest, async t => {
  const f = await fixture(t);
  const physical = address("physical-message", "mcp", "mcp-save:mixed");
  const wrongRole = { ...address("mismatched-message", "archive-client", "archive-session"), occurredAtMs: storedAt + 60_000 };
  const forgotten = address("forgotten-message");
  const alias = { client: "desktop", sessionId: physical.sessionId };
  const explicit = await f.insert("An explicit save at the alias", { source: { kind: "mcp", ...alias } });
  const plugin = await f.insert("A plugin save at the same alias", { source: { kind: "plugin", ...alias } });
  const text = "A visible note with receipts";
  const receipts = [physical, wrongRole, forgotten];
  const ref = await f.insert(text, { receipts });
  const physicalText = "An archived turn at the physical address";
  const assistantText = "An archived assistant turn";
  await archiveTurn(f.pool, physical, physicalText);
  await archiveTurn(f.pool, wrongRole, assistantText, "assistant");
  await f.pool.query(`INSERT INTO capture_raw_fences (user_id, client, session_id) VALUES ($1, $2, $3)`,
    [scope.owner, alias.client, alias.sessionId]);
  await f.pool.query(`UPDATE core_memory_receipts SET forgotten_at = now()
    WHERE user_id = $1 AND memory_id = $2 AND message_id = $3`, [scope.owner, ref.id, forgotten.messageId]);

  f.statements.length = 0;
  const response = await f.fetch(direct(ref));
  const [item] = response.items;
  const compact = await compactRead(f, [ref], { indexed: [ref, explicit, plugin] });
  const [row] = await f.read(scope, tx => f.contextRead.evidence(tx, readSetFor(scope), [ref], "current"));
  const coverage = { status: "budget_exhausted", included: 0, omitted: 1 };
  const { sourceAccess, sources, receiptMetadata, coverage: responseCoverage } = item.provenance;
  assert.equal(item.text, text);
  assert.equal(item.qualification, null);
  assert.deepEqual({
    receipts: row.receipts, coverage: row.receiptCoverage,
    sourceAccess, sources, receiptMetadata, responseCoverage, compactItems: compact.assembly.items,
  }, {
    receipts: [], coverage,
    sourceAccess: "available", sources: [], receiptMetadata: [], responseCoverage: coverage,
    compactItems: [{ date: null, body: text }],
  });
  const wire = JSON.stringify({ response, compact });
  for (const receipt of receipts) {
    const id = await canonicalReceiptId(scope.owner, scope.namespace, ref.id, receipt);
    for (const secret of [id, receipt.client, receipt.sessionId, receipt.messageId]) {
      assert.ok(!wire.includes(JSON.stringify(secret)), "the response exposes no receipt identifier");
    }
  }
  for (const [turn, content] of [[physical, physicalText], [wrongRole, assistantText]]) {
    const day = new Date(turn.occurredAtMs).toISOString().slice(0, 10);
    for (const value of [content, turn.messageId, String(turn.occurredAtMs), day]) {
      assert.ok(!wire.includes(value), "the response exposes no Raw text, id or date");
    }
  }

  const many = Array.from({ length: 17 }, (_, i) => address(`budget-message-${i}`));
  const overBudget = await f.insert("Memory with more than sixteen active receipts", { receipts: many });
  const [limited] = (await f.fetch(direct(overBudget))).items;
  assert.deepEqual(limited.provenance.receiptMetadata, []);
  assert.deepEqual(limited.provenance.coverage, { status: "budget_exhausted", included: 0, omitted: null });
});

test("evidence and signed replay stay scoped to the owner and namespace", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "A matching term from the other owner's memory";
  const foreign = await f.insert(text, { target: other });
  const own = await f.insert("A matching term from the reader's memory");
  const privateRef = await f.insert("A memory in another namespace", { target: { ...scope, namespace: "project" } });
  const rebound = { ...foreign, scope };
  f.statements.length = 0;
  const [item] = (await f.fetch(direct(own))).items;
  assert.equal(item.ref.id, own.id);
  await assert.rejects(f.fetch(direct(rebound)), { code: "evidence_unavailable" });
  await assert.rejects(f.fetch(direct({ ...privateRef, scope })), { code: "evidence_unavailable" });
  const lookups = f.statements.filter(sql => /FROM memories WHERE .*id = ANY/su.test(sql));
  assert.equal(lookups.length, 4);
  assert.ok(lookups.every(sql => /WHERE user_id = \$1 AND array_position\(\$2::text\[\], core_namespace\) IS NOT NULL/u.test(sql)));
  const snapshot = await f.mint(foreign, text);
  await assert.rejects(f.fetch({ snapshot }), { code: "snapshot_stale" });
  assert.equal((await f.fetch({ snapshot }, other)).items[0].text, text);
});

test("a new pool and store replay the snapshot through the real final fence", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "An unchanged memory survives reconnecting";
  const ref = await f.insert(text);
  const snapshot = await f.mint(ref, text);
  const original = await f.fetch({ snapshot });
  const pool = new Pool({ ...f.pool.options, max: 1 });
  let closed;
  pool.on("connect", client => { closed = new Promise(resolve => client.once("end", resolve)); });
  const replica = open({ async connect() {
    const client = await pool.connect();
    return { query: client.query.bind(client), release: client.release.bind(client) };
  } }, f.identity);
  try {
    const fence = t.mock.method(replica.fence, "assertVisible");
    const replayed = await replica.service.fetchEvidence(readSetFor(scope), { snapshot });
    assert.equal(replayed.items[0].text, text);
    assert.deepEqual(replayed, original);
    assert.equal(fence.mock.callCount(), 1);
    assert.deepEqual(await fence.mock.calls[0].result, [{ type: "memory", id: ref.id, namespace: null }]);
    await replica.uow.run(scope.owner, { readOnly: true }, async tx => {
      const rotated = pg.createPostgresContextReadStore({ ...f.identity, storeId: "different-store" });
      const exported = await replica.contextRead.identity(tx);
      exported.cursorKey.fill(0);
      const originalIdentity = await replica.contextRead.identity(tx);
      assert.deepEqual(originalIdentity.cursorKey, f.identity.cursorKey);
      await assert.rejects(readTokenSigner(await rotated.identity(tx)).decode("snapshot", snapshot), { code: "snapshot_stale" });
    });
  } finally {
    await pool.end();
    await closed;
  }
});

test("a missing owner revision starts at zero and a higher foreign revision cannot expire replay", migrationDbTest, async t => {
  const f = await fixture(t);
  await f.insert("The other owner's first write", { target: other });
  await f.insert("The other owner's second write", { target: other });
  assert.equal((await f.pool.query("SELECT 1 FROM core_owner_state WHERE user_id = $1", [scope.owner])).rowCount, 0);
  assert.deepEqual(await f.state(scope), [{ memory: 0 }]);
  const text = "The reader's first memory";
  const ref = await f.insert(text);
  assert.deepEqual(await f.state(scope), [{ memory: 1 }]);
  const snapshot = await f.mint(ref, text);
  await f.insert("The other owner's third write", { target: other });
  assert.deepEqual(await f.state(other), [{ memory: 3 }]);
  assert.deepEqual(await f.state(scope), [{ memory: 1 }]);
  assert.equal((await f.fetch({ snapshot })).items[0].text, text);
});

test("history returns superseded memory with unavailable source access and current returns null", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "The superseded version of a memo";
  const previous = await f.insert(text, { receipts: [address("historical-message")] });
  const replacement = await f.insert("The current version of a memo");
  const supersession = pg.createPostgresSupersessionStore();
  await f.uow.run(scope.owner, {}, async tx => {
    await supersession.record(tx, scope, { previous, replacement }, [], storedAt + 1);
    await supersession.markHistorical(tx, scope, previous.id, storedAt + 1);
  });
  const historical = { ...previous, revision: previous.revision + 1 };
  const response = await f.fetch({ refs: [replacement, historical], intent: "history" });
  assert.deepEqual(response.items.map(item => item.ref), [replacement, historical]);
  const [, item] = response.items;
  assert.equal(item.text, text);
  assert.equal(item.state, "historical");
  assert.equal(item.provenance.sourceAccess, "unavailable-for-noncurrent-memory");
  assert.deepEqual(item.provenance.sources, []);
  await assert.rejects(f.fetch(direct(historical)), { code: "evidence_unavailable" });
  const card = { ...replacement, type: "card", bodyRevision: 1 };
  const absent = { ...replacement, id: "absent" };
  const rows = await f.read(scope, tx => f.contextRead.evidence(tx, readSetFor(scope),
    [absent, replacement, card, historical], "current"));
  assert.deepEqual(rows.map(row => row?.ref ?? null), [null, replacement, null, null]);
});
