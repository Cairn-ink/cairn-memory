import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities, factBody, factIncarnationBody, hostedV1Digest } from "../../core/src/index.mjs";
import {
  createPostgresCapturePorts, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresUnitOfWork, factSlot,
} from "../src/index.mjs";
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
    [/^SELECT kind, body, action_id FROM core_suppression_facts/u],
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

async function fixture(t, { omittedArchiveIds = [], contextRead = false,
  monotonicMs = undefined, allowNonNullNamespace = false, rawFingerprintKeys } = {}) {
  const { pool, source } = await migrationDatabase(t);
  const uow = createPostgresUnitOfWork(source);
  /** @type {Partial<{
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
    const readOptions = { hashSessionKey };
    const rawOptions = { ...readOptions, lineageSecret: randomUUID() };
    const ports = createPostgresRawPorts({ ...rawOptions, fingerprintKeys: rawFingerprintKeys });
    const capture = createPostgresCapturePorts({ ...rawOptions, nearDuplicate: false });
    const suppressions = createPostgresSuppressionStore({ ...readOptions, sessionRefs: "plain", vectorSuppression: true });
    const candidates = createPostgresMemoryCandidates({ ...readOptions, allowNonNullNamespace });
    const reads = createPostgresMemoryReads({ ...rawOptions, allowNonNullNamespace: allowNonNullNamespace || undefined });
    const memories = createPostgresMemoryStore({ ...readOptions, nearDuplicate: false });
    Object.assign(fixturePorts, { raw: ports.raw, suppressions });
    return {
      dimensions: 1536,
      storage: {
        name: "postgres",
        capabilities: capabilities({
          embeddingRequiredOnInsert: true, nearDuplicate: false, vectorSuppression: true, semanticRetrieval: true,
          rawArchive: true, rawWindowHide: true, rawSpans: true, contextRead,
        }),
        uow,
        suppressions,
        keys: { userKey: async () => null },
        ...candidates,
        ...reads,
        ...(contextRead && { contextRead: contextReadStore({ owner, namespace: null }, memories, candidates.lexical, reads.hydrate) }),
        capture,
        memories,
        pause: createPostgresPauseStore(),
        raw: { ...ports.raw, ...createPostgresRawReads(rawOptions) },
      },
    };
  }, t, { omittedArchiveIds, monotonicMs });
  /** @returns {Promise<{core_namespace: string | null, created_at: string, client: string, session_id: string, message_id: string}[]>} */
  const denials = async () => (await pool.query(`SELECT core_namespace, created_at::text, client, session_id, message_id
    FROM public.core_forgotten_sources WHERE user_id = $1 ORDER BY client, session_id, message_id`, [f.scope.owner])).rows;
  return { ...f, ...fixturePorts, pool, uow, denials };
}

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
  return { ...f, session, target, controlTurn, storedIds };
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
