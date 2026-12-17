import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { capabilities, coreDigest, factIncarnationBody, userFingerprintKey } from "../../core/src/index.mjs";
import { allDigests, fingerprintLegacyCapture, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresCapturePorts, createPostgresFingerprintKeyProvider, createPostgresMemoryReads,
  createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawPorts, createPostgresSuppressionStore,
  createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "capture-owner";
const otherOwner = "another-capture-owner";
const write = { pauseLock: true };
const read = { readOnly: true };
const options = { leaseMs: 60_000 };
const messages = [
  { id: "message", role: "user", content: "Capture one message.", occurredAtMs: 10 },
];
const event = {
  scope: { owner, namespace: null }, client: "client", eventId: "event", sessionId: "session",
  payloadDigest: "a".repeat(64),
};
const terminal = { code: "invalid_input", retryable: false };

async function database(t, captureOptions, afterQuery) {
  const { pool } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [owner, otherOwner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true), ($2, true)", [owner, otherOwner]);
  const backends = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const client = await pool.connect();
      backends.push(client.processID);
      return {
        async query(sql, params) {
          const result = await client.query(sql, params);
          await afterQuery?.(sql);
          return result;
        },
        release: (destroy) => client.release(destroy),
      };
    },
  });
  const { lineageSecret = randomBytes(32).toString("hex"), ...overrides } = captureOptions ?? {};
  return { pool, uow, backends, capture: createPostgresCapturePorts({ lineageSecret, ...overrides }) };
}

function holdWrite(uow, operation) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = uow.run(owner, write, async (tx) => {
    const result = await operation(tx);
    entered.resolve(result);
    await release.promise;
    return result;
  });
  return { ready: Promise.race([entered.promise, done]), done, release: release.resolve };
}

async function waitForBlock(pool, backends, offset, waiter) {
  const settled = waiter.then(() => true, () => true);
  const deadline = performance.now() + 3_000;
  while (performance.now() < deadline) {
    const [holder, waiting] = backends.slice(offset);
    if (waiting) {
      assert.notEqual(holder, waiting);
      const { rows: [{ blocked }] } = await pool.query(
        "SELECT $2::int = ANY(pg_blocking_pids($1)) AS blocked", [waiting, holder],
      );
      if (blocked) return;
    }
    if (await Promise.race([settled, delay(20, false)])) assert.fail("contender completed while the first write held its lock");
  }
  assert.fail("Postgres did not report the expected lock wait");
}

test("Postgres finish preserves retained digest domains with near-duplicate detection enabled", migrationDbTest, async (t) => {
  let nearReads = 0;
  const { pool, uow, capture } = await database(t, { nearDuplicate: true, fingerprintKeys: () => [key, oldKey] }, (sql) => {
    if (sql.includes("<=>")) nearReads++;
  });
  const { scope } = event;
  const key = await userFingerprintKey("capture-fingerprint-fixture", owner, HOSTED_FINGERPRINT_LABELS);
  const content = "A separate capture detail.";
  const current = await coreDigest(content, key);
  const oldKey = await userFingerprintKey("synthetic-retained", owner, HOSTED_FINGERPRINT_LABELS);
  const retained = { ...await coreDigest(content, oldKey), label: "archive" };
  const digests = [current, retained];
  const embedding = index => ({ model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === index)) });
  const hash = text => createHash("sha256").update(text).digest("hex");
  const store = createPostgresSuppressionStore();
  const memories = createPostgresMemoryStore();
  await uow.run(owner, write, async tx => {
    const existing = "An unrelated existing detail.";
    await memories.insert(tx, scope, { kind: "fact", origin: "explicit", confidence: 1, text: existing,
      textHash: `sha256:${hash(existing)}`, source: { kind: "mcp", client: null, sessionId: null }, embedding: embedding(0) }, [], 1);
    const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "retained", text: {
      digests: [{ ...await coreDigest("Forgotten detail", oldKey), label: "archive" }],
    } };
    await store.writeFact(tx, fact, hash(factIncarnationBody(fact)));
  });
  const claim = await uow.run(owner, write, tx => capture.claim(tx, event, messages, options));
  assert.equal(claim.status, "claimed");
  const { token } = await uow.run(owner, write, tx => capture.beginDispatch(tx, claim.token));
  const result = await uow.run(owner, write, tx => capture.finish(tx, token, [{
    content, kind: "fact", confidence: 1, textHash: `sha256:${hash(content)}`, digests, embedding: embedding(1), receipts: [],
  }]));
  assert.deepEqual(result.memories.map(({ outcome }) => outcome), ["inserted"]);
  assert.ok(nearReads > 0);
  const { rows: [stored] } = await pool.query("SELECT core_digests FROM memories WHERE user_id = $1 AND id = $2", [owner, result.memories[0].id]);
  assert.deepEqual(stored.core_digests, digests);
});

test("Postgres finish rejects extra properties on its batch and digest arrays", migrationDbTest, async (t) => {
  const { uow, capture } = await database(t);
  const claim = await uow.run(owner, write, tx => capture.claim(tx, event, messages, options));
  const item = {
    content: "A capture detail.", kind: "fact", confidence: 1, textHash: `sha256:${"f".repeat(64)}`,
    embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) }, receipts: [],
  };
  const digest = { alg: "sha256", value: "f".repeat(64), pipeline: "core", keyId: null, redactionVersion: 1 };
  const malformedBatch = Object.assign([item], { extra: true });
  const malformedDigests = Object.assign([digest], { extra: true });
  for (const items of [malformedBatch, [{ ...item, digests: malformedDigests }]]) {
    await assert.rejects(uow.run(owner, write, tx => capture.finish(tx, claim.token, items)), { code: "invalid_input" });
  }
  assert.equal((await uow.run(owner, write, tx => capture.finish(tx, claim.token, [item]))).memories.length, 1);
});

