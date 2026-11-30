import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import {
  capabilities, coreDigest, coreFingerprintLabels, factBody, factIncarnationBody, hostedV1Digest, legacyExactMac,
  userFingerprintKey,
} from "../../core/src/index.mjs";
import {
  createPostgresCapturePorts, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresTopicStore, createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS,
  factSlot, reconcilePostgresForgottenSources,
} from "../src/index.mjs";
import { memoryReceiptSourcesSql, readReceipts } from "../src/memory-rows.mjs";
import { copyWithheldPositions } from "../src/raw-import.mjs";
import { CHECK_LINEAGE, LEGACY_EVENTS } from "../src/raw-lineage-query.mjs";
import { LOCAL_LOCK_TIMEOUT, LOCAL_STATEMENT_TIMEOUT } from "../src/statement-batches.mjs";
import { forgottenSourceFixture } from "./forgotten-source-cases.mjs";
import { contextReadStore } from "./memory-context-read-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const sentence = "The archive documents are kept in a wooden cabinet.";

test("Raw import copies withheld and forgotten positions into separate sets", () => {
  const options = { withheld: [0, 2], forgotten: [2] };
  const withheld = copyWithheldPositions(options, 3);
  options.withheld.push(1);
  options.forgotten.push(0);
  assert.deepEqual(withheld, new Set([0, 2]));
  assert.deepEqual(withheld.forgotten, new Set([2]));
  for (const empty of [undefined, {}]) {
    const positions = copyWithheldPositions(empty, 0);
    assert.equal(positions.size, 0);
    assert.equal(positions.forgotten.size, 0);
  }
});

