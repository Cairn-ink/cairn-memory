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
  return { contextRead, uow, memories, fence: reads.fence, service: createMemoryService(hostedContextReadDeps(storage)) };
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
  async function insert(text, { target = scope, source = mcp, receipts = [] } = {}) {
    const row = await uow.run(target.owner, {}, tx => memories.insert(tx, target, {
      text, kind: "fact", origin: "explicit", textHash: `sha256:${digest(text)}`, confidence: 0.4, source,
      embedding: { model: "fixture", vector: [1, ...Array(1535).fill(0)] },
    }, receipts, storedAt));
    return { type: "memory", scope: target, id: row.id, revision: row.revision };
  }
  async function mint(ref, text, sources = []) {
    const set = readSetFor(ref.scope);
    const receipts = await Promise.all(sources.map(async receipt => ({ ...receipt, excerpt: null,
      id: await canonicalReceiptId(ref.scope.owner, ref.scope.namespace, ref.id, receipt), eventId: receipt.messageId,
      createdAtMs: storedAt,
    })));
    const row = { type: "memory", ref, text, qualification: null, sourceAccess: "available", receipts,
      metadata: { state: "active", reviewState: "none", filing: { status: "unfiled" }, kind: "fact",
        origin: "explicit", confidence: 0.4 },
      receiptCoverage: { status: "complete", included: receipts.length, omitted: 0 },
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
const settle = promise => promise.then(value => ({ value }), error => ({ error }));
const address = (messageId, client = "capture", sessionId = "ordinary-session") =>
  ({ client, sessionId, messageId, role: "user", occurredAtMs: storedAt });

function assertWithheld(response, text, code) {
  assert.ok(!JSON.stringify(response).includes(text), "withheld text is absent from the whole response");
  assert.equal(response.error?.code, code);
}

test("delivery rereads a legacy suppression that leaves the owner revision intact", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "A personal note suppressed by a legacy writer";
  const ref = await f.insert(text);
  await f.pool.query("UPDATE core_owner_state SET legacy_facts_ready = true WHERE user_id = $1", [scope.owner]);
  const snapshot = await f.mint(ref, text);
  const before = await settle(f.fetch({ snapshot }));
  const version = async () => (await f.pool.query("SELECT index_revision, fact_epoch FROM core_owner_state WHERE user_id = $1",
    [scope.owner])).rows[0];
  const generation = await version();
  await f.pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding)
    SELECT 'legacy-forget', user_id, 'text', 'forget', text_hash, embedding FROM memories WHERE user_id = $1 AND id = $2`,
  [scope.owner, ref.id]);
  assert.deepEqual(await version(), generation);
  assertWithheld(await settle(f.fetch({ snapshot })), text, "snapshot_stale");
  assertWithheld(await settle(f.fetch(direct(ref))), text, "evidence_unavailable");
  assert.equal(before.value?.items[0].text, text);
});

test("delivery omits memory text after the service forgets it", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "Sensitive text removed by the normal forget path";
  const ref = await f.insert(text);
  const snapshot = await f.mint(ref, text);
  const before = await settle(f.fetch({ snapshot }));
  assert.equal((await f.service.forget(scope, ref.id, mcp, { expectedRevision: ref.revision })).status, "forgotten");
  assertWithheld(await settle(f.fetch({ snapshot })), text, "snapshot_stale");
  assertWithheld(await settle(f.fetch(direct(ref))), text, "evidence_unavailable");
  assert.equal(before.value?.items[0].text, text);
});

test("a durable Raw purge withholds memory text even when the memory row remains", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "Sensitive text removed by the durable purge path";
  const receipt = address("purged-message");
  const ref = await f.insert(text, { receipts: [receipt] });
  await f.pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
    VALUES ($1, $2, $3, $4, $1, $5, $6, to_timestamp($7::double precision / 1000))`,
  [receipt.messageId, scope.owner, receipt.client, receipt.sessionId, receipt.role, text, receipt.occurredAtMs]);
  const snapshot = await f.mint(ref, text, [receipt]);
  const before = await settle(f.fetch({ snapshot }));
  const { raw } = pg.createPostgresRawPorts({ lineageSecret: "fixture" });
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "purge",
    text: { digests: [await coreDigest(text)] } };
  const purged = await f.uow.run(scope.owner, { pauseLock: true }, tx => raw.purgeWithheld(tx, scope, [{ fact }]));
  assert.equal(purged.rawDeleted, 1);
  assert.equal((await f.read(scope, tx => f.memories.get(tx, scope, ref.id))).text, text);
  assert.equal((await f.pool.query("SELECT 1 FROM core_forgotten_sources WHERE user_id = $1 AND message_id = $2",
    [scope.owner, receipt.messageId])).rowCount, 1);
  assertWithheld(await settle(f.fetch({ snapshot })), text, "snapshot_stale");
  assertWithheld(await settle(f.fetch(direct(ref))), text, "evidence_unavailable");
  assert.equal(before.value?.items[0].text, text);
});