test("Postgres finish advances once after an overlapping hosted write and invalidates its read token", migrationDbTest, async (t) => {
  const { snapshot } = createPostgresMemoryReads();
  const readSet = { owner, namespaces: [null] };
  let preCaptureToken;
  const { pool, uow, capture } = await database(t, undefined, async (sql) => {
    if (!sql.startsWith("INSERT INTO memories") || preCaptureToken) return;
    const { rows } = await pool.query(`UPDATE core_owner_state SET index_revision = index_revision + 1
      WHERE user_id = $1 RETURNING index_revision`, [owner]);
    assert.deepEqual(rows, [{ index_revision: "11" }]);
    preCaptureToken = await uow.run(owner, read, tx => snapshot.stateToken(tx, readSet));
  });
  await pool.query("UPDATE core_owner_state SET index_revision = 10 WHERE user_id = $1", [owner]);
  const claim = await uow.run(owner, write, tx => capture.claim(tx, event, messages, options));
  const { token } = await uow.run(owner, write, tx => capture.beginDispatch(tx, claim.token));
  const result = await uow.run(owner, write, tx => capture.finish(tx, token, ["First detail", "Second detail"].map((content, index) => ({
    content, kind: "fact", confidence: 1, textHash: `sha256:${createHash("sha256").update(content).digest("hex")}`,
    embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === index)) }, receipts: [],
  }))));

  assert.equal(result.memories.length, 2);
  assert.equal(result.indexRevision, 12);
  const { rows: [state] } = await pool.query("SELECT index_revision FROM core_owner_state WHERE user_id = $1", [owner]);
  assert.equal(state.index_revision, "12");
  assert.ok(preCaptureToken);
  await assert.rejects(uow.run(owner, read, tx => snapshot.assertUnchanged(tx, readSet, preCaptureToken)), { code: "cursor_stale" });
  const replay = await uow.run(owner, write, tx => capture.claim(tx, event, messages, options));
  assert.equal(replay.status, "rawReplay");
  assert.deepEqual(replay.result, result);
});

test("Postgres finish rejects a receipt source fenced after claim", migrationDbTest, async (t) => {
  const lineageSecret = randomBytes(32).toString("hex");
  const { uow, capture } = await database(t, { lineageSecret });
  const { raw } = createPostgresRawPorts({ lineageSecret });
  const { scope, client, sessionId } = event;
  const claim = await uow.run(owner, write, tx => capture.claim(tx, event, messages, options));
  await uow.run(owner, write, tx => raw.fenceSession(tx, scope, { client, sessionId }));
  await assert.rejects(uow.run(owner, write, tx => capture.finish(tx, claim.token, [{
    content: "A memory from the fenced source.", kind: "fact", confidence: 1,
    textHash: `sha256:${"f".repeat(64)}`,
    embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) },
    receipts: [{ client, sessionId, messageId: messages[0].id, role: messages[0].role, occurredAtMs: messages[0].occurredAtMs }],
  }])), { code: "lineage_fenced" });
});

test("Postgres finish and replay report a later Raw archive's revision from the same run", migrationDbTest, async (t) => {
  const lineageSecret = randomBytes(32).toString("hex");
  const { uow, capture } = await database(t, { lineageSecret });
  const { raw } = createPostgresRawPorts({ lineageSecret });
  await uow.run(owner, write, tx => capture.admit(tx, event, messages));
  const claim = await uow.run(owner, write, tx => capture.claim(tx, event, messages, options));
  const result = await uow.run(owner, write, async tx => {
    const finished = await capture.finish(tx, claim.token, []);
    assert.equal(finished.indexRevision, 0);
    assert.equal((await raw.archive(tx, event, messages)).archived, 1);
    return finished;
  });
  assert.equal(result.indexRevision, 1);
  const replay = await uow.run(owner, write, tx => capture.claim(tx, event, messages, options));
  assert.equal(replay.status, "rawReplay");
  assert.deepEqual(replay.result, result);
});