test("Raw import denies an unarchived caller-forgotten address even when a fence refused the batch", async () => {
  const scope = { owner: "owner", namespace: null };
  const session = { client: "import", sessionId: "session" };
  const messages = ["target", "already-archived", "withheld-only"].map(id =>
    ({ id, role: "user", content: "An ordinary turn.", occurredAtMs: 10 }));
  const expected = [
    ["BEGIN"],
    [LOCAL_LOCK_TIMEOUT],
    [LOCAL_STATEMENT_TIMEOUT],
    [/^SELECT pg_advisory_xact_lock\(hashtextextended\(/u],
    [/^SELECT pg_advisory_xact_lock\(hashtext\(/u],
    [/FROM pg_catalog\.pg_locks/u, [{ held: true }]],
    [/^WITH owner_state AS/u],
    [/^SELECT kind, body, action_id, false AS stored_fence/u],
    [LEGACY_EVENTS],
    [CHECK_LINEAGE, [{ fenced: true }]],
    [/^WITH owner_state AS/u],
    [/^SELECT r\.content,[\s\S]*FROM raw_messages r/u,
      [{ messageId: "already-archived", content: "A stored turn.", occurredAtMs: 10 }],
      [scope.owner, session.client, session.sessionId, ["target", "already-archived"]]],
    [/^INSERT INTO public\.core_forgotten_sources/u, [{ "?column?": 1 }],
      [scope.owner, JSON.stringify([{ ...session, messageId: "target" }]), null]],
    [/^INSERT INTO core_owner_state \(user_id, index_revision\)/u, [{ index_revision: "1" }]],
    ["COMMIT"],
    ["DISCARD ALL"],
  ];
  const connection = {
    async query(sql, params) {
      const [statement, rows = [], values] = expected.shift() ?? [];
      if (typeof statement === "string" ? sql !== statement : !statement?.test(sql)) {
        throw new Error(`Unexpected SQL: ${sql}`);
      }
      if (values) assert.deepEqual(params, values);
      return { rows, command: sql };
    },
    async release(discard) {
      assert.equal(discard, undefined);
    },
  };
  const uow = createPostgresUnitOfWork({ connect: async () => connection });
  const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
  const counts = await uow.run(scope.owner, { pauseLock: true }, tx =>
    raw.importArchive(tx, scope, session, messages, { withheld: [0, 1, 2], forgotten: [0, 1] }));
  assert.deepEqual(counts, { archived: 0, existing: 0, withheld: 3 });
  assert.equal(expected.length, 0);
});

async function fixture(t, { sessionLineage = false, omittedArchiveIds = [], keyed = false, contextRead = false,
  monotonicMs = undefined, allowNonNullNamespace = false, rawFingerprintKeys } = {}) {
  const { pool, source } = await migrationDatabase(t);
  const uow = createPostgresUnitOfWork(source);
  const actions = [];
  let fingerprintKey = null;
  /** @type {Partial<{
   * capture: ReturnType<typeof createPostgresCapturePorts>,
   * raw: ReturnType<typeof createPostgresRawPorts>["raw"],
   * suppressions: ReturnType<typeof createPostgresSuppressionStore>,
   * }>} */
  const fixturePorts = {};
  const f = await forgottenSourceFixture(async (_t, owner) => {
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
      VALUES ($1, true, true)`, [owner]);
    const secret = randomBytes(32);
    const hashSessionKey = (client, sessionId) => createHmac("sha256", secret)
      .update(JSON.stringify([client, sessionId])).digest("hex");
    const key = keyed ? await userFingerprintKey(randomUUID(), owner, HOSTED_FINGERPRINT_LABELS) : null;
    fingerprintKey = key;
    const readOptions = { hashSessionKey, fingerprintKeys: async () => key ? [key] : [] };
    const rawOptions = { ...readOptions, lineageSecret: randomUUID() };
    const ports = createPostgresRawPorts({ ...rawOptions, fingerprintKeys: rawFingerprintKeys ?? (async owner =>
      (await rawOptions.fingerprintKeys(owner)).map(key => ({ key, pipeline: "core" }))) });
    const capture = createPostgresCapturePorts({ ...rawOptions, nearDuplicate: false });
    const suppressions = createPostgresSuppressionStore({ ...readOptions, sessionRefs: "plain", vectorSuppression: true });
    const candidates = createPostgresMemoryCandidates({ ...readOptions, allowNonNullNamespace });
    const reads = createPostgresMemoryReads({ ...rawOptions, allowNonNullNamespace: allowNonNullNamespace || undefined });
    const memories = createPostgresMemoryStore({ ...readOptions, nearDuplicate: false });
    Object.assign(fixturePorts, { capture, raw: ports.raw, suppressions });
    return {
      dimensions: 1536,
      storage: {
        name: "postgres",
        capabilities: capabilities({
          embeddingRequiredOnInsert: true, nearDuplicate: false, vectorSuppression: true, semanticRetrieval: true,
          rawArchive: true, rawWindowHide: true, rawSpans: true, sessionLineage, fingerprintKey: keyed, contextRead,
        }),
        uow,
        suppressions,
        keys: { userKey: async () => key },
        ...candidates,
        ...reads,
        ...(contextRead && { contextRead: contextReadStore({ owner, namespace: null }, memories, candidates.lexical, reads.hydrate) }),
        capture,
        memories,
        pause: createPostgresPauseStore(),
        sessionLineage: ports.sessionLineage,
        raw: {
          ...ports.raw, ...createPostgresRawReads(rawOptions),
          purgeWithheld(...args) {
            actions.push("purge");
            return ports.raw.purgeWithheld(...args);
          },
          eraseSessions(...args) {
            actions.push("erase");
            return ports.raw.eraseSessions(...args);
          },
        },
      },
    };
  }, t, { verbatim: sessionLineage, omittedArchiveIds, monotonicMs });
  /** @returns {Promise<{core_namespace: string | null, created_at: string, client: string, session_id: string, message_id: string}[]>} */
  const denials = async () => (await pool.query(`SELECT core_namespace, created_at::text, client, session_id, message_id
    FROM public.core_forgotten_sources WHERE user_id = $1 ORDER BY client, session_id, message_id`, [f.scope.owner])).rows;
  return { ...f, ...fixturePorts, pool, source, uow, denials, actions, fingerprintKey };
}

for (const archived of [true, false]) {
  test(`legacy exact HMAC forget purges ${archived ? "archived Raw" : "outbox-only Raw"} and hides citing memories`, migrationDbTest, async t => {
    const f = await fixture(t, { keyed: true, omittedArchiveIds: archived ? [] : ["target"] });
    const { fingerprintKey: key, raw } = f;
    assert.ok(key && raw);
    const rows = await f.rawRows();
    const control = rows.find(row => row.messageId === "control");
    const ledger = async () => (await f.pool.query("SELECT raw_request FROM capture_events WHERE user_id = $1",
      [f.scope.owner])).rows;
    async function purge(origin, content) {
      const fact = { ...f.scope, actionId: "fixture-forget", kind: "text", origin, mode: "exact", text: { digests: [{
        alg: "hmac", pipeline: "core", redactionVersion: 1, keyId: key.id,
        value: await legacyExactMac(content, key, coreFingerprintLabels),
      }] } };
      // Writing this fact would label its v1 digest. Current v3 memory digests
      // are then incomparable and direct memory text suppression fails closed.
      // Exercise the purge port in isolation so only source denials affect visibility.
      return f.uow.run(f.scope.owner, { pauseLock: true }, tx => raw.purgeWithheld(tx, f.scope, [{ fact }]));
    }

    assert.deepEqual(await purge("edit", control.content), { rawDeleted: 1, ledgerBlanked: 1 });
    assert.deepEqual(await f.denials(), []);
    await f.visibility(f.ids);

    const content = `${sentence}\nInventory includes spare workshop supplies`;
    assert.deepEqual(await f.denials(), []);
    assert.deepEqual(await f.rawIds(), archived ? ["target"] : []);
    assert.ok(JSON.stringify(await ledger()).includes(sentence));
    assert.deepEqual(await purge("forget", content), { rawDeleted: Number(archived), ledgerBlanked: 1 });
    assert.deepEqual(await f.rawIds(), []);
    assert.deepEqual((await f.denials()).map(({ message_id }) => message_id), ["target"]);
    assert.ok(!JSON.stringify(await ledger()).includes(sentence));
    await f.visibility(f.control);
  });
}

for (const related of [true, false]) {
  test(`a 2,001-sentence archived turn with ${related ? "a related" : "an unrelated"} HMAC-only forget hides its citing memories`, migrationDbTest, async t => {
    const f = await fixture(t, { keyed: true });
    const key = f.fingerprintKey;
    assert.ok(key);
    const content = `${"Go. ".repeat(1999)}${sentence} Go.`;
    await f.pool.query("UPDATE raw_messages SET content = $2 WHERE user_id = $1 AND message_id = 'target'",
      [f.scope.owner, content]);
    await f.record({ kind: "text", origin: "forget", mode: "exact",
      text: { digests: [await coreDigest(related ? sentence : "An unrelated turn.", key)] } });
    assert.deepEqual(await f.rawIds(), ["control"]);
    assert.deepEqual((await f.denials()).map(({ message_id }) => message_id), ["target"]);
    const { rows } = await f.pool.query("SELECT content FROM raw_messages WHERE user_id = $1 AND message_id = 'target'", [f.scope.owner]);
    assert.deepEqual(rows, [{ content }]);
    await f.visibility(f.control);
  });
}

test("a real receipt upsert leaves the denial set and the citing memories hidden", migrationDbTest, async t => {
  const f = await fixture(t);
  const { owner } = f.scope;
  await f.recordText(sentence, "forget");
  const before = await f.denials();
  assert.equal(before.length, 1);
  const [{ core_namespace, created_at, client, session_id, message_id }] = before;
  assert.equal(core_namespace, null);
  assert.ok(created_at);
  assert.equal(message_id, "target");

  const upsert = await f.pool.query(`INSERT INTO core_memory_receipts
    (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, $2, $3, $4, $5, 'user', NULL)
    ON CONFLICT (user_id, memory_id, client, session_id, message_id)
    DO UPDATE SET forgotten_at = EXCLUDED.forgotten_at RETURNING forgotten_at`,
  [owner, f.ids[0], client, session_id, message_id]);
  assert.deepEqual(upsert.rows, [{ forgotten_at: null }]);
  assert.deepEqual(await f.denials(), before);
  await f.visibility(f.control);
});

test("a source denial stays out of receipt and source delivery", migrationDbTest, async t => {
  const f = await fixture(t);
  const { owner } = f.scope;
  const query = f.pool.query.bind(f.pool);
  const storedReceipts = async () => (await query(`SELECT * FROM core_memory_receipts
    WHERE user_id = $1 ORDER BY memory_id, client, session_id, message_id`, [owner])).rows;
  const before = await storedReceipts();
  await f.recordText(sentence, "forget");
  assert.equal((await f.denials()).length, 1);
  assert.deepEqual(await storedReceipts(), before);
  // Removing the fact lets the reader deliver the Raw while the denial still hides the citing memories.
  await query("DELETE FROM core_suppression_facts WHERE user_id = $1", [owner]);
  const receipts = await readReceipts(query, owner, f.ids, undefined, true);
  assert.equal(receipts.size, f.ids.length);
  for (const [index, id] of f.ids.entries()) {
    assert.deepEqual(receipts.get(id).map(({ messageId }) => messageId), [index === 2 ? "control" : "target"]);
  }
  const { rows } = await query(memoryReceiptSourcesSql("$2::text[]"), [owner, f.ids]);
  assert.deepEqual(rows.map(({ memory_id }) => memory_id).sort(), [...f.ids].sort());
  assert.deepEqual((await f.rawIds()).sort(), ["control", "target"]);
  const control = await f.service.read(f.scope, { type: "memory", id: f.control[0] });
  assert.deepEqual(control.receipts.map(({ messageId }) => messageId), ["control"]);
  await f.visibility(f.control);
});

test("a standalone fact denies the source even when only the outbox still has the text", migrationDbTest, async t => {
  const f = await fixture(t, { omittedArchiveIds: ["target"] });
  assert.deepEqual(await f.rawIds(), ["control"]);
  const outbox = async () => (await f.pool.query("SELECT raw_request FROM capture_events WHERE user_id = $1", [f.scope.owner])).rows;
  const before = await outbox();
  assert.ok(JSON.stringify(before).includes(sentence));
  await f.recordText(sentence, "forget");
  assert.deepEqual(await outbox(), before);
  assert.deepEqual((await f.denials()).map(({ message_id }) => message_id), ["target"]);
  await f.visibility(f.control);
});

test("forget scans the quoted turn before proven-session erasure", migrationDbTest, async t => {
  const f = await fixture(t, { sessionLineage: true });
  await f.forget(f.ids[0]);
  assert.deepEqual(f.actions, ["purge", "erase"]);
  assert.deepEqual(await f.rawIds(), []);
  assert.deepEqual((await f.denials()).map(({ message_id }) => message_id), ["target"]);
  await f.visibility(f.control);
});

test("placement.pending omits memories with a denied source", migrationDbTest, async t => {
  const f = await fixture(t);
  const placement = createPostgresTopicStore();
  const pending = () => f.uow.run(f.scope.owner, { readOnly: true }, tx => placement.pending(tx, f.scope, { limit: 5 }));
  assert.deepEqual((await pending()).map(({ memoryId }) => memoryId).sort(), [...f.ids].sort());
  await f.recordText(sentence, "forget");
  assert.deepEqual(await pending(), [{ memoryId: f.control[0], revision: 1 }]);
});

test("denials distinguish namespaces, deduplicate personal addresses and cascade on account deletion", migrationDbTest, async t => {
  const f = await fixture(t);
  const { owner } = f.scope;
  const insert = namespace => f.pool.query(`INSERT INTO public.core_forgotten_sources
    (user_id, core_namespace, client, session_id, message_id)
    SELECT user_id, $3, client, session_id, message_id FROM core_memory_receipts
    WHERE user_id = $1 AND memory_id = $2 ON CONFLICT DO NOTHING`, [owner, f.ids[0], namespace]);
  assert.equal((await insert(JSON.stringify("work"))).rowCount, 1);
  await f.visibility(f.ids);
  assert.equal((await insert(null)).rowCount, 1);
  assert.equal((await insert(null)).rowCount, 0);
  await f.visibility(f.control);
  await f.pool.query("DELETE FROM users WHERE id = $1", [owner]);
  assert.deepEqual(await f.denials(), []);
});

test("a keyed memory forget leaves an unrelated visible turn eligible", migrationDbTest, async t => {
  const f = await fixture(t, { keyed: true });
  const saved = await f.service.save(f.scope, "A violet scarf hangs beside the service entrance.",
    { kind: "mcp", client: null, sessionId: null }, "fact");
  assert.equal(saved.status, "saved");
  // Save embeds normalized text, which misses the shared fixture's mixed-case check.
  // Give this unrelated memory an embedding orthogonal to the capture memories.
  const vector = Array(1536).fill(0);
  vector[1] = 1;
  const updated = await f.pool.query("UPDATE memories SET embedding = $3::vector WHERE user_id = $1 AND id = $2",
    [f.scope.owner, saved.item.id, JSON.stringify(vector)]);
  assert.equal(updated.rowCount, 1);
  await f.forget(saved.item.id);
  const { rows: [fact] } = await f.pool.query(`SELECT mode, key_id FROM core_suppression_facts
    WHERE user_id = $1 AND kind = 'text' AND origin = 'forget'`, [f.scope.owner]);
  assert.equal(fact.mode, "full");
  assert.ok(fact.key_id);
  assert.deepEqual((await f.rawIds()).sort(), ["control", "target"]);
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);
});

test("capture finish denies a newly archived turn containing an already forgotten sentence", migrationDbTest, async t => {
  const f = await fixture(t);
  const hash = text => createHash("sha256").update(text).digest("hex");
  const forgotten = "The spare key lies under the blue flowerpot.";
  await f.recordText(forgotten, "forget");
  assert.deepEqual(await f.denials(), []);
  const client = "capture", sessionId = "later", eventId = "later-event";
  const key = { scope: f.scope, client, sessionId, eventId, payloadDigest: hash(eventId) };
  /** @type {import("../../core/src/ports/capture.d.ts").CaptureMessage} */
  const message = { id: "later-turn", role: "user", content: `The shed is locked. ${forgotten}`, occurredAtMs: 10 };
  const oversized = { ...message, id: "oversized-turn", content: "A note. ".repeat(3000) };
  const messages = [message, oversized];
  const text = "The shed has a lock.";
  const vector = new Float32Array(1536);
  vector[0] = 1;
  /** @type {import("../../core/src/ports/capture.d.ts").FinishItem} */
  const item = { kind: "fact", content: text, confidence: 0.8, textHash: "sha256:" + hash(text),
    embedding: { model: "fixture", vector }, receipts: [
      { client, sessionId, messageId: message.id, role: message.role, occurredAtMs: message.occurredAtMs },
    ] };
  const write = fn => f.uow.run(f.scope.owner, { pauseLock: true }, fn);
  const token = await write(async tx => {
    assert.equal((await f.capture.admit(tx, key, messages)).status, "admitted");
    const claim = await f.capture.claim(tx, key, messages, { leaseMs: 60_000 });
    assert.equal(claim.status, "claimed");
    return claim.token;
  });
  const id = await write(async tx => {
    await f.capture.assertEligible(tx, key, [0]);
    const result = await f.capture.finish(tx, token, [item]);
    assert.equal(result.memories.length, 1);
    assert.deepEqual(await f.raw.archive(tx, key, messages), { archived: 2 });
    return result.memories[0].id;
  });
  assert.deepEqual((await f.denials()).map(row => row.message_id), [message.id, oversized.id]);
  assert.equal((await f.service.read(f.scope, { type: "memory", id })).status, "not_found");
  assert.deepEqual((await f.rawIds()).sort(), ["control", "target"]);
  assert.equal((await f.pool.query("SELECT 1 FROM raw_messages WHERE user_id = $1 AND session_id = $2",
    [f.scope.owner, sessionId])).rowCount, 2);
});

const importSentence = "Keep the door shut!";

/** @param {import("node:test").TestContext} t */
async function importFixture(t) {
  const f = await fixture(t);
  const { raw } = f;
  assert.ok(raw);
  const session = { client: "import", sessionId: "import-session" };
  const params = [f.scope.owner, session.client, session.sessionId];
  const updated = await f.pool.query("UPDATE core_memory_receipts SET client = $2, session_id = $3 WHERE user_id = $1", params);
  assert.equal(updated.rowCount, f.ids.length);
  /** @returns {Promise<{message_id: string, content: string}[]>} */
  const storedTurns = async () => (await f.pool.query(`SELECT message_id, content FROM raw_messages
    WHERE user_id = $1 AND client = $2 AND session_id = $3 ORDER BY message_id`, params)).rows;
  const storedIds = async () => (await storedTurns()).map(row => row.message_id);
  assert.deepEqual(await storedIds(), []);
  const role = /** @type {const} */ ("user");
  const target = { id: "target", role, content: importSentence, occurredAtMs: Date.UTC(2025, 0, 1, 0, 10) };
  const controlTurn = { id: "control", role, content: "The hinges were replaced.", occurredAtMs: Date.UTC(2025, 0, 1, 0, 40) };
  /** @param {import("../../core/src/ports/capture.d.ts").CaptureMessage[]} messages */
  const importMessages = messages => f.uow.run(f.scope.owner, { pauseLock: true },
    tx => raw.importArchive(tx, f.scope, session, messages));
  const tombstoneTarget = () => f.pool.query(`INSERT INTO core_memory_receipts
    (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())`,
  [f.scope.owner, randomUUID(), session.client, session.sessionId, target.id, target.role]);
  return { ...f, session, target, controlTurn, storedTurns, storedIds, importMessages, tombstoneTarget };
}

async function seedImportWindows(f, count) {
  const hash = text => createHash("sha256").update(text).digest("hex");
  const windows = Array.from({ length: count }, (_, index) => {
    const fact = { ...f.scope, actionId: "fixture-window", kind: "window", origin: "forget", client: f.session.client,
      window: { startMs: index, endMs: index + 1 } };
    const slot = factSlot(fact);
    return { fact_id: `fixture-window-${index}`, slot, slot_hash: hash(slot),
      incarnation: hash(factIncarnationBody(fact)), body: JSON.parse(factBody(fact)), ordinal: index + 1 };
  });
  await f.pool.query(`WITH seeded AS (
    INSERT INTO core_suppression_facts (user_id, fact_id, slot, slot_hash, incarnation, action_id, epoch, origin, kind, body)
    SELECT $1, p.fact_id, p.slot, p.slot_hash, p.incarnation, 'fixture-window',
      s.fact_epoch + p.ordinal, 'forget', 'window', p.body
    FROM core_owner_state s CROSS JOIN jsonb_to_recordset($2::jsonb)
      AS p(fact_id text, slot text, slot_hash text, incarnation text, body jsonb, ordinal integer)
    WHERE s.user_id = $1 RETURNING epoch
  ) UPDATE core_owner_state SET fact_epoch = (SELECT max(epoch) FROM seeded) WHERE user_id = $1`,
  [f.scope.owner, JSON.stringify(windows)]);
}

async function retainedImportState(f) {
  const { rows: [state] } = await f.pool.query(`SELECT index_revision::text AS revision, to_jsonb(s) - 'index_revision' AS owner_state,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM raw_messages r WHERE r.user_id = $1) AS raw,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.client, e.event_id) FROM capture_events e WHERE e.user_id = $1) AS outbox,
    (SELECT jsonb_agg(to_jsonb(l) ORDER BY to_jsonb(l)) FROM capture_raw_lineage l WHERE l.user_id = $1) AS lineage,
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY to_jsonb(b)) FROM capture_raw_fences b WHERE b.user_id = $1) AS fences,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM memories m WHERE m.user_id = $1) AS memories,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM core_memory_receipts r WHERE r.user_id = $1) AS receipts,
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.epoch) FROM core_suppression_facts v WHERE v.user_id = $1) AS facts,
    (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM suppressions l WHERE l.user_id = $1) AS legacy_facts
    FROM core_owner_state s WHERE s.user_id = $1`, [f.scope.owner]);
  return state;
}

async function seedImportTextFacts(f, editDigest, legacy, count = 4097) {
  const hash = text => createHash("sha256").update(text).digest("hex");
  if (legacy) {
    await f.pool.query("UPDATE core_owner_state SET legacy_writes_reconciled = false WHERE user_id = $1", [f.scope.owner]);
    const embedding = JSON.stringify(Array(1536).fill(0));
    await f.pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, redaction_version)
      SELECT 'fixture-text-' || n, $1, 'text', 'edit',
        CASE WHEN n = 1 THEN $2 ELSE lpad(to_hex(n), 64, '0') END, $3::vector, $4
      FROM generate_series(1, $5::integer) AS seed(n)`,
    [f.scope.owner, editDigest.value, embedding, editDigest.redactionVersion, count]);
    return;
  }
  const facts = Array.from({ length: count }, (_, index) => {
    const value = index === 0 ? editDigest.value : hash(`Unrelated text ${index}`);
    const fact = { ...f.scope, actionId: "fixture-text", kind: "text", origin: "edit", mode: "exact",
      text: { digests: [{ ...editDigest, value }] } };
    const slot = factSlot(fact);
    return { fact_id: `fixture-text-${index}`, slot, slot_hash: hash(slot),
      incarnation: hash(factIncarnationBody(fact)), body: JSON.parse(factBody(fact)), ordinal: index + 1 };
  });
  await f.pool.query(`WITH seeded AS (
    INSERT INTO core_suppression_facts (user_id, fact_id, slot, slot_hash, incarnation, action_id, epoch, origin, kind, mode, body)
    SELECT $1, p.fact_id, p.slot, p.slot_hash, p.incarnation, 'fixture-text',
      s.fact_epoch + p.ordinal, 'edit', 'text', 'exact', p.body
    FROM core_owner_state s CROSS JOIN jsonb_to_recordset($2::jsonb)
      AS p(fact_id text, slot text, slot_hash text, incarnation text, body jsonb, ordinal integer)
    WHERE s.user_id = $1 RETURNING epoch
  ) UPDATE core_owner_state SET fact_epoch = (SELECT max(epoch) FROM seeded) WHERE user_id = $1`,
  [f.scope.owner, JSON.stringify(facts)]);
}

