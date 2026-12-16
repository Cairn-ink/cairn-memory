import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { cases, checkCase, now, sha } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { capabilities, coreDigest, factIncarnationBody, hostedV1Digest, passageShingles, userFingerprintKey } from "../../core/src/index.mjs";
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
  const capture = fingerprintKeys => pg.createPostgresCapturePorts({ ...options, fingerprintKeys, now: () => now });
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
    capture: capture(archiveOptions.fingerprintKeys),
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
  const storedContent = async ({ client, sessionId, messageId }) => (await pool.query(
    "SELECT content FROM raw_messages WHERE user_id = $1 AND client = $2 AND session_id = $3 AND message_id = $4",
    [owner, client, sessionId, messageId])).rows[0]?.content;
  if (!secret) return { storage, denied, active, capture, storedContent };
  return {
    storage, denied, active, capture, storedContent,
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

async function ringFixture(db, owner, mode) {
  const { storage, active, publish, denied, capture } = await fixture(db, owner, mode === "keyless" ? undefined : "keyTransition");
  await publish?.();
  const [signer] = active;
  const scope = { owner, namespace: null };
  const event = { client: "capture", sessionId: "session-a", eventId: "ring" };
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const forgotten = "Cedar branches stretch across the orchard path.";
  const safe = "A notebook records the greenhouse temperature.";
  const messages = [
    { role: "user", occurredAtMs: now, id: "mixed", content: mode === "full" ? safe + " " + forgotten : forgotten },
    { role: "user", occurredAtMs: now, id: "control", content: safe },
  ];
  const fact = { ...scope, kind: "text", origin: "forget", actionId: "ring-forget",
    mode: mode === "full" ? "full" : "exact",
    text: { digests: [signer ? await coreDigest(forgotten, signer) : await hostedV1Digest(forgotten)] } };
  if (mode === "full") {
    fact.text.keyId = signer.id;
    fact.text.shingles = await passageShingles(forgotten, signer, pg.HOSTED_FINGERPRINT_LABELS);
  }
  await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  const key = { scope, ...event, payloadDigest: sha(JSON.stringify(messages)) };
  return { storage, active, capture, write, key, messages, scope, event, denied };
}

for (const shape of ["bare", "wrapped", "combined", "keyless"]) {
  test("postgres capture ring " + shape + " denies a hit and preserves a no-hit control", migrationDbTest, async t => {
    const db = await migrationDatabase(t);
    const { active, capture, write, key, messages, denied } =
      await ringFixture(db, shape, shape === "keyless" ? "keyless" : "full");
    const current = await userFingerprintKey(randomUUID(), shape, pg.HOSTED_FINGERPRINT_LABELS);
    const wrap = key => ({ key, pipeline: "core" });
    let loads = 0;
    const ports = capture(shape === "keyless" ? undefined : async owner => {
      assert.equal(owner, shape);
      loads++;
      if (shape === "wrapped") return active.map(wrap);
      if (shape === "combined") return [wrap(current), ...active];
      return active;
    });
    assert.equal((await write(tx => ports.admit(tx, key, messages))).status, "admitted");
    assert.equal(loads, shape === "keyless" ? 0 : 1);
    assert.equal(await denied("mixed"), true);
    assert.equal(await denied("control"), false);
    assert.deepEqual(await write(tx => ports.deniedModelPositions(tx, key, messages)), [0]);
    assert.equal((await write(tx => ports.claim(tx, key, messages, { leaseMs: 60_000 }))).status, "claimed");
  });
}

function captureService(storage, ports, calls) {
  return createMemoryService({
    storage: { ...storage, capture: ports }, clock: { ...assemblyClock(), nowMs: () => now },
    config: {}, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    embedder: { model: "fixture", dimensions: 1536, async embed() { assert.fail("unexpected embedding"); } },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1,
      async call(stage, { input }) {
        calls.push({ stage, contents: input.messages.map(message => message.content) });
        return { items: [] };
      } },
  });
}