for (const format of ["current key", "legacy hosted"]) {
  test(`core capture finish withholds a contained forgotten passage from a ${format} fact`, migrationDbTest, async (t) => {
    const { pool, uow, capture } = await database(t);
    const { scope, client, sessionId, eventId } = event;
    const selection = { client, sessionId, eventId };
    const suppressions = createPostgresSuppressionStore();
    const memories = createPostgresMemoryStore();
    const secret = "capture-fingerprint-fixture";
    const keys = createPostgresFingerprintKeyProvider(secret, { uow });
    const key = await userFingerprintKey(secret, owner, HOSTED_FINGERPRINT_LABELS);
    await keys.publish(owner, key.id);
    await pool.query("UPDATE core_owner_state SET legacy_facts_ready = true WHERE user_id = $1", [owner]);

    const forgotten = "The spare brass lantern sits behind the painted cabinet.";
    const contained = `Keep this maintenance detail in mind. ${forgotten}`;
    const unrelated = "Log small purchases in the blue notebook.";
    const { text_hmac, shingles, key_id } = await fingerprintLegacyCapture(forgotten, key, HOSTED_FINGERPRINT_LABELS);
    const digest = await (format === "legacy hosted" ? hostedV1Digest(forgotten) : coreDigest(forgotten, key));
    const vector = Float32Array.from({ length: 1536 }, (_, index) => Number(index === 0));
    const sha256Hex = text => createHash("sha256").update(text).digest("hex");
    const clock = { nowMs: Date.now, monotonicMs: () => performance.now(), sha256Hex,
      hmacHex: (secret, text) => createHmac("sha256", secret).update(text).digest("hex") };
    const tokens = { countTokens: () => 100 };
    const service = createMemoryService({
      storage: {
        name: "Postgres", uow, suppressions, memories, keys, ...createPostgresMemoryReads(),
        pause: createPostgresPauseStore(),
        capabilities: capabilities({ fingerprintKey: true, embeddingRequiredOnInsert: true }),
        capture: {
          ...capture,
          // Exercise the Core finish transaction with real memory inserts until
          // the Postgres capture port provides its own finish implementation.
          async finish(tx, _token, items) {
            const inserted = [];
            for (const { content, receipts, ...item } of items) {
              const { id, revision } = await memories.insert(tx, scope, {
                ...item, text: content, origin: "inferred", source: { kind: "capture", client, sessionId },
              }, receipts, clock.nowMs());
              inserted.push({ id, revision, outcome: "inserted" });
            }
            return { indexRevision: inserted.length, memories: inserted, suppressedCount: 0, duplicateCount: 0, counters: {} };
          },
        },
      },
      config: {}, clock, tokens, gate: { async assertOpen() {} },
      model: {
        model: "fixture", contextWindow: 40_000, ...tokens,
        async call() {
          return { items: [contained, unrelated].map(content => ({
            content, kind: "fact", confidence: 0.9, sourceIndices: [0],
          })) };
        },
      },
      embedder: {
        model: "fixture", dimensions: vector.length,
        async embed(texts) {
          // The fact arrives after the pre-embedding snapshot, so the final
          // snapshot must supply it for the capture write to withhold the copy.
          assert.deepEqual(texts, [contained.toLowerCase(), unrelated.toLowerCase()]);
          if (format === "legacy hosted") {
            await pool.query(`INSERT INTO suppressions
              (id, user_id, kind, origin, text_hash, text_hmac, shingles, key_id, embedding)
              VALUES ('legacy-passage', $1, 'text', 'forget', $2, $3, $4, $5, $6)`,
            [owner, digest.value, text_hmac, shingles, key_id, JSON.stringify([...vector])]);
          } else {
            const fact = { ...scope, actionId: "forget-passage", kind: "text", origin: "forget", mode: "full",
              text: { digests: [digest], shingles, keyId: key_id } };
            await uow.run(owner, write, tx => suppressions.writeFact(tx, fact, sha256Hex(factIncarnationBody(fact))));
          }
          return texts.map(() => vector);
        },
      },
    });

    assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
    const done = await service.runCapture(scope, selection);
    assert.equal(done.status, "done", done.code);
    assert.deepEqual((await pool.query("SELECT text FROM memories WHERE user_id = $1 ORDER BY text", [owner])).rows,
      [{ text: unrelated }]);
    assert.equal(done.result.memories.length, 1);

    const passages = [{ digests: await allDigests(unrelated, key), shingles: [], keyId: key.id }];
    const snapshot = await uow.run(owner, read, tx => suppressions.snapshot(tx, scope, { passages }));
    assert.equal(snapshot.passages.length, 1);
    const [{ fact }] = snapshot.passages;
    assert.deepEqual(fact.text.shingles, shingles);
    assert.equal(fact.text.keyId, key.id);
    const expectedDigest = digest.keyId === null ? digest : { ...digest, label: digest.pipeline };
    assert.deepEqual(fact.text.digests.find(({ alg }) => alg === digest.alg), expectedDigest);
  });
}

test("capture concurrency gives two connections exactly one lease for an identity", migrationDbTest, async (t) => {
  const { pool, uow, capture, backends } = await database(t);
  const claim = (tx) => capture.claim(tx, event, messages, options);
  const holder = holdWrite(uow, claim);
  let waiter;
  try {
    const first = await holder.ready;
    assert.equal(first.status, "claimed");
    waiter = uow.run(owner, write, claim);
    await waitForBlock(pool, backends, 0, waiter);
    holder.release();
    assert.deepEqual(await waiter, { status: "processing" });
    const { rows } = await pool.query("SELECT core_lease_token FROM capture_events WHERE user_id = $1", [owner]);
    assert.deepEqual(rows, [{ core_lease_token: first.token }]);
  } finally {
    holder.release();
    await Promise.allSettled([holder.done, waiter]);
  }
});

test("admission concurrency keeps the first outbox and rejects a changed digest", migrationDbTest, async (t) => {
  const { pool, uow, capture, backends } = await database(t);
  const holder = holdWrite(uow, (tx) => capture.admit(tx, event, messages));
  const conflict = { ...event, payloadDigest: "b".repeat(64) };
  let waiter;
  try {
    assert.deepEqual(await holder.ready, { status: "admitted" });
    waiter = uow.run(owner, write, (tx) => capture.admit(tx, conflict, [{ ...messages[0], content: "" }]));
    const rejected = assert.rejects(waiter, { code: "event_payload_conflict" });
    await waitForBlock(pool, backends, 0, waiter);
    holder.release();
    await rejected;
    assert.deepEqual(await uow.run(owner, read, (tx) => capture.load(tx, event)), { key: event, messages });
    await assert.rejects(uow.run(owner, write, (tx) => capture.claim(tx, conflict, messages, options)),
      { code: "event_payload_conflict" });
  } finally {
    holder.release();
    await Promise.allSettled([holder.done, waiter]);
  }
});

