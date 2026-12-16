import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { quoteCases, quoteChecks, blankedOutputs, budgetChecks, dispatchChecks, batchOutputs, cases, checkCase, scenarioCases, installFact, limits, now, refreshChecks, retainedOutputs, sentenceChecks,
  sha, tokenChecks, wrapperChecks } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { capabilities, coreDigest, factIncarnationBody, hostedV1Digest, passageShingles, userFingerprintKey } from "../../core/src/index.mjs";
import * as pg from "../src/index.mjs";
import { createRawFactVerdict } from "../src/raw-visibility.mjs";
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
  const storedMemories = async () => (await pool.query(
    "SELECT id, revision, text FROM memories WHERE user_id = $1", [owner])).rows;
  if (!secret) return { storage, denied, active, capture, storedContent, storedMemories };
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
  // These independent owners each exercise every delivery surface. Keep the
  // normal migration timeout per scenario, including the safe-source control.
  const runs = ["mixed", "mixedParaphrase"].includes(name)
    ? scenarioCases(name)
    : [["", (t, open) => checkCase(t, name, open)]];
  for (const [suffix, run] of runs) {
    test(["postgres", name, suffix].filter(Boolean).join(" "), migrationDbTest, async t => {
      const db = await migrationDatabase(t);
      await run(t, owner => fixture(db, owner, name));
    });
  }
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
  await assert.rejects(write(tx => storage.raw.archive(tx, key, [
    { id: "probe", content: "A separate field.", role: "user", occurredAtMs: now },
  ])), { code: "fingerprint_unavailable" });
  assert.equal((await db.pool.query("SELECT 1 FROM raw_messages WHERE user_id = $1", [owner])).rowCount, 0);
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

function captureService(storage, ports, calls, config = {}) {
  return createMemoryService({
    storage: { ...storage, capture: ports }, clock: { ...assemblyClock(), nowMs: () => now },
    config, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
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

test("postgres retained exact MAC on sentence and line boundaries", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const owner = "retained-output";
  const { storage, publish, active } = await fixture(db, owner, "keyTransition");
  await publish();
  await retainedOutputs(storage, owner, async ({ scope, write }, text) => {
    const [old] = active;
    active.unshift(await userFingerprintKey(randomUUID(), owner, pg.HOSTED_FINGERPRINT_LABELS));
    const fact = { ...scope, kind: "text", origin: "forget", actionId: "old", mode: "exact",
      text: { digests: [await coreDigest(text, old)] } };
    await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  });
});

test("postgres limits", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  await limits((await fixture(db, "limits")).storage);
  const scope = { owner: "cap-verdict", namespace: null };
  const key = await userFingerprintKey(randomUUID(), scope.owner, pg.HOSTED_FINGERPRINT_LABELS);
  const fact = { ...scope, actionId: "cap", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await coreDigest("An unrelated turn.", key)] } };
  const verdict = createRawFactVerdict(scope, [{ fact }], { fingerprintKeys: () => [key] });
  const turn = { client: "capture", sessionId: "session-a", messageId: "repeat", occurredAtMs: now };
  const retired = { ...fact, mode: "full", text: { digests: [await hostedV1Digest("Other notes.")],
    keyId: "retired", shingles: ["0".repeat(64)] } };
  const exact = { ...fact, text: { digests: [await hostedV1Digest("A separate turn.")] } };
  const ordered = createRawFactVerdict(scope, [{ fact: retired }, { fact: exact }],
    { fingerprintKeys: () => [], throwOnKeyFailure: true });
  await assert.rejects(ordered({ ...turn, content: "A separate turn." }), { code: "fingerprint_unavailable" });
  const repeated = "Go. ".repeat(2_001);
  assert.equal(await verdict({ ...turn, content: repeated }), "unavailable");
  const sign = t.mock.method(globalThis.crypto.subtle, "sign");
  assert.equal(await verdict({ ...turn, content: repeated.slice(0, 4 * 350) }), "visible");
  // At most one MAC per distinct contiguous run plus the whole-body check.
  assert.ok(sign.mock.callCount() <= 351);
});