test("address-only evidence omits MCP aliases, tombstones and durable source denials", migrationDbTest, async t => {
  const f = await fixture(t);
  const safe = address("allowed-message");
  const logical = address("logical-message", "desktop", "mcp-save:logical");
  const physical = address("physical-message", "mcp", "mcp-save:physical");
  const tombstoned = address("tombstoned-message");
  const denied = address("denied-message", "desktop", "mcp-save:denied");
  const copied = address("copied-message", "lineage-client", "copied-session");
  const unsafe = [logical, physical, tombstoned, denied, copied];
  for (const receipt of [logical, physical, denied]) {
    await f.insert(`Explicit save alias for ${receipt.sessionId}`,
      { source: { ...mcp, client: "desktop", sessionId: receipt.sessionId } });
  }
  const ref = await f.insert("Memory with mixed receipt visibility", { receipts: [safe, ...unsafe] });
  await f.pool.query(`INSERT INTO capture_raw_fences (user_id, client, session_id)
    VALUES ($1, 'mcp', $2), ($1, 'desktop', $3), ($1, $4, 'fenced-ancestor')`,
  [scope.owner, logical.sessionId, physical.sessionId, copied.client]);
  await f.pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    VALUES ($1, $2, $3, $4, $5), ($1, $2, 'fenced-ancestor', $4, $5)`,
  [scope.owner, copied.client, copied.sessionId, digest(copied.messageId), digest("copied content")]);
  await f.pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, 'forgotten-sharer', $2, $3, $4, 'user', now())`,
  [scope.owner, tombstoned.client, tombstoned.sessionId, tombstoned.messageId]);
  await f.pool.query(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
    VALUES ($1, 'mcp', $2, $3)`, [scope.owner, denied.sessionId, denied.messageId]);
  f.statements.length = 0;
  const response = await f.fetch(direct(ref));
  const [item] = response.items;
  assert.equal(item.text, "Memory with mixed receipt visibility");
  assert.equal(item.qualification, null);
  assert.deepEqual(item.provenance.coverage, { status: "budget_exhausted", included: 1, omitted: unsafe.length });
  const id = await canonicalReceiptId(scope.owner, scope.namespace, ref.id, safe);
  assert.deepEqual(item.provenance.receiptMetadata, [{ memoryId: ref.id, memoryRevision: ref.revision, receiptId: id }]);
  const [row] = await f.read(scope, tx => f.contextRead.evidence(tx, readSetFor(scope), [ref], "current"));
  assert.deepEqual(row.receipts, [{ ...safe, id, eventId: safe.messageId, createdAtMs: storedAt, excerpt: null }]);
  const wire = JSON.stringify(response);
  for (const receipt of unsafe) {
    assert.ok(!wire.includes(receipt.messageId));
    if (receipt.sessionId !== safe.sessionId) assert.ok(!wire.includes(receipt.sessionId));
    assert.ok(!wire.includes(await canonicalReceiptId(scope.owner, scope.namespace, ref.id, receipt)));
  }
  assert.ok(!f.statements.some(sql => /\braw_messages\b/u.test(sql)), "evidence and the final fence leave Raw unread");
  const receipts = Array.from({ length: 17 }, (_, i) => address(`budget-message-${i}`));
  const overBudget = await f.insert("Memory with more than sixteen safe receipts", { receipts });
  const [limited] = (await f.fetch(direct(overBudget))).items;
  assert.equal(limited.provenance.receiptMetadata.length, 16);
  assert.deepEqual(limited.provenance.coverage, { status: "budget_exhausted", included: 16, omitted: null });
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
  assertWithheld(await settle(f.fetch(direct(rebound))), text, "evidence_unavailable");
  assertWithheld(await settle(f.fetch(direct({ ...privateRef, scope }))), "A memory in another namespace", "evidence_unavailable");
  const lookups = f.statements.filter(sql => /FROM memories WHERE .*id = ANY/su.test(sql));
  assert.equal(lookups.length, 4);
  assert.ok(lookups.every(sql => /WHERE user_id = \$1 AND array_position\(\$2::text\[\], core_namespace\) IS NOT NULL/u.test(sql)));
  const snapshot = await f.mint(foreign, text);
  assertWithheld(await settle(f.fetch({ snapshot })), text, "snapshot_stale");
  assert.equal((await f.fetch({ snapshot }, other)).items[0].text, text);
});

test("a new pool and store replay the snapshot through the real final fence", migrationDbTest, async t => {
  const f = await fixture(t);
  const text = "An unchanged memory survives reconnecting";
  const ref = await f.insert(text);
  const snapshot = await f.mint(ref, text);
  const original = await settle(f.fetch({ snapshot }));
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
    assert.deepEqual(replayed, original.value);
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
  assertWithheld(await settle(f.fetch(direct(historical))), text, "evidence_unavailable");
  const card = { ...replacement, type: "card", bodyRevision: 1 };
  const absent = { ...replacement, id: "absent" };
  const rows = await f.read(scope, tx => f.contextRead.evidence(tx, readSetFor(scope),
    [absent, replacement, card, historical], "current"));
  assert.deepEqual(rows.map(row => row?.ref ?? null), [null, replacement, null, null]);
});