test("different owners admit and claim the same identity without waiting or sharing rows", migrationDbTest, async (t) => {
  const { uow, capture, backends } = await database(t);
  const other = { ...event, scope: { owner: otherOwner, namespace: null } };
  const fresh = (key) => async (tx) => {
    assert.deepEqual(await capture.admit(tx, key, messages), { status: "admitted" });
    return capture.claim(tx, key, messages, options);
  };
  const holder = holdWrite(uow, fresh(event));
  let otherWrite;
  try {
    const first = await holder.ready;
    otherWrite = uow.run(otherOwner, write, fresh(other));
    const second = await otherWrite;
    assert.equal(second.status, "claimed");
    assert.notEqual(backends[0], backends[1]);
    assert.notEqual(first.token, second.token);
    await assert.rejects(uow.run(otherOwner, write, (tx) => capture.beginDispatch(tx, first.token)),
      { code: "stale_admission" });
  } finally {
    holder.release();
    await Promise.allSettled([holder.done, otherWrite]);
  }
  const privateKey = { ...event, eventId: "private" };
  await uow.run(owner, write, (tx) => capture.admit(tx, privateKey, messages));
  await uow.run(otherOwner, read, async (tx) => {
    assert.equal(await capture.load(tx, { ...privateKey, scope: other.scope }), null);
    assert.deepEqual(await capture.status(tx, other.scope, privateKey.eventId), { status: "unknown" });
    await assert.rejects(capture.load(tx, privateKey), { code: "internal_error" });
  });
  await assert.rejects(uow.run(otherOwner, write, (tx) => capture.claim(tx, privateKey, messages, options)),
    { code: "internal_error" });
  const otherPrivate = { ...privateKey, scope: other.scope };
  const isolated = await uow.run(otherOwner, write, (tx) => capture.claim(tx, otherPrivate, messages, options));
  assert.equal(isolated.status, "claimed");
});

test("dispatch, lease expiry, abandon retries and rollback keep token ownership", migrationDbTest, async (t) => {
  let now = 1;
  const { uow, capture } = await database(t, { now: () => now });
  const claim = (tx) => capture.claim(tx, event, messages, options);
  const first = await uow.run(owner, write, claim);
  assert.equal(first.status, "claimed");
  const dispatch = (tx) => capture.beginDispatch(tx, first.token);
  const abandon = (tx) => capture.abandon(tx, first.token, { code: "storage_error", retryable: true });
  for (const command of [claim, dispatch, abandon]) {
    await assert.rejects(uow.run(owner, {}, command), { code: "internal_error" });
    await assert.rejects(uow.run(owner, { ...write, ...read }, command), { code: "internal_error" });
  }
  assert.deepEqual(await uow.run(owner, write, dispatch), { token: first.token });
  assert.deepEqual(await uow.run(owner, write, dispatch), { token: first.token });
  await assert.rejects(uow.run(owner, write, async (tx) => {
    await abandon(tx);
    await assert.rejects(dispatch(tx), { code: "stale_admission" });
  }), { code: "stale_admission" });
  assert.deepEqual(await uow.run(owner, write, dispatch), { token: first.token });
  await uow.run(owner, write, abandon);
  const second = await uow.run(owner, write, claim);
  assert.equal(second.status, "claimed");
  assert.notEqual(first.token, second.token);
  await uow.run(owner, write, (tx) => capture.abandon(tx, first.token, terminal));
  assert.deepEqual(await uow.run(owner, write, claim), { status: "processing" });
  now += options.leaseMs;
  const third = await uow.run(owner, write, claim);
  assert.equal(third.status, "claimed");
  assert.notEqual(third.token, second.token);
  await assert.rejects(uow.run(owner, write, (tx) => capture.abandon(tx, second.token, terminal)),
    { code: "stale_admission" });
  await uow.run(owner, write, (tx) => capture.abandon(tx, third.token, terminal));
  assert.deepEqual(await uow.run(owner, write, claim), { status: "duplicate" });
});

test("admission status is read-only and ranks pending, failed, then done", migrationDbTest, async (t) => {
  const { pool, uow, capture } = await database(t);
  const done = { ...event, client: "done" };
  const failed = { ...event, client: "failed" };
  const pending = { ...event, client: "pending" };
  const admit = (key, batch = messages) => uow.run(owner, write, (tx) => capture.admit(tx, key, batch));
  const status = (client) => uow.run(owner, read, (tx) => capture.status(tx, event.scope, event.eventId, client));
  const dump = async () => (await pool.query(`
    SELECT to_jsonb(e) AS row, xmin::text AS version FROM capture_events e WHERE user_id = $1 ORDER BY client
  `, [owner])).rows;
  assert.deepEqual(await status(), { status: "unknown" });
  await admit(done);
  // A stored result represents a finish committed by the writer.
  const result = { indexRevision: 3, memories: [], suppressedCount: 0, duplicateCount: 0, counters: {} };
  await pool.query("UPDATE capture_events SET status = 'completed', core_result = $3 WHERE user_id = $1 AND client = $2",
    [owner, done.client, result]);
  assert.deepEqual(await status(), { status: "done" });
  const replay = await admit(done);
  replay.result.memories.push({ id: "modified" });
  assert.deepEqual(await uow.run(owner, write, (tx) => capture.claim(tx, done, messages, options)),
    { status: "rawReplay", result });
  await admit(failed);
  await uow.run(owner, write, async (tx) => {
    const { token } = await capture.claim(tx, failed, messages, options);
    await capture.abandon(tx, token, { ...terminal, message: "Discard this private detail." });
  });
  const codeOnly = { status: "failed", code: terminal.code };
  assert.deepEqual(await status(), codeOnly);
  const withheld = [{ ...messages[0], id: "free\u0000form\ud800", content: "" }];
  await admit(pending, withheld);
  await uow.run(owner, write, async (tx) => {
    assert.deepEqual(await capture.load(tx, pending), { key: pending, messages: withheld });
    const { token } = await capture.claim(tx, pending, withheld, options);
    await capture.abandon(tx, token, { code: "storage_error", retryable: true });
  });
  const before = await dump();
  assert.deepEqual(await status(), { status: "pending" });
  assert.deepEqual(await status(pending.client), { status: "pending" });
  assert.deepEqual(await status(failed.client), codeOnly);
  assert.deepEqual(await status(done.client), { status: "done" });
  assert.deepEqual(await dump(), before);
});