const importRefusal = { name: "CoreError", code: "ineligible", message: "ineligible" };

for (const [legacy, oversized, fullwidth] of [[false, false, false], [true, false, false], [false, true, false], [false, false, true]]) {
  const title = fullwidth ? "refused public import matches the original fullwidth sentence boundary at the Postgres text fact cap" :
    oversized ? "refused over-cap import hides citing memories for an unrelated 2,001-sentence copy without purging" :
    `refused public import hides citing memories after both snapshots exceed the Postgres ${legacy ? "legacy" : "core"} text fact cap`;
  // Seeding thousands of facts takes about 15 s on a quiet local database, close to the default 20 s.
  test(title,
    { ...migrationDbTest, timeout: 120_000 }, async t => {
      // Thousands of facts make Context Read's wall-clock deadline machine-dependent.
      const f = await fixture(t, { omittedArchiveIds: ["target"], contextRead: true, monotonicMs: () => 0 });
      const cited = await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
      const [{ client, sessionId, messageId, role, occurredAtMs }] = cited.receipts;
      const session = { client, sessionId };
      const editText = "The hinges were replaced.";
      await seedImportTextFacts(f, await hostedV1Digest(editText), legacy, fullwidth ? 4096 : 4097);
      await f.record({ kind: "text", origin: "forget", mode: "full",
        text: { digests: [await hostedV1Digest(importSentence)] } });
      await f.uow.run(f.scope.owner, { pauseLock: true }, async tx => {
        await assert.rejects(f.suppressions.snapshot(tx, f.scope, { ...session, occurredAtMs: [occurredAtMs, occurredAtMs] }), importRefusal);
        await assert.rejects(f.suppressions.snapshot(tx, f.scope, {}), importRefusal);
      });
      const before = await retainedImportState(f);
      assert.deepEqual(before.raw.map(row => row.message_id), ["control"]);
      assert.ok(JSON.stringify(before.outbox).includes(sentence));
      assert.equal(before.memories.length, f.ids.length);
      assert.equal(before.receipts.length, f.ids.length);
      assert.deepEqual(await f.denials(), []);
      await f.visibility(f.ids);

      const content = oversized ? "Go. ".repeat(2001).trimEnd() :
        fullwidth ? `Before．${importSentence} After.` : `Before. ${importSentence} After.`;
      const messages = [
        { id: messageId, role, occurredAtMs, content },
        { id: randomUUID(), role, occurredAtMs, content: editText },
      ];
      const logs = [];
      if (fullwidth) {
        for (const method of ["log", "info", "debug", "warn", "error"]) {
          t.mock.method(console, method, (...args) => logs.push(args));
        }
      }
      await assert.rejects(f.service.importRawMessages(f.scope, [{ ...session, messages }]), importRefusal);
      const denials = await f.denials();
      assert.deepEqual(denials.map(({ core_namespace, client, session_id, message_id }) =>
        [core_namespace, client, session_id, message_id]), [[f.scope.namespace, client, sessionId, messageId]]);
      await f.visibility(f.control);
      const after = await retainedImportState(f);
      assert.deepEqual(after, { ...before, revision: String(BigInt(before.revision) + 1n) });
      if (fullwidth) assert.ok(!JSON.stringify([after, denials, logs]).includes(content));
    });
}