test("postgres missing signing IDs roll back hits and controls until the ring recovers", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  for (const mode of ["exact", "full"]) {
    const { storage, scope, active, write, key, messages, capture, denied, event } = await ringFixture(db, "gap-" + mode, mode);
    const unrelated = await userFingerprintKey(randomUUID(), scope.owner, pg.HOSTED_FINGERPRINT_LABELS);
    const calls = [];
    const batch = [{ ...messages[0], content: messages[1].content + " " + messages[0].content }, messages[1]];
    for (const ring of [[], [unrelated], [{ key: unrelated, pipeline: "core" }]]) {
      const ports = capture(() => ring);
      await assert.rejects(write(tx => ports.admit(tx, key, batch)),
        { code: "fingerprint_unavailable", detail: "missing_forget_signer" });
      assert.equal((await db.pool.query("SELECT 1 FROM capture_events WHERE user_id = $1", [scope.owner])).rowCount, 0);
      assert.equal((await db.pool.query("SELECT 1 FROM core_forgotten_sources WHERE user_id = $1", [scope.owner])).rowCount, 0);
      assert.deepEqual(await captureService(storage, ports, calls).runCapture(scope, event),
        { status: "failed", code: "not_found" });
      assert.deepEqual(calls, []);
    }
    const restored = capture(() => [unrelated, ...active]);
    assert.equal((await write(tx => restored.admit(tx, key, batch))).status, "admitted");
    assert.equal(await denied("mixed"), true);
    assert.equal(await denied("control"), false);
    assert.deepEqual(await write(tx => restored.deniedModelPositions(tx, key, batch)), [0]);
    assert.equal((await captureService(storage, restored, calls).runCapture(scope, event)).status, "done");
    assert.deepEqual(calls, [{ stage: "extract", contents: [messages[1].content] }]);
  }
});

test("postgres provider outage at claim or dispatch releases the lease and retries", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  for (const point of ["claim", "dispatch", "sign"]) {
    const { storage, active, capture, scope, event, messages, write, key } = await ringFixture(db, "outage-" + point, "full");
    const calls = [];
    const good = captureService(storage, storage.capture, calls);
    assert.equal((await good.enqueueCapture(scope, { ...event, messages: [messages[1]] })).status, "accepted");
    const broken = capture(() => {
      if (point === "sign") return [{ id: active[0].id, signingKey: {} }];
      throw new Error("synthetic provider outage");
    });
    if (point === "sign") {
      // No prepared token here. A broken signer must also abort classification
      // itself when there is no earlier ring-probe failure to catch it.
      await assert.rejects(write(tx => broken.deniedModelPositions(tx, key, [messages[1]])),
        { code: "fingerprint_unavailable" });
    }
    const service = captureService(storage, { ...storage.capture,
      ...(point === "claim" ? { claim: broken.claim } : { deniedModelPositions: broken.deniedModelPositions }),
    }, calls);
    if (point === "claim") await assert.rejects(service.runCapture(scope, event), { code: "fingerprint_unavailable" });
    else assert.deepEqual(await service.runCapture(scope, event), { status: "failed", code: "fingerprint_unavailable" });
    assert.deepEqual(calls, []);
    const { rows: [row] } = await db.pool.query(
      "SELECT core_lease_token, core_dispatched, core_failure_code FROM capture_events WHERE user_id = $1", [scope.owner]);
    assert.equal(row.core_lease_token, null);
    assert.equal(row.core_failure_code, null);
    assert.ok(!row.core_dispatched);
    assert.equal((await good.runCapture(scope, event)).status, "done");
    assert.deepEqual(calls, [{ stage: "extract", contents: [messages[1].content] }]);
  }
});

for (const wired of [false, true]) {
  test("postgres keyed fact arriving after admission commits " + (wired ? "with signer" : "without signer"),
    migrationDbTest, async t => {
      const db = await migrationDatabase(t);
      const owner = "clean-source";
      const { storage, denied, active } = await fixture(db, owner);
      const scope = { owner, namespace: null };
      const signer = await userFingerprintKey(randomUUID(), owner, pg.HOSTED_FINGERPRINT_LABELS);
      active.push(signer);
      const text = "The spare brass lantern sits behind the painted cabinet.";
      const fact = { ...scope, kind: "text", origin: "forget", actionId: "late", mode: "full",
        text: { digests: [await coreDigest(text, signer)], keyId: signer.id,
          shingles: await passageShingles(text, signer, pg.HOSTED_FINGERPRINT_LABELS) } };
      const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
      const key = { scope, client: "capture", sessionId: "session-a", eventId: "clean", payloadDigest: sha("clean") };
      await write(tx => storage.capture.admit(tx, key, [
        { id: "clean", role: "user", content: "Capture one message.", occurredAtMs: now },
        { id: "mixed", role: "user", content: "Keep this maintenance detail in mind. " + text, occurredAtMs: now },
      ]));
      const install = store => write(tx => store.writeFact(tx, fact, sha(factIncarnationBody(fact))));
      assert.ok((await install(wired ? storage.suppressions : pg.createPostgresSuppressionStore())).created);
      // Unavailable evidence still denies both addresses. With the signer we
      // can distinguish the clean source from the contained forgotten text.
      assert.equal(await denied("clean"), !wired);
      assert.equal(await denied("mixed"), true);
    });
}