test("source filter rechecks admitted times and requires both MACs for a fork", migrationDbTest, async (t) => {
  const secret = randomBytes(32).toString("hex");
  const { pool, uow, capture } = await database(t, { lineageSecret: secret });
  const original = "fenced-session";
  const message = messages[0];
  const mac = (value) => createHmac("sha256", secret).update(value).digest("hex");
  const messageMac = mac(message.id);
  const contentMac = mac("\0cairn:raw-lineage-content:" +
    JSON.stringify([owner, event.client, message.id, message.content]));
  await pool.query("INSERT INTO capture_raw_fences (user_id, client, session_id) VALUES ($1, $2, $3)",
    [owner, event.client, original]);
  await pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    VALUES ($1, $2, $3, $4, NULL), ($1, $2, $3, $5, $6)`,
  [owner, event.client, original, mac("id-only"), mac("another-id"), contentMac]);
  const eligible = (batch, key = event) => uow.run(owner, read, (tx) => capture.eligible(tx, key, batch));
  const seedFact = (fact) => {
    const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
    return uow.run(owner, write, (tx) => createPostgresSuppressionStore().writeFact(tx, fact, incarnation));
  };
  const value = createHash("sha256").update(message.content).digest("hex");
  await seedFact({ owner, actionId: "text", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [{ alg: "sha256", value, pipeline: "core", redactionVersion: 1, keyId: null }] } });
  assert.deepEqual(await eligible(messages, { ...event, sessionId: original }), []);
  assert.deepEqual(await eligible(messages), [0]);
  await uow.run(owner, write, async (tx) => {
    await capture.admit(tx, event, messages);
    await capture.claim(tx, event, [{ ...message, occurredAtMs: 20 }], options);
  });
  await seedFact({ owner, actionId: "window", origin: "forget", kind: "window", client: event.client,
    window: { startMs: 10, endMs: 20 } });
  const recheck = (positions) => uow.run(owner, {}, (tx) => capture.assertEligible(tx, event, positions));
  await assert.rejects(recheck([0]), { code: "suppressed" });
  assert.deepEqual(await eligible([{ ...message, occurredAtMs: 20 }]), [0]);

  await pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    VALUES ($1, $2, $3, $4, $5)`, [owner, event.client, original, messageMac, contentMac]);
  assert.deepEqual(await eligible([{ ...message, occurredAtMs: 20 }]), []);
  assert.deepEqual(await eligible([{ ...message, content: "Different", occurredAtMs: 20 }]), [0]);
  await assert.rejects(recheck([]), { code: "lineage_fenced" });
});

for (const [legacyState, ledgerState, retryStatus, eventStatus] of [
  ["completed", "completed", "duplicate", "done"],
  ["pending", "pending", "processing", "pending"],
  ["queued", "queued", "processing", "pending"],
  ["failed", "queued", "duplicate", "failed"],
]) {
  test(`legacy retry preserves a ${legacyState} capture`, migrationDbTest, async (t) => {
    const { pool, uow, capture } = await database(t);
    const key = { ...event, eventId: "capture-event" };
    const raw = { client: key.client, event_id: key.eventId, session_id: key.sessionId,
      messages: [{ id: messages[0].id, role: messages[0].role, content: messages[0].content }] };
    const { rows: before } = await pool.query(`INSERT INTO capture_events
      (user_id, client, event_id, session_id, received_at, raw_request, status, memory_count)
      VALUES ($1, $2, $3, $4, clock_timestamp(), $5, $6, $7) RETURNING *`,
    [owner, key.client, key.eventId, key.sessionId, raw, ledgerState, ledgerState === "completed" ? 2 : 0]);
    if (legacyState === "failed") {
      await pool.query(`INSERT INTO jobs (id, user_id, capture_id, kind, status, attempts, error_code)
        VALUES ($1, $2, $3, 'ingest', 'failed', 1, 'extraction_failed')`,
      [crypto.randomUUID(), owner, `${key.client}:${key.eventId}`]);
    }
    assert.deepEqual(await uow.run(owner, write, (tx) => capture.admit(tx, key, messages)), { status: retryStatus });
    assert.deepEqual(await uow.run(owner, write, (tx) => capture.claim(tx, key, messages, options)), { status: retryStatus });
    assert.equal(await uow.run(owner, read, (tx) => capture.load(tx, key)), null);
    assert.deepEqual(await uow.run(owner, read, (tx) => capture.status(tx, key.scope, key.eventId, key.client)),
      { status: eventStatus });
    assert.deepEqual((await pool.query("SELECT * FROM capture_events WHERE user_id = $1", [owner])).rows, before);
  });
}

// Mirror the stored request fields that the parser and scrubber consume.
function storedRequest(raw) {
  const request = typeof raw === "string" ? JSON.parse(raw) : raw;
  assert.match(request.client, /^[\s\S]{1,200}$/u);
  assert.match(request.event_id, /^[\s\S]{8,200}$/u);
  assert.match(request.session_id, /^[\s\S]{1,200}$/u);
  assert.ok(Array.isArray(request.messages) && request.messages.length <= 24);
  if (request.boundary !== undefined) assert.ok(["PreCompact", "SessionEnd"].includes(request.boundary));
  assert.ok(request.messages.length || request.boundary);
  for (const message of request.messages) {
    assert.deepEqual(Object.keys(message).sort(), [
      "content", "id", ...(message.occurred_at === undefined ? [] : ["occurred_at"]), "role",
    ]);
    assert.match(message.id, /^[\s\S]{1,200}$/u);
    assert.ok(["user", "assistant"].includes(message.role));
    assert.equal(typeof message.content, "string");
    if (message.occurred_at !== undefined) {
      assert.equal(message.occurred_at, new Date(message.occurred_at).toISOString());
    }
  }
  return request;
}