for (const keyFailure of [false, true]) {
  test(`refused public import ignores the NUL-padded original with ${keyFailure ? "a failing key provider" : "no keys"}`,
    { ...migrationDbTest, timeout: 120_000 }, async t => {
      let keyLookups = 0;
      const f = await fixture(t, { omittedArchiveIds: ["target"], rawFingerprintKeys: async () => {
        keyLookups++;
        if (keyFailure) throw new Error("Fingerprint provider unavailable");
        return [];
      } });
      const { receipts: [{ client, sessionId, messageId, role, occurredAtMs }] } =
        await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
      await seedImportTextFacts(f, await hostedV1Digest("The hinges were replaced."), false, 4096);
      await f.record({ kind: "text", origin: "forget", mode: "full",
        text: { digests: [await hostedV1Digest(importSentence)] } });
      await f.uow.run(f.scope.owner, { pauseLock: true }, async tx => {
        await assert.rejects(f.suppressions.snapshot(tx, f.scope, { client, sessionId, occurredAtMs: [occurredAtMs] }), importRefusal);
        await assert.rejects(f.suppressions.snapshot(tx, f.scope, {}), importRefusal);
      });
      const before = await retainedImportState(f);
      assert.deepEqual(before.raw.map(row => row.message_id), ["control"]);
      assert.deepEqual(await f.denials(), []);
      const beforeLookups = keyLookups;
      const messages = [{ id: messageId, role, occurredAtMs, content: "\0".repeat(20_001) + "An ordinary turn." }];
      await assert.rejects(f.service.importRawMessages(f.scope, [{ client, sessionId, messages }]), importRefusal);
      assert.deepEqual(await f.denials(), []);
      assert.equal(keyLookups, beforeLookups + 1);
      await f.visibility(f.ids);
      assert.deepEqual(await retainedImportState(f), before);
    });
}