test("postgres preparation rechecks facts, signer domains and private copies at admission and claim", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const sign = t.mock.method(globalThis.crypto.subtle, "sign");
  for (const stage of ["admit", "claim"]) {
    for (const change of ["fact", "ring", "copy"]) {
      const owner = stage + "-" + change;
      const { active, capture, storage, write, key, scope, messages, denied } = await ringFixture(db, owner, "exact");
      const clean = messages[1];
      const hit = { ...clean, content: clean.content + " " + messages[0].content };
      const after = change === "copy" ? hit : clean;
      const ports = capture(() => active);
      const prepare = () => storage.uow.run(owner, { readOnly: true }, tx =>
        ports.prepareSourceDenials(tx, key, [clean]));
      if (stage === "claim") await write(tx => ports.admit(tx, key, [clean]));
      const preparation = await prepare();
      assert.ok(preparation);
      if (change === "fact") {
        const fact = { ...scope, kind: "text", origin: "forget", actionId: "new", mode: "exact",
          text: { digests: [await hostedV1Digest(clean.content)] } };
        await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
      }
      if (change === "ring") {
        const retained = active[0];
        active[0] = await userFingerprintKey(randomUUID(), owner, pg.HOSTED_FINGERPRINT_LABELS);
        await assert.rejects(write(tx => stage === "claim"
          ? ports.claim(tx, key, [clean], { leaseMs: 60_000, preparation })
          : ports.admit(tx, key, [clean], preparation)), { code: "fingerprint_unavailable" });
        assert.equal(await denied(clean.id), false);
        active.push(retained);
        sign.mock.resetCalls();
      }
      if (stage === "claim") {
        // Simulate a host-produced pending row that was never classified by this port.
        await db.pool.query("DELETE FROM core_forgotten_sources WHERE user_id = $1", [owner]);
        if (change === "copy") await db.pool.query(
          "UPDATE capture_events SET raw_request = jsonb_set(raw_request, '{messages,0,content}', to_jsonb($2::text)) WHERE user_id = $1",
          [owner, hit.content]);
        assert.equal((await write(tx => ports.claim(tx, key, [clean], { leaseMs: 60_000, preparation }))).status, "claimed");
      } else assert.equal((await write(tx => ports.admit(tx, key, [after], preparation))).status, "admitted");
      if (change === "ring") assert.ok(sign.mock.calls.some(({ arguments: args }) =>
        new TextDecoder().decode(args[2]) === clean.content.toLowerCase()));
      assert.equal(await denied(clean.id), change !== "ring", owner);
    }
  }
});

test("postgres exact cedar sentence cannot reach document extraction", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const { storage, scope, key, messages, event, denied, write } = await ringFixture(db, "cedar", "exact");
  const calls = [];
  const api = captureService(storage, storage.capture, calls, { documentCards: { enabled: true } });
  const mixed = { ...messages[0], content: messages[1].content + " " + messages[0].content };
  assert.deepEqual(await write(tx => storage.capture.deniedModelPositions(tx, key, [mixed, messages[1]])), [0]);
  assert.equal((await api.enqueueCapture(scope, { ...event, messages: [mixed] })).status, "accepted");
  assert.equal(await denied(mixed.id), true);
  assert.equal((await api.runCapture(scope, event, { document: true })).status, "done");
  assert.deepEqual(calls, []);
  assert.deepEqual((await api.recent(scope, { limit: 10 })).items, []);
});