test("a Core admission stores a parseable prepared request", migrationDbTest, async (t) => {
  const { pool, uow, capture } = await database(t);
  const key = { ...event, eventId: "capture-event", scope: { owner, namespace: "private" } };
  const batch = [messages[0], { id: "blank", role: "assistant", content: "", occurredAtMs: null }];
  assert.deepEqual(await uow.run(owner, write, (tx) => capture.admit(tx, key, batch)), { status: "admitted" });
  const { rows: [{ raw_request: raw }] } = await pool.query("SELECT raw_request FROM capture_events");
  assert.deepEqual(storedRequest(raw), {
    client: key.client, event_id: key.eventId, session_id: key.sessionId,
    messages: [
      { id: batch[0].id, role: batch[0].role, content: batch[0].content,
        occurred_at: new Date(batch[0].occurredAtMs).toISOString() },
      { id: batch[1].id, role: batch[1].role, content: batch[1].content },
    ],
  });
  assert.deepEqual(await uow.run(owner, read, (tx) => capture.load(tx, key)), { key, messages: batch });
});

test("a standalone claim stores a parseable request with no messages", migrationDbTest, async (t) => {
  const { pool, uow, capture } = await database(t);
  const key = { ...event, eventId: "capture-event" };
  assert.equal((await uow.run(owner, write, (tx) => capture.claim(tx, key, messages, options))).status, "claimed");
  const { rows: [{ raw_request: raw }] } = await pool.query("SELECT raw_request FROM capture_events");
  assert.deepEqual(storedRequest(raw), {
    client: key.client, event_id: key.eventId, session_id: key.sessionId, boundary: "SessionEnd", messages: [],
  });
  assert.equal(await uow.run(owner, read, (tx) => capture.load(tx, key)), null);
});

test("Core message metadata round-trips when it exceeds stored request bounds", migrationDbTest, async (t) => {
  const { pool, uow, capture } = await database(t);
  const key = { ...event, client: "c".repeat(201) };
  const batch = [{ ...messages[0], id: "\u0000".repeat(201), occurredAtMs: Number.MAX_SAFE_INTEGER }];
  await uow.run(owner, write, (tx) => capture.admit(tx, key, batch));
  const { rows: [{ raw_request: raw }] } = await pool.query("SELECT raw_request FROM capture_events");
  assert.deepEqual(storedRequest(raw), {
    client: key.client.slice(0, 200), event_id: "event---", session_id: key.sessionId,
    messages: [{ id: "message-0", role: batch[0].role, content: batch[0].content }],
  });
  await pool.query(`UPDATE capture_events SET raw_request = jsonb_set(raw_request, '{messages,0,content}', '""')`);
  assert.deepEqual(await uow.run(owner, read, (tx) => capture.load(tx, key)),
    { key, messages: [{ ...batch[0], content: "" }] });
});

test("a Core admission completed by the hosted service deduplicates both retry paths", migrationDbTest, async (t) => {
  const { pool, uow, capture } = await database(t);
  const key = { ...event, eventId: "capture-event", scope: { owner, namespace: "archive" } };
  const admit = () => uow.run(owner, write, (tx) => capture.admit(tx, key, messages));
  const claim = () => uow.run(owner, write, (tx) => capture.claim(tx, key, messages, options));
  assert.deepEqual(await admit(), { status: "admitted" });
  const { rows: [completed] } = await pool.query(`UPDATE capture_events
    SET status = 'completed', memory_count = greatest(memory_count, $4)
    WHERE user_id = $1 AND client = $2 AND event_id = $3 RETURNING *`, [owner, key.client, key.eventId, 1]);
  assert.equal(completed.core_payload_digest, key.payloadDigest);
  assert.equal(completed.core_result, null);
  assert.deepEqual(await uow.run(owner, read, (tx) => capture.status(tx, key.scope, key.eventId)), { status: "done" });
  assert.deepEqual(await admit(), { status: "duplicate" });
  assert.deepEqual(await claim(), { status: "duplicate" });
  assert.deepEqual((await pool.query("SELECT * FROM capture_events")).rows, [completed]);
});

test("hosted completion takes precedence over a stale Core failure", migrationDbTest, async (t) => {
  const { pool, uow, capture } = await database(t);
  const key = { ...event, eventId: "capture-event" };
  await uow.run(owner, write, async (tx) => {
    await capture.admit(tx, key, messages);
    const { token } = await capture.claim(tx, key, messages, options);
    await capture.abandon(tx, token, terminal);
  });
  await pool.query(`UPDATE capture_events SET status = 'completed', memory_count = greatest(memory_count, $4)
    WHERE user_id = $1 AND client = $2 AND event_id = $3`, [owner, key.client, key.eventId, 1]);
  assert.deepEqual(await uow.run(owner, read, (tx) => capture.status(tx, key.scope, key.eventId)), { status: "done" });
});