test("personal-only Postgres snapshots prevent a project import denial and permit the personal control", migrationDbTest, async t => {
  const f = await fixture(t, { omittedArchiveIds: ["target"], allowNonNullNamespace: true });
  const cited = await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
  const [{ client, sessionId, messageId, role, occurredAtMs }] = cited.receipts;
  const project = { ...f.scope, namespace: "fixture-project" };
  const session = { client, sessionId };
  const move = namespace => f.pool.query("UPDATE memories SET core_namespace = $2 WHERE user_id = $1",
    [f.scope.owner, namespace === null ? null : JSON.stringify(namespace)]);
  const visible = async scope => (await f.service.exportMemories(scope, { cursor: null, limit: 20 })).items.map(({ id }) => id).sort();
  const text = { kind: "text", origin: "forget", mode: "full", text: { digests: [await hostedV1Digest(importSentence)] } };
  const messages = [{ id: messageId, role, occurredAtMs, content: importSentence }];

  await move(project.namespace);
  await f.record({ ...text, namespace: project.namespace });
  await f.uow.run(f.scope.owner, { pauseLock: true }, async tx => {
    await assert.rejects(f.suppressions.snapshot(tx, project, { ...session, occurredAtMs: [occurredAtMs] }), importRefusal);
    await assert.rejects(f.suppressions.snapshot(tx, project, {}), importRefusal);
  });
  assert.deepEqual(await visible(project), [...f.ids].sort());
  assert.deepEqual(await f.denials(), []);
  const before = await retainedImportState(f);
  await assert.rejects(f.service.importRawMessages(project, [{ ...session, messages }]), importRefusal);
  assert.deepEqual(await f.denials(), []);
  assert.deepEqual(await visible(project), [...f.ids].sort());
  assert.deepEqual(await retainedImportState(f), before);

  await move(null);
  const personal = { client, sessionId: "s".repeat(513) };
  await f.pool.query("UPDATE core_memory_receipts SET session_id = $2 WHERE user_id = $1", [f.scope.owner, personal.sessionId]);
  await f.record(text);
  assert.deepEqual(await visible(f.scope), [...f.ids].sort());
  await assert.rejects(f.service.importRawMessages(f.scope, [{ ...personal, messages }]), importRefusal);
  assert.deepEqual((await f.denials()).map(row => [row.core_namespace, row.message_id]), [[null, messageId]]);
  assert.deepEqual(await visible(f.scope), f.control);
});