test("postgres repeated bodies share verdicts and exact hits skip shingles", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const { storage, scope, key, messages, write, denied } = await ringFixture(db, "repeats", "full");
  const text = "Cedar branches stretch across the orchard path.";
  const sign = t.mock.method(globalThis.crypto.subtle, "sign");
  const duplicates = Array.from({ length: 24 }, (_, i) => ({ ...messages[0], id: String(i), content: text }));
  assert.deepEqual(await write(tx => storage.capture.deniedModelPositions(tx, key, duplicates)), duplicates.map((_, i) => i));
  assert.equal(sign.mock.callCount(), 1);
  sign.mock.resetCalls();
  const prepare = copies => storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.capture.prepareSourceDenials(tx, key, copies));
  const preparation = await prepare([messages[1]]);
  assert.ok(sign.mock.callCount() > 1);
  sign.mock.resetCalls();
  assert.equal((await write(tx => storage.capture.admit(tx, key, [messages[1]], preparation))).status, "admitted");
  assert.equal(await denied(messages[1].id), false);
  assert.equal(sign.mock.calls.filter(({ arguments: args }) => args[2].byteLength > 0).length, 0);
});

for (const [lang, forgotten, content] of quoteCases) {
  test("postgres quote-led exact " + lang, migrationDbTest, async t => {
    const owner = "quote-" + lang;
    const { storage, active, publish } = await fixture(await migrationDatabase(t), owner, "keyTransition");
    await publish();
    await quoteChecks(storage, owner, active[0], forgotten, content);
  });
}

for (const check of [tokenChecks, wrapperChecks, sentenceChecks, blankedOutputs, budgetChecks, dispatchChecks]) {
  test("postgres " + check.name, migrationDbTest, async t => {
    const db = await migrationDatabase(t);
    const { storage, active, publish } = await fixture(db, check.name, "keyTransition");
    await publish();
    if ([blankedOutputs, budgetChecks, dispatchChecks].includes(check)) return check(storage, check.name, active[0]);
    if (check !== sentenceChecks) return check(t, storage, check.name, active[0]);
    await check(storage, check.name, active[0], pg.HOSTED_FINGERPRINT_LABELS, async () => {
      active.unshift(await userFingerprintKey(randomUUID(), check.name, pg.HOSTED_FINGERPRINT_LABELS));
    });
  });
}

test("postgres extraction and document refresh", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  await refreshChecks(async owner => (await fixture(db, owner)).storage);
});

test("postgres unkeyed empty shingles match omitted shingles", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  for (const owner of ["empty", "omitted"]) {
    const { storage } = await fixture(db, owner);
    const scope = { owner, namespace: null };
    const text = { digests: [await coreDigest("Go.")] };
    if (owner === "empty") Object.assign(text, { keyId: null, shingles: [] });
    const fact = { ...scope, actionId: "empty", mode: "full", kind: "text", origin: "forget", text };
    const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
    await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
    const event = { client: "capture", sessionId: "session-a", eventId: "direct" };
    const messages = [{ id: "turn", role: "user", content: "A notebook.", occurredAtMs: now }];
    const key = { scope, ...event, payloadDigest: sha("test") };
    const service = captureService(storage, storage.capture, []);
    assert.equal((await service.enqueueCapture(scope, { ...event, eventId: "enqueue", messages })).status, "accepted");
    assert.equal((await write(tx => storage.capture.admit(tx, key, messages))).status, "admitted");
    assert.deepEqual(await write(tx => storage.capture.deniedModelPositions(tx, key, messages)), []);
    await sentenceChecks((await fixture(db, owner + "-sha")).storage, owner + "-sha");
  }
});

test("postgres concurrent shingle spellings in both orders", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  for (const prefix of ["Notebook. ", "Notebook, "]) {
    for (const reverse of [false, true]) {
      const owner = "spell-" + prefix.charCodeAt(8) + "-" + reverse;
      const { storage, active, publish } = await fixture(db, owner, "keyTransition");
      await publish();
      const [key] = active;
      // With the comma, only shingle containment can prove the match.
      const batch = [prefix + "Ced\0ar.", prefix + "Cedar."];
      const grams = await passageShingles("Cedar.", key, pg.HOSTED_FINGERPRINT_LABELS);
      await batchOutputs(storage, owner, context => installFact(context, "Cedar.", "full", key, grams),
        reverse ? batch.reverse() : batch);
    }
  }
});

test("postgres retained full outputs", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const owner = "retained-full";
  const { storage, active, publish } = await fixture(db, owner, "keyTransition");
  await publish();
  await retainedOutputs(storage, owner, async (context, text) => {
    const [old] = active;
    active.unshift(await userFingerprintKey(randomUUID(), owner, pg.HOSTED_FINGERPRINT_LABELS));
    await installFact(context, text, "full", old, await passageShingles(text, old, pg.HOSTED_FINGERPRINT_LABELS));
  });
});