for (const state of ["pending", "queued"]) {
  test(`a Core admission held ${state} by the hosted service reports processing`, migrationDbTest, async (t) => {
    const { pool, uow, capture } = await database(t);
    const key = { ...event, eventId: "capture-event" };
    const admit = () => uow.run(owner, write, (tx) => capture.admit(tx, key, messages));
    assert.deepEqual(await admit(), { status: "admitted" });
    const identity = [owner, key.client, key.eventId];
    const { rows: [held] } = state === "pending"
      ? await pool.query(`UPDATE capture_events SET raw_archive_from = $4
          WHERE user_id = $1 AND client = $2 AND event_id = $3 RETURNING *`, [...identity, 0])
      : await pool.query(`UPDATE capture_events SET status = 'queued'
          WHERE user_id = $1 AND client = $2 AND event_id = $3 RETURNING *`, identity);
    assert.equal(held.status, state);
    assert.deepEqual(await admit(), { status: "processing" });
    assert.deepEqual(await uow.run(owner, write, (tx) => capture.claim(tx, key, messages, options)),
      { status: "processing" });
    assert.deepEqual(await uow.run(owner, read, (tx) => capture.status(tx, key.scope, key.eventId)), { status: "pending" });
    assert.deepEqual((await pool.query("SELECT * FROM capture_events")).rows, [held]);
  });
}

test("a proven fork rechecks the ancestor's namespace on read and write", migrationDbTest, async (t) => {
  const secret = randomBytes(32).toString("hex");
  const { pool, uow, capture } = await database(t, { lineageSecret: secret });
  const ancestor = { ...event, scope: { owner, namespace: "work" }, sessionId: "ancestor-session" };
  const replay = { ...event, scope: { owner, namespace: "personal" } };
  const { id, content } = messages[0];
  const mac = (value) => createHmac("sha256", secret).update(value).digest("hex");
  await pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    VALUES ($1, $2, $3, $4, $5)`, [owner, ancestor.client, ancestor.sessionId, mac(id),
    mac("\0cairn:raw-lineage-content:" + JSON.stringify([owner, ancestor.client, id, content]))]);
  await uow.run(owner, write, (tx) => capture.claim(tx, replay, messages, options));
  const eligible = () => uow.run(owner, read, (tx) => capture.eligible(tx, replay, messages));
  const suppress = (sessionId) => {
    const fact = { owner, namespace: ancestor.scope.namespace, actionId: sessionId, origin: "forget",
      kind: "session", session: { client: ancestor.client, sessionId } };
    const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
    return uow.run(owner, write, (tx) => createPostgresSuppressionStore().writeFact(tx, fact, incarnation));
  };
  await suppress(replay.sessionId);
  assert.deepEqual(await eligible(), [0]);
  await suppress(ancestor.sessionId);
  assert.deepEqual(await eligible(), []);
  await assert.rejects(uow.run(owner, {}, (tx) => capture.assertEligible(tx, replay, [0])), { code: "lineage_fenced" });

  // A tagged outbox can identify an ancestor with the same session ID in another namespace.
  await uow.run(owner, write, (tx) => capture.admit(tx, { ...ancestor, eventId: "ancestor-event" }, messages));
  const sameSession = { ...replay, sessionId: ancestor.sessionId, eventId: "same-session-replay" };
  assert.deepEqual(await uow.run(owner, read, (tx) => capture.eligible(tx, sameSession, messages)), []);
});

async function hashedFork(t, selectHasher = (hashSessionKey) => hashSessionKey) {
  const secret = randomBytes(32).toString("hex");
  const sessionKey = randomBytes(32);
  const hashSessionKey = (client, sessionId) =>
    createHmac("sha256", sessionKey).update(JSON.stringify([client, sessionId])).digest("hex");
  const { pool, uow, capture } = await database(t, { lineageSecret: secret, hashSessionKey: selectHasher(hashSessionKey) });
  const ancestor = { ...event, client: 'client"', scope: { owner, namespace: "archive" }, sessionId: "source\n🌿" };
  const replay = { ...ancestor, scope: { owner, namespace: "replay" }, sessionId: event.sessionId };
  const { id, content } = messages[0];
  const mac = (value) => createHmac("sha256", secret).update(value).digest("hex");
  await pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    VALUES ($1, $2, $3, $4, $5)`, [owner, ancestor.client, ancestor.sessionId, mac(id),
    mac("\0cairn:raw-lineage-content:" + JSON.stringify([owner, ancestor.client, id, content]))]);
  await uow.run(owner, write, (tx) => capture.claim(tx, replay, messages, options));
  const eligible = (ports = capture) => uow.run(owner, read, (tx) => ports.eligible(tx, replay, messages));
  const recheck = (ports = capture) => uow.run(owner, {}, (tx) => ports.assertEligible(tx, replay, [0]));
  const suppress = (actionId, sessionId) => {
    const sessionKeyHash = hashSessionKey(ancestor.client, sessionId);
    const fact = { ...ancestor.scope, actionId, origin: "forget", kind: "session",
      session: { client: ancestor.client, sessionKeyHash } };
    const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
    return uow.run(owner, write, (tx) => createPostgresSuppressionStore().writeFact(tx, fact, incarnation));
  };
  return { ancestor, eligible, recheck, suppress, withoutHasher: createPostgresCapturePorts({ lineageSecret: secret }) };
}

test("a proven fork checks hashed ancestor facts across namespaces on read and write", migrationDbTest, async (t) => {
  const { ancestor, eligible, recheck, suppress, withoutHasher } = await hashedFork(t);
  await suppress("different-hash", "unrelated-session");
  assert.deepEqual(await eligible(), [0]);
  await recheck();
  await suppress("matching-hash", ancestor.sessionId);
  await Promise.all([
    eligible().then((positions) => assert.deepEqual(positions, [])),
    assert.rejects(recheck(), { code: "lineage_fenced" }),
  ]);
  await Promise.all([
    eligible(withoutHasher).then((positions) => assert.deepEqual(positions, [])),
    assert.rejects(recheck(withoutHasher), { code: "lineage_fenced" }),
  ]);
});