test("Postgres rolls back a refused import denial when advancing the index fails", migrationDbTest, async t => {
  const f = await importFixture(t);
  const session = { ...f.session, sessionId: "s".repeat(513) };
  await f.pool.query("UPDATE core_memory_receipts SET session_id = $2 WHERE user_id = $1", [f.scope.owner, session.sessionId]);
  await f.record({ kind: "text", origin: "forget", mode: "full", text: { digests: [await hostedV1Digest(importSentence)] } });
  assert.deepEqual(await f.denials(), []);
  await f.pool.query(`CREATE FUNCTION fixture_fail_denial_index() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.core_forgotten_sources WHERE user_id = NEW.user_id) THEN
        RAISE EXCEPTION 'fixture index failure' USING ERRCODE = '08000';
      END IF;
      RETURN NEW;
    END; $$`);
  await f.pool.query(`CREATE TRIGGER fixture_fail_denial_index BEFORE UPDATE OF index_revision ON core_owner_state
    FOR EACH ROW EXECUTE FUNCTION fixture_fail_denial_index()`);
  const before = await retainedImportState(f);
  const batch = [{ ...session, messages: [f.target] }];
  await assert.rejects(f.service.importRawMessages(f.scope, batch), importRefusal);
  assert.deepEqual(await f.denials(), []);
  assert.deepEqual(await retainedImportState(f), before);
  await f.visibility(f.ids);

  await f.pool.query("DROP TRIGGER fixture_fail_denial_index ON core_owner_state");
  await assert.rejects(f.service.importRawMessages(f.scope, batch), importRefusal);
  assert.deepEqual((await f.denials()).map(row => row.message_id), [f.target.id]);
  await f.visibility(f.control);
});

for (const [reason, windows, count, legacy] of [
  ["comparison limit", 525, 500],
  ["fact count limit", 4097, 1],
  ["legacy fact count limit", 4097, 1, true],
  ["session identifier limit", 0, 1],
]) {
  test(`refused service import commits only forget denials at the Postgres ${reason}`, migrationDbTest, async t => {
    const f = await importFixture(t);
    const session = windows ? f.session : { ...f.session, sessionId: "s".repeat(513) };
    if (legacy) {
      await f.pool.query("UPDATE core_owner_state SET legacy_writes_reconciled = false WHERE user_id = $1", [f.scope.owner]);
      await f.pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, client, window_start, window_end)
        SELECT 'fixture-window-' || n, $1, 'window', 'forget', $2,
          to_timestamp(n), to_timestamp(n + 1)
        FROM generate_series(1, $3::integer) AS seed(n)`, [f.scope.owner, session.client, windows]);
    } else if (windows) await seedImportWindows(f, windows);
    else await f.pool.query("UPDATE core_memory_receipts SET session_id = $2 WHERE user_id = $1", [f.scope.owner, session.sessionId]);
    await f.record({ kind: "text", origin: "forget", mode: "full",
      text: { digests: [await hostedV1Digest(importSentence)] } });
    await f.visibility(f.ids);
    assert.deepEqual(await f.denials(), []);
    const before = await retainedImportState(f);
    const batch = Array.from({ length: count }, (_, i) => ({
      ...f.target, id: i === 0 ? f.target.id : `ordinary-${i}`, content: "The hinges were replaced.",
    }));
    const refused = () => assert.rejects(f.service.importRawMessages(f.scope, [{ ...session, messages: batch }]),
      { name: "CoreError", code: "ineligible", message: "ineligible" });

    await refused();
    assert.deepEqual(await f.denials(), []);
    assert.deepEqual(await retainedImportState(f), before);
    await f.visibility(f.ids);

    batch[0].content = `Before. ${importSentence} After.`;
    await refused();
    assert.deepEqual((await f.denials()).map(({ client, session_id, message_id }) => [client, session_id, message_id]),
      [[session.client, session.sessionId, f.target.id]]);
    assert.deepEqual(await retainedImportState(f), { ...before, revision: String(BigInt(before.revision) + 1n) });
    await f.visibility(f.control);
  });
}

test("Raw import denies a newly archived turn containing a forgotten sentence", migrationDbTest, async t => {
  const f = await importFixture(t);
  await f.recordText(importSentence, "forget");
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);
  const wrapped = { ...f.target, content: `Before. ${importSentence} After.` };
  assert.deepEqual(await f.importMessages([wrapped, f.controlTurn]), { archived: 2, existing: 0, withheld: 0 });
  assert.deepEqual(await f.storedIds(), [f.controlTurn.id, f.target.id]);
  assert.deepEqual((await f.denials()).map(row => row.message_id), [f.target.id]);
  await f.visibility(f.control);
});

test("Raw import denies a turn withheld by a forget-origin text fact", migrationDbTest, async t => {
  const f = await importFixture(t);
  await f.recordText(importSentence, "forget");
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);
  assert.deepEqual(await f.importMessages([f.target]), { archived: 0, existing: 0, withheld: 1 });
  assert.deepEqual(await f.storedIds(), []);
  const denials = await f.denials();
  assert.deepEqual(denials.map(row => row.message_id), [f.target.id]);
  await f.visibility(f.control);

  const unrelated = { ...f.target, content: f.controlTurn.content };
  assert.deepEqual(await f.importMessages([unrelated]), { archived: 1, existing: 0, withheld: 0 });
  assert.deepEqual(await f.storedTurns(), [{ message_id: unrelated.id, content: unrelated.content }]);
  assert.deepEqual(await f.denials(), denials);
  await f.visibility(f.control);
});

for (const forgottenFirst of [true, false]) {
  test(`Raw import keeps the citing memory visible when the ${forgottenFirst ? "first" : "second"} same-ID copy is forgotten`, migrationDbTest, async t => {
    const f = await importFixture(t);
    await f.recordText(importSentence, "forget");
    const unrelated = { ...f.target, content: f.controlTurn.content };
    const copies = forgottenFirst ? [f.target, unrelated] : [unrelated, f.target];
    assert.deepEqual(await f.importMessages(copies), { archived: 1, existing: 0, withheld: 1 });
    assert.deepEqual(await f.storedTurns(), [{ message_id: unrelated.id, content: unrelated.content }]);
    assert.deepEqual(await f.denials(), []);
    await f.visibility(f.ids);
  });
}

test("Raw import lets an existing visible turn decide when its replay is forgotten", migrationDbTest, async t => {
  const f = await importFixture(t);
  const unrelated = { ...f.target, content: f.controlTurn.content };
  assert.deepEqual(await f.importMessages([unrelated]), { archived: 1, existing: 0, withheld: 0 });
  await f.recordText(importSentence, "forget");
  assert.deepEqual(await f.importMessages([f.target]), { archived: 0, existing: 0, withheld: 1 });
  assert.deepEqual(await f.storedTurns(), [{ message_id: unrelated.id, content: unrelated.content }]);
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);
});

test("Raw import through the public service denies a caller-withheld forgotten passage", migrationDbTest, async t => {
  const f = await importFixture(t);
  const { suppressions } = f;
  assert.ok(suppressions);
  // The hosted passage digest makes the service withhold a sentence inside a longer turn.
  /** @type {import("../../core/src/suppression-fact.mjs").TextFact} */
  const fact = {
    ...f.scope, actionId: randomUUID(), kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest(importSentence)], keyId: null, shingles: null },
  };
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  await f.uow.run(f.scope.owner, { pauseLock: true }, tx => suppressions.writeFact(tx, fact, incarnation));
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);

  const wrapped = { ...f.target, content: `Before. ${importSentence} After.` };
  const result = await f.service.importRawMessages(f.scope, [{ ...f.session, messages: [wrapped, f.controlTurn] }]);
  assert.deepEqual(result, { imported: 1, duplicate: 0, suppressed: 1, invalid: 0 });
  assert.deepEqual(await f.storedIds(), [f.controlTurn.id]);
  assert.deepEqual((await f.denials()).map(({ client, session_id, message_id }) => [client, session_id, message_id]),
    [[f.session.client, f.session.sessionId, f.target.id]]);
  await f.visibility(f.control);
});

test("service Raw import denies an edit-withheld over-limit turn when an unrelated forget fact exists", migrationDbTest, async t => {
  const f = await fixture(t, { omittedArchiveIds: ["target"], contextRead: true });
  const cited = await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
  const [{ client, sessionId, messageId, role, occurredAtMs }] = cited.receipts;
  const target = { id: messageId, role, occurredAtMs, content: "Go. ".repeat(2001).trimEnd() };
  const importTarget = () => f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [target] }]);
  const withheld = { imported: 0, duplicate: 0, suppressed: 1, invalid: 0 };
  const retained = async () => (await f.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM raw_messages r WHERE r.user_id = $1) AS raw,
    (SELECT jsonb_agg(e.raw_request ORDER BY e.client, e.event_id) FROM capture_events e WHERE e.user_id = $1) AS outbox,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM memories m WHERE m.user_id = $1) AS memories,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.memory_id, r.client, r.session_id, r.message_id)
      FROM core_memory_receipts r WHERE r.user_id = $1) AS receipts`, [f.scope.owner])).rows[0];
  const before = await retained();
  assert.deepEqual(before.raw.map(row => row.message_id), ["control"]);
  assert.ok(JSON.stringify(before.outbox).includes(sentence));
  assert.equal(before.memories.length, f.ids.length);
  assert.equal(before.receipts.length, f.ids.length);

  await f.recordText(target.content, "edit");
  assert.deepEqual(await importTarget(), withheld);
  assert.deepEqual(await f.denials(), []);
  assert.deepEqual(await retained(), before);
  await f.visibility(f.ids);

  await f.recordText(importSentence, "forget");
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);

  assert.deepEqual(await importTarget(), withheld);
  assert.deepEqual((await f.denials()).map(({ core_namespace, client, session_id, message_id }) =>
    [core_namespace, client, session_id, message_id]), [[f.scope.namespace, client, sessionId, messageId]]);
  assert.deepEqual(await retained(), before);
  await f.visibility(f.control);
});