test("postgres unwired capture refuses admission and claim before writes and retries the same event", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const owner = "unwired";
  const { storage, capture, write, key, messages, scope, event, denied } = await ringFixture(db, owner, "exact");
  const unwired = capture();
  const direct = { ...key, eventId: "direct" };
  const calls = [];
  const service = ports => captureService(storage, ports, calls);
  const snapshot = async () => (await db.pool.query(`SELECT index_revision, fact_epoch,
    (SELECT count(*)::int FROM capture_events WHERE user_id = $1) AS events,
    (SELECT count(*)::int FROM core_forgotten_sources WHERE user_id = $1) AS denials,
    (SELECT count(*)::int FROM raw_messages WHERE user_id = $1) AS archived
    FROM core_owner_state WHERE user_id = $1`, [owner])).rows[0];
  const before = await snapshot();
  assert.deepEqual([before.events, before.denials, before.archived], [0, 0, 0]);
  const error = { code: "fingerprint_unavailable" };
  await assert.rejects(write(tx => unwired.admit(tx, direct, messages)), error);
  assert.deepEqual(await snapshot(), before);
  // Reject even a transient insert that would be rolled back later.
  await db.pool.query("ALTER TABLE capture_events ADD CONSTRAINT no_capture CHECK (false)");
  await assert.rejects(service(unwired).enqueueCapture(scope, { ...event, messages }), error);
  await assert.rejects(write(tx => unwired.claim(tx, direct, messages, { leaseMs: 60_000 })), error);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(calls, []);
  await db.pool.query("ALTER TABLE capture_events DROP CONSTRAINT no_capture");
  // Core blanks exact hits before admission. Retry the original batch directly to check both verdicts.
  assert.equal((await write(tx => storage.capture.admit(tx, direct, messages))).status, "admitted");
  assert.equal(await denied("mixed"), true);
  assert.equal(await denied("control"), false);
  const wired = service(storage.capture);
  assert.equal((await wired.enqueueCapture(scope, { ...event, messages })).status, "accepted");
  assert.deepEqual((await write(tx => storage.capture.load(tx, key))).messages, [{ ...messages[0], content: "" }, messages[1]]);
  const queued = await snapshot();
  await assert.rejects(service(unwired).runCapture(scope, event), error);
  assert.deepEqual(await snapshot(), queued);
  assert.deepEqual((await db.pool.query("SELECT core_lease_token, core_dispatched FROM capture_events WHERE event_id = $1",
    [event.eventId])).rows,
    [{ core_lease_token: null, core_dispatched: null }]);
  assert.deepEqual(calls, []);
  assert.equal((await wired.runCapture(scope, event)).status, "done");
  assert.deepEqual(calls, [{ stage: "extract", contents: [messages[1].content] }]);
});

test("postgres unwired service dispatches only after a classified retry or for a keyless owner", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  for (const mode of ["full", "keyless"]) {
    const owner = "retry-" + mode;
    const { storage, capture, write, key, messages, scope, event, denied } = await ringFixture(db, owner, mode);
    const calls = [];
    const unwired = capture();
    // Admit the original batch at the port so Core cannot blank the hit before classification.
    const admit = ports => write(async tx => {
      const result = await ports.admit(tx, key, messages);
      await storage.raw.recordLineage(tx, key, messages);
      return result;
    });
    if (mode === "full") {
      await assert.rejects(admit(unwired), { code: "fingerprint_unavailable" });
      assert.equal((await db.pool.query("SELECT 1 FROM capture_events WHERE user_id = $1", [owner])).rowCount, 0);
      assert.equal((await db.pool.query("SELECT 1 FROM core_forgotten_sources WHERE user_id = $1", [owner])).rowCount, 0);
      const service = captureService(storage, unwired, calls);
      assert.deepEqual(await service.runCapture(scope, event), { status: "failed", code: "not_found" });
      assert.deepEqual(calls, []);
    }
    const ports = mode === "full" ? storage.capture : unwired;
    assert.equal((await admit(ports)).status, "admitted");
    assert.deepEqual((await write(tx => ports.load(tx, key))).messages, messages);
    assert.equal(await denied("mixed"), true);
    assert.equal(await denied("control"), false);
    assert.deepEqual(await write(tx => ports.deniedModelPositions(tx, key, messages)), [0]);
    const service = captureService(storage, ports, calls);
    assert.equal((await service.runCapture(scope, event)).status, "done");
    assert.deepEqual(calls, [{ stage: "extract", contents: [messages[1].content] }]);
  }
});