test("a proven fork checks the host hash before allowing an unrelated session fact", migrationDbTest, async (t) => {
  const inputs = [];
  const { ancestor, eligible, recheck, suppress } = await hashedFork(t, (hashSessionKey) => (client, sessionId) => {
    inputs.push([client, sessionId]);
    return hashSessionKey(client, sessionId);
  });
  await suppress("different-hash", "unrelated-session");
  assert.deepEqual(await eligible(), [0]);
  await recheck();
  assert.deepEqual(inputs, Array.from({ length: 2 }, () => [ancestor.client, ancestor.sessionId]));
});

test("an unrelated hashed fact allows capture with 1,001 ID-only lineage sessions", migrationDbTest, async (t) => {
  const lineageSecret = randomBytes(32).toString("hex");
  const sessionKey = randomBytes(32);
  const hashedAnchors = new Set();
  const hashSessionKey = (client, sessionId) => {
    if (sessionId.startsWith("legacy-")) hashedAnchors.add(sessionId);
    return createHmac("sha256", sessionKey).update(JSON.stringify([client, sessionId])).digest("hex");
  };
  const { pool, uow, capture } = await database(t, { lineageSecret, hashSessionKey });
  const messageMac = createHmac("sha256", lineageSecret).update(messages[0].id).digest("hex");
  // Reused message IDs make these legacy anchors candidates without proving ancestry.
  await pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    SELECT $1, $2, 'legacy-' || n, $3, NULL FROM generate_series(1, 1001) AS n`,
  [owner, event.client, messageMac]);
  const fact = { owner, actionId: "different-hash", origin: "forget", kind: "session",
    session: { client: event.client, sessionKeyHash: hashSessionKey(event.client, "unrelated-session") } };
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  await uow.run(owner, write, (tx) => createPostgresSuppressionStore().writeFact(tx, fact, incarnation));

  assert.deepEqual(await uow.run(owner, read, (tx) => capture.eligible(tx, event, messages)), [0]);
  assert.equal(hashedAnchors.size, 1_001);
  hashedAnchors.clear();
  await uow.run(owner, write, (tx) => capture.claim(tx, event, messages, options));
  await uow.run(owner, {}, (tx) => capture.assertEligible(tx, event, [0]));
  assert.equal(hashedAnchors.size, 1_001);
});

for (const [name, hashSessionKey] of [
  ["throws", () => { throw new Error("synthetic hasher failure"); }],
  ["returns null", () => null],
]) {
  test(`a proven fork is withheld when the host session hasher ${name}`, migrationDbTest, async (t) => {
    const { ancestor, eligible, recheck, suppress } = await hashedFork(t, () => hashSessionKey);
    await suppress("matching-hash", ancestor.sessionId);
    await Promise.all([
      eligible().then((positions) => assert.deepEqual(positions, [])),
      assert.rejects(recheck(), { code: "lineage_fenced" }),
    ]);
  });
}

test("an ID-only anchor withholds a replay with a signing secret", migrationDbTest, async (t) => {
  const secret = randomBytes(32).toString("hex");
  const { pool, uow, capture } = await database(t, { lineageSecret: secret });
  const ancestor = "ancestor-session";
  const messageMac = createHmac("sha256", secret).update(messages[0].id).digest("hex");
  await pool.query("INSERT INTO capture_raw_fences (user_id, client, session_id) VALUES ($1, $2, $3)",
    [owner, event.client, ancestor]);
  await pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    VALUES ($1, $2, $3, $4, NULL)`, [owner, event.client, ancestor, messageMac]);
  const eligible = (batch) => uow.run(owner, read, (tx) => capture.eligible(tx, event, batch));
  await uow.run(owner, write, (tx) => capture.claim(tx, event, messages, options));
  assert.deepEqual(await eligible(messages), []);
  assert.deepEqual(await eligible([{ ...messages[0], content: "" }]), []);
  assert.deepEqual(await eligible([{ ...messages[0], id: "unrelated" }]), [0]);
  await assert.rejects(uow.run(owner, {}, (tx) => capture.assertEligible(tx, event, [0])), { code: "lineage_fenced" });
});

test("capture port construction refuses missing, empty, or invalid lineage signing secrets", () => {
  const invalidSecret = { value: randomBytes(32).toString("hex") };
  const expected = { name: "CoreError", code: "invalid_input", message: "invalid_input" };
  assert.throws(() => createPostgresCapturePorts(), expected);
  for (const lineageSecret of [undefined, "", null, invalidSecret]) {
    assert.throws(() => createPostgresCapturePorts({ lineageSecret }), expected);
  }
});

for (const operation of ["beginDispatch", "abandon"]) {
  test(`${operation} refuses a lease that expires at token lock acquisition`, migrationDbTest, async (t) => {
    let now = 0;
    let locks = 0;
    const { pool, uow, capture } = await database(t, { now: () => now }, (sql) => {
      if (sql.includes("core_lease_token = $2 FOR UPDATE")) {
        locks++;
        now = options.leaseMs + 1;
      }
    });
    const { token } = await uow.run(owner, write, (tx) => capture.claim(tx, event, messages, options));
    now = options.leaseMs - 1;
    await assert.rejects(uow.run(owner, write, (tx) =>
      operation === "abandon" ? capture.abandon(tx, token, terminal) : capture.beginDispatch(tx, token)),
    { code: "stale_admission" });
    assert.equal(locks, 1);
    assert.deepEqual((await pool.query("SELECT core_dispatched, core_failure_code FROM capture_events")).rows,
      [{ core_dispatched: false, core_failure_code: null }]);
    const retry = await uow.run(owner, write, (tx) => capture.claim(tx, event, messages, options));
    assert.equal(retry.status, "claimed");
    assert.notEqual(retry.token, token);
  });
}