test("Raw import withholds an edit-blocked turn without a source denial", migrationDbTest, async t => {
  const f = await importFixture(t);
  await f.recordText(importSentence, "edit");
  assert.deepEqual(await f.importMessages([f.target]), { archived: 0, existing: 0, withheld: 1 });
  assert.deepEqual(await f.storedIds(), []);
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);
});

test("Raw import denies a tombstoned turn whose text is forgotten", migrationDbTest, async t => {
  const f = await importFixture(t);
  await f.tombstoneTarget();
  await f.recordText(importSentence, "forget");
  assert.deepEqual(await f.denials(), []);
  assert.deepEqual(await f.importMessages([f.target]), { archived: 0, existing: 0, withheld: 1 });
  assert.deepEqual(await f.storedIds(), []);
  assert.deepEqual((await f.denials()).map(row => row.message_id), [f.target.id]);
  await f.visibility(f.control);
});

test("Raw import skips a tombstoned turn without a source denial when its text is unrelated", migrationDbTest, async t => {
  const f = await importFixture(t);
  await f.tombstoneTarget();
  await f.recordText(importSentence, "forget");
  const unrelated = { ...f.target, content: f.controlTurn.content };
  assert.deepEqual(await f.importMessages([unrelated]), { archived: 0, existing: 0, withheld: 1 });
  assert.deepEqual(await f.storedIds(), []);
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);
});

test("reconciliation previews and then hides preexisting facts across Raw and outbox", migrationDbTest, async t => {
  const f = await fixture(t);
  const params = [f.scope.owner];
  await f.recordText(sentence, "forget");
  await f.recordText("A red lantern hangs above the cellar stairs.", "forget");
  await f.pool.query("DELETE FROM raw_messages WHERE user_id = $1 AND message_id = 'control'", params);
  await f.pool.query("DELETE FROM core_forgotten_sources WHERE user_id = $1", params);
  await f.pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT user_id, client, session_id, 'retained-copy', received_at, raw_request
    FROM capture_events WHERE user_id = $1`, params);
  const payloads = async () => (await f.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM raw_messages r WHERE r.user_id = $1) AS raw,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.client, e.event_id) FROM capture_events e WHERE e.user_id = $1) AS outbox,
    (SELECT index_revision::text FROM core_owner_state WHERE user_id = $1) AS revision`, params)).rows[0];
  const before = await payloads();
  const added = { owners: 1, factsScanned: 2, denialsAdded: 2 };
  assert.deepEqual(await reconcilePostgresForgottenSources(f.source, { dryRun: true }), added);
  assert.deepEqual(await f.denials(), []);
  assert.deepEqual(await payloads(), before);
  await f.visibility(f.ids);
  assert.deepEqual(await reconcilePostgresForgottenSources(f.source), added);
  assert.deepEqual((await f.denials()).map(row => row.message_id), ["control", "target"]);
  await f.visibility([]);
  const after = await payloads();
  assert.deepEqual(after, { ...before, revision: String(BigInt(before.revision) + 1n) });
  assert.deepEqual(await reconcilePostgresForgottenSources(f.source), { ...added, denialsAdded: 0 });
  assert.deepEqual(await payloads(), after);
});

