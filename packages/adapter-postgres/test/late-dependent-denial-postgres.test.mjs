import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { cases, checkCase, now, sha } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { capabilities, coreDigest, factIncarnationBody, hostedV1Digest, userFingerprintKey } from "../../core/src/index.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

async function fixture({ pool, source }, owner, name) {
  await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
  await pool.query(`INSERT INTO core_owner_state(user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, true)`, [owner]);

  const uow = pg.createPostgresUnitOfWork(source);
  const secret = name === "keyTransition" ? randomUUID() : null;
  const keys = pg.createPostgresFingerprintKeyProvider(secret, { uow });
  const active = [];
  const options = {
    lineageSecret: randomUUID(), nearDuplicate: false, fingerprintKeys: () => active,
    hashSessionKey: (client, session) => sha(JSON.stringify([client, session])),
  };
  const archiveOptions = { ...options, fingerprintKeys: () => active.map(key => ({ key, pipeline: "core" })) };
  const { raw, sessionLineage } = pg.createPostgresRawPorts(archiveOptions);
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: options.hashSessionKey });
  const identity = { storeId: randomUUID(), cursorKey: randomBytes(32) };
  const storage = {
    name: "postgres", uow, keys, sessionLineage, documentCards,
    capabilities: capabilities({
      embeddingRequiredOnInsert: true, rawArchive: true, sessionLineage: true,
      placement: true, documentCards: true, semanticRetrieval: true, inspect: true,
    }),
    // The same paging identity contract as find-layer-cursors.test.mjs.
    inspect: {
      async identity() { return identity; },
      async list() { throw new Error("unexpected inspect list"); },
      async item() { throw new Error("unexpected inspect item"); },
    },
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    capture: pg.createPostgresCapturePorts({ ...archiveOptions, now: () => now }),
    suppressions: pg.createPostgresSuppressionStore(options),
    placement: pg.createPostgresTopicStore({ ...options, documentCards }),
    memories: pg.createPostgresMemoryStore(options),
    pause: pg.createPostgresPauseStore(),
    ...pg.createPostgresMemoryCandidates(options),
    ...pg.createPostgresMemoryReads(options),
  };
  const denied = async messageId => (await pool.query(`SELECT 1 FROM core_forgotten_sources
    WHERE user_id = $1 AND client = 'capture' AND session_id = 'session-a'
      AND core_namespace IS NULL AND message_id = $2`, [owner, messageId])).rowCount === 1;
  if (!secret) return { storage, denied, active };
  return {
    storage, denied,
    async publish() {
      const key = await userFingerprintKey(secret, owner, pg.HOSTED_FINGERPRINT_LABELS);
      // Only the twin still has a live F1. Stage coverage for every live row
      // before first publication, leaving the earlier forget fact untouched.
      const { rows } = await pool.query("SELECT id, text FROM memories WHERE user_id = $1", [owner]);
      for (const row of rows) {
        await pool.query("UPDATE memories SET core_digests = core_digests || $3::jsonb WHERE user_id = $1 AND id = $2",
          [owner, row.id, JSON.stringify([await coreDigest(row.text, key)])]);
      }
      await keys.publish(owner, key.id);
      active.push(key);
      storage.capabilities = capabilities({ ...storage.capabilities, fingerprintKey: true, shingleSuppression: true });
    },
  };
}

for (const name of [...cases, "keyTransition", "exact", "conflict"]) {
  test("postgres " + name, migrationDbTest, async t => {
    const db = await migrationDatabase(t);
    await checkCase(t, name, owner => fixture(db, owner, name));
  });
}

test("postgres missingRing", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const owner = "missing-ring";
  const { storage, denied } = await fixture(db, owner);
  const scope = { owner, namespace: null };
  const fact = { ...scope, kind: "text", origin: "forget", mode: "full", actionId: "synthetic-forget",
    text: { digests: [await hostedV1Digest("Oak trees line the river.")], keyId: "retired", shingles: ["0".repeat(64)] } };
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  await write(async tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  const key = { scope, client: "capture", sessionId: "session-a", eventId: "missing", payloadDigest: sha("missing") };
  await assert.rejects(write(tx => storage.capture.admit(tx, key, [
    { id: "probe", content: "A separate field.", role: "user", occurredAtMs: now },
  ])), { code: "fingerprint_unavailable" });
  assert.equal(await write(tx => storage.capture.load(tx, key)), null);
  assert.equal(await denied("probe"), false);
});