test("an archived turn decides even when the outbox copy has a different verdict", migrationDbTest, async t => {
  const f = await fixture(t);
  const { owner } = f.scope;
  await f.pool.query(`UPDATE raw_messages SET content = CASE message_id
    WHEN 'target' THEN 'Only ordinary maintenance was requested.'
    WHEN 'control' THEN $2::text END WHERE user_id = $1`, [owner, `Earlier notes. ${sentence}`]);
  await f.recordText(sentence, "forget", true);
  assert.deepEqual(await f.rawIds(), ["target"]);
  assert.deepEqual((await f.denials()).map(row => row.message_id), ["control"]);
  await f.visibility(f.ids.slice(0, 2));
  await f.pool.query("DELETE FROM core_forgotten_sources WHERE user_id = $1", [owner]);
  assert.deepEqual(await reconcilePostgresForgottenSources(f.source), { owners: 1, factsScanned: 1, denialsAdded: 1 });
  assert.deepEqual((await f.denials()).map(row => row.message_id), ["control"]);
});

for (const matches of [true, false]) {
  test(`refused public Postgres import with a missing shingle key and ${matches ? "an original SHA match" : "no definite match"}`,
    { ...migrationDbTest, timeout: 120_000 }, async t => {
      let adapterKeys = 0;
      const f = await fixture(t, { omittedArchiveIds: ["target"],
        rawFingerprintKeys() { adapterKeys++; return []; } });
      const { receipts: [{ client, sessionId, messageId, role, occurredAtMs }] } =
        await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
      await f.record({ kind: "text", origin: "forget", mode: "full",
        text: { digests: [await hostedV1Digest("An unrelated sentence.")], keyId: "retired", shingles: ["0".repeat(64)] } });
      await f.record({ kind: "text", origin: "forget", mode: "full",
        text: { digests: [await hostedV1Digest(importSentence)] } });
      await seedImportTextFacts(f, await hostedV1Digest("The hinges were replaced."), false, 4095);
      await f.uow.run(f.scope.owner, { pauseLock: true }, async tx => {
        await assert.rejects(f.suppressions.snapshot(tx, f.scope, { client, sessionId, occurredAtMs: [occurredAtMs] }), importRefusal);
        await assert.rejects(f.suppressions.snapshot(tx, f.scope, {}), importRefusal);
      });
      // Writing the keyed fact without its key hides the stored copies on the ordinary fail-closed path.
      // Clear those denials so only the refused import's own deny-only write is observed.
      assert.deepEqual((await f.denials()).map(row => row.message_id), ["control", "target"]);
      await f.pool.query("DELETE FROM core_forgotten_sources WHERE user_id = $1", [f.scope.owner]);
      const before = await retainedImportState(f);
      assert.deepEqual(before.raw.map(row => row.message_id), ["control"]);
      assert.deepEqual(await f.denials(), []);
      const content = matches ? `Before．${importSentence} After.` : "An ordinary turn.";
      const messages = [{ id: messageId, role, occurredAtMs, content }];
      adapterKeys = 0;
      await assert.rejects(f.service.importRawMessages(f.scope, [{ client, sessionId, messages }]), importRefusal);
      assert.equal(adapterKeys, 1);
      assert.deepEqual((await f.denials()).map(row => row.message_id), matches ? [messageId] : []);
      assert.deepEqual(await retainedImportState(f), { ...before, revision: String(BigInt(before.revision) + BigInt(matches)) });
    });
}

for (const scenario of ["legacy Core exact HMAC", "prepared cap with an original-only shingle signing failure"]) {
  test(`refused public Postgres import denies the ${scenario}`, migrationDbTest, async t => {
    const { CoreError } = await import("../../core/src/index.mjs");
    const { importRawMethod } = await import("../../core/src/service/import.mjs");
    const f = await fixture(t, { omittedArchiveIds: ["target"], keyed: true });
    const { receipts: [{ client, sessionId, messageId, role, occurredAtMs }] } =
      await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
    const key = f.fingerprintKey;
    const exact = scenario === "legacy Core exact HMAC";
    const text = exact ? { digests: [{ alg: "hmac", keyId: key.id, pipeline: "core", redactionVersion: 1,
      value: await legacyExactMac(importSentence, key, coreFingerprintLabels) }] } :
      { digests: [await hostedV1Digest("An unrelated sentence.")], keyId: key.id, shingles: ["0".repeat(64)] };
    await f.record({ kind: "text", origin: "forget", mode: exact ? "exact" : "full", text });
    await f.pool.query("DELETE FROM core_forgotten_sources WHERE user_id = $1", [f.scope.owner]);
    assert.deepEqual(await f.denials(), []);
    const before = await retainedImportState(f);
    assert.deepEqual(before.raw.map(row => row.message_id), ["control"]);
    let retried = false;
    const importRaw = importRawMethod({ storage: {
      raw: f.raw, uow: f.uow, capabilities: { rawArchive: true, fingerprintKey: true },
      pause: createPostgresPauseStore(), keys: { userKey: async () => key },
      suppressions: { async snapshot(tx, scope, candidates) {
        if (candidates.occurredAtMs !== undefined) throw new CoreError("ineligible");
        const result = await f.suppressions.snapshot(tx, scope, candidates);
        retried = true;
        return result;
      } },
    } });
    if (!exact) {
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      t.mock.method(crypto.subtle, "sign", (algorithm, signingKey, bytes) => {
        const text = new TextDecoder().decode(bytes);
        if (text.length === 4 && text.includes("\0")) return Promise.reject(new CoreError("fingerprint_unavailable"));
        return sign(algorithm, signingKey, bytes);
      });
    }
    const content = exact ? importSentence : "\0" + "Go. ".repeat(2001).trimEnd();
    await assert.rejects(importRaw(f.scope, [{ client, sessionId, messages: [{ id: messageId, role, occurredAtMs, content }] }]),
      importRefusal);
    assert.equal(retried, true);
    assert.deepEqual((await f.denials()).map(row => row.message_id), [messageId]);
    assert.deepEqual(await retainedImportState(f), { ...before, revision: String(BigInt(before.revision) + 1n) });
  });
}