test("postgres retainedKeyPortHit, metadataCollision, duplicatePositions and safeArchiveAfterDenial", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const owner = "retained";
  const { storage, active, denied } = await fixture(db, owner);
  const scope = { owner, namespace: null };
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const content = "Cedar branches reach the roof.";
  const old = await userFingerprintKey(randomUUID(), owner, pg.HOSTED_FINGERPRINT_LABELS);
  active.push(await userFingerprintKey(randomUUID(), owner, pg.HOSTED_FINGERPRINT_LABELS), old);
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "synthetic-old",
    text: { digests: [await coreDigest(content, old)] } };
  await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  const long = "extended".repeat(50);
  const safe = { id: "message-0", content: "Pines line a path.", role: "user", occurredAtMs: now };
  const messages = [{ ...safe, id: long, content, occurredAtMs: Number.MAX_SAFE_INTEGER },
    safe, { ...safe, id: "repeated" }, { ...safe, id: "repeated", content }];
  const key = { scope, client: "capture", sessionId: "session-a", eventId: "metadata", payloadDigest: sha("metadata") };
  assert.equal((await write(tx => storage.capture.admit(tx, key, messages))).status, "admitted");
  assert.deepEqual((await write(tx => storage.capture.load(tx, key))).messages, messages);
  assert.equal(await denied(long), true);
  assert.equal(await denied("repeated"), true);
  assert.equal(await denied(safe.id), false);
  assert.equal(await denied("message-0-"), false);
  assert.equal((await write(tx => storage.capture.admit(tx, key, [{ ...safe, content }]))).status, "duplicate");
  assert.equal(await denied(safe.id), false);
  const session = { client: key.client, sessionId: key.sessionId };
  assert.equal((await write(tx => storage.raw.importArchive(tx, scope, session, [{ ...safe, id: "repeated" }]))).archived, 1);
  assert.equal(await denied("repeated"), true);
});

test("postgres rollbackOnAdvance and sameTxFinishRevision", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const owner = "atomic";
  const { storage, denied } = await fixture(db, owner);
  const scope = { owner, namespace: null };
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const content = "Apple trees surround the garden.";
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "atomic-forget",
    text: { digests: [await hostedV1Digest(content)] } };
  await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  const key = { scope, client: "capture", sessionId: "session-a", eventId: "atomic", payloadDigest: sha("atomic") };
  const messages = [{ id: "target", role: "user", content, occurredAtMs: now },
    { id: "wrapped\0id", role: "user", content: "", occurredAtMs: now }];
  const admit = tx => storage.capture.admit(tx, key, messages);
  const revision = async () => Number((await db.pool.query(
    "SELECT index_revision FROM core_owner_state WHERE user_id = $1", [owner])).rows[0].index_revision);
  const before = await revision();
  await db.pool.query(`ALTER TABLE core_owner_state ADD CONSTRAINT freeze_revision CHECK (index_revision <= ${before})`);
  await assert.rejects(write(admit));
  assert.equal(await write(tx => storage.capture.load(tx, key)), null);
  assert.equal(await denied("target"), false);
  await db.pool.query("ALTER TABLE core_owner_state DROP CONSTRAINT freeze_revision");
  const boundary = { ...key, eventId: "boundary" };
  const claim = tx => storage.capture.claim(tx, boundary, [], { leaseMs: 60_000 });
  const result = await write(async tx => {
    const lease = await claim(tx);
    assert.equal(lease.status, "claimed");
    const done = await storage.capture.finish(tx, lease.token, []);
    assert.equal((await admit(tx)).status, "admitted");
    return done;
  });
  assert.equal(await denied("target"), true);
  assert.deepEqual((await write(tx => storage.capture.load(tx, key))).messages, messages);
  assert.equal(await revision(), before + 1);
  assert.equal(result.indexRevision, before + 1);
  assert.equal((await write(claim)).result.indexRevision, before + 1);
});
