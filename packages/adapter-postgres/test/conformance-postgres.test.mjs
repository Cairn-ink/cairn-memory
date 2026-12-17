import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Socket } from "node:net";
import test from "node:test";
import { Pool } from "pg";
import * as kit from "@cairn-ink/conformance";
import { HOSTED_TOPIC_CASES } from "@cairn-ink/conformance/topics-hosted";
import { capabilities, coreDigest, factIncarnationBody, userFingerprintKey } from "@cairn-ink/core";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import { placePendingBatch, placePendingCardsBatch } from "../../core/src/index.mjs";
import { publishFingerprintKey, readFingerprintKeyId } from "../src/digest-gate.mjs";
import { toPostgresError } from "../src/errors.mjs";
import {
  applyMigrations, createPostgresCapturePorts, createPostgresConflictEdgeStore, createPostgresDigestGate, createPostgresDocumentCardStore,
  createPostgresFingerprintKeyProvider, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSupersessionStore, createPostgresSuppressionStore,
  createPostgresQuantityLedgerStore, createPostgresTopicStore, createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS, query,
} from "../src/index.mjs";
import { advanceIndex, timestampUs } from "../src/memory-rows.mjs";
import { requireLiveRun } from "../src/uow.mjs";
import { withDistinctNamespaceText, withRelationCaptureFinish } from "./relation-fixtures.mjs";
import { withHostedTopicIds } from "../../conformance/test/hosted-topic-fixture.mjs";

/** @import { AdapterFactory, ConformanceCase, TestHarness } from "@cairn-ink/conformance" */
/** @import { RetainedDigestFixture } from "@cairn-ink/conformance/factory" */

const databaseUrl = process.env.CORE_PG_TEST_URL;
const options = { timeout: 120_000, skip: databaseUrl ? false : "CORE_PG_TEST_URL is not set" };
const busyNativeCodes = ["55P03", "40001", "40P01"];
const nativeCodes = [...busyNativeCodes, "57014", "08000", "57P01", "57P02", "57P03"];
const nativeErrorMap = Object.fromEntries(nativeCodes.map((code) => [code, toPostgresError({ code }).code]));

// Cast bigint counters and the vector projection to text before JSON decoding.
// One statement reads the tables from the same committed snapshot.
const dumpSql = `SELECT jsonb_build_object(
  'facts', ARRAY(
    SELECT to_jsonb(f) || jsonb_build_object('epoch', f.epoch::text, 'embedding', f.embedding::text)
    FROM core_suppression_facts f ORDER BY f.user_id, f.epoch
  ),
  'factDigests', ARRAY(
    SELECT to_jsonb(d) FROM core_fact_digests d ORDER BY d.user_id, d.fact_id, d.alg, d.value
  ),
  'memories', ARRAY(
    SELECT to_jsonb(m) || jsonb_build_object('embedding', m.embedding::text) FROM memories m ORDER BY m.user_id, m.id
  ),
  'memoryPlacements', ARRAY(SELECT to_jsonb(p) FROM memory_placements p ORDER BY p.user_id, p.memory_id),
  'cardPlacements', ARRAY(SELECT to_jsonb(p) FROM card_placements p ORDER BY p.user_id, p.card_id),
  'cardTopics', ARRAY(SELECT to_jsonb(t) FROM card_topics t ORDER BY t.user_id, t.card_id, t.topic_id),
  'receipts', ARRAY(
    SELECT to_jsonb(r) FROM core_memory_receipts r ORDER BY r.user_id, r.memory_id, r.client, r.session_id, r.message_id
  ),
  'pause', ARRAY(SELECT to_jsonb(p) FROM memory_pause p ORDER BY p.user_id),
  'supersessions', ARRAY(SELECT to_jsonb(s) FROM memory_supersessions s ORDER BY s.user_id, s.previous_memory_id),
  'ownerState', ARRAY(
    SELECT to_jsonb(s) || jsonb_build_object('fact_epoch', s.fact_epoch::text, 'index_revision', s.index_revision::text)
    FROM core_owner_state s ORDER BY s.user_id
  ),
  'rawLineage', ARRAY(SELECT to_jsonb(l) FROM capture_raw_lineage l
    ORDER BY l.user_id, l.client, l.session_id, l.message_mac, l.content_mac),
  'rawFences', ARRAY(SELECT to_jsonb(f) FROM capture_raw_fences f ORDER BY f.user_id, f.client, f.session_id),
  'rawMessages', ARRAY(SELECT to_jsonb(r) FROM raw_messages r ORDER BY r.user_id, r.id),
  'captureEvents', ARRAY(
    SELECT to_jsonb(e) FROM capture_events e ORDER BY e.user_id, e.client, e.event_id
  )
) AS snapshot`;

async function beforeDeadline(label, ms, work) {
  let timer;
  try {
    return await Promise.race([work(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function trackedPool(connectionString, timeouts) {
  const sockets = new Map();
  let closing = false;
  let connectionError;
  const recordError = (error) => {
    if (!closing) connectionError ??= error;
  };
  const pool = new Pool({
    connectionString,
    ...timeouts,
    stream() {
      const socket = new Socket();
      sockets.set(socket, new Promise((resolve) => {
        socket.once("close", () => {
          sockets.delete(socket);
          resolve();
        });
      }));
      return socket;
    },
  });
  pool.on("error", recordError);
  pool.on("connect", (client) => client.on("error", recordError));

  return {
    pool,
    async close(label) {
      closing = true;
      try {
        await beforeDeadline(label, 750, async () => {
          await pool.end();
          await Promise.all(sockets.values());
        });
      } finally {
        // A checked-out client can keep pool.end() pending even after its socket is destroyed.
        // Closing the socket itself prevents a stalled client from keeping the process alive.
        for (const socket of sockets.keys()) socket.destroy();
      }
      if (connectionError) throw connectionError;
    },
  };
}

const concurrentIndexes = {
  "0022_core_raw_purge_idx.concurrent.sql": {
    name: "raw_messages_core_purge_idx",
    table: "raw_messages",
    definition: "CREATE INDEX raw_messages_core_purge_idx ON public.raw_messages USING btree (user_id, id)",
  },
  "0023_core_raw_ledger_idx.concurrent.sql": {
    name: "capture_events_core_raw_ledger_idx",
    table: "capture_events",
    definition: "CREATE INDEX capture_events_core_raw_ledger_idx ON public.capture_events USING btree (user_id, client, event_id) WHERE (core_namespace IS NULL)",
  },
  "0004_core_recent_index.concurrent.sql": {
    name: "memories_user_recent_c",
    table: "memories",
    definition: 'CREATE INDEX memories_user_recent_c ON public.memories USING btree (user_id, updated_at DESC, id COLLATE "C" DESC)',
  },
  "0008_core_memories_oldest_idx.concurrent.sql": {
    name: "memories_user_oldest_idx",
    table: "memories",
    definition: "CREATE INDEX memories_user_oldest_idx ON public.memories USING btree (user_id, created_at, id)",
  },
  "0018_core_capture_lease_idx.concurrent.sql": {
    name: "capture_events_core_lease_idx",
    table: "capture_events",
    definition: "CREATE UNIQUE INDEX capture_events_core_lease_idx ON public.capture_events USING btree (user_id, core_lease_token) WHERE (core_lease_token IS NOT NULL)",
  },
  "0019_core_capture_status_idx.concurrent.sql": {
    name: "capture_events_core_status_idx",
    table: "capture_events",
    definition: "CREATE INDEX capture_events_core_status_idx ON public.capture_events USING btree (user_id, event_id, core_namespace, client) WHERE (core_admitted OR (core_payload_digest IS NULL))",
  },
  "0020_core_capture_abandoned_idx.concurrent.sql": {
    name: "capture_events_core_abandoned_idx",
    table: "capture_events",
    definition: "CREATE INDEX capture_events_core_abandoned_idx ON public.capture_events USING gin (core_abandoned_tokens) WHERE (core_abandoned_tokens IS NOT NULL)",
  },
  "0021_core_raw_owner_time_idx.concurrent.sql": {
    name: "raw_messages_user_time_id_idx",
    table: "raw_messages",
    definition: 'CREATE INDEX raw_messages_user_time_id_idx ON public.raw_messages USING btree (user_id, occurred_at, id COLLATE "C")',
  },
  "0036_core_text_marks_pending_idx.concurrent.sql": {
    name: "memories_core_text_marks_pending_idx",
    table: "memories",
    definition: "CREATE INDEX memories_core_text_marks_pending_idx ON public.memories USING btree (user_id, id) WHERE ((core_text_marks IS NULL) OR (jsonb_typeof((core_text_marks -> 'revision'::text)) IS DISTINCT FROM 'number'::text) OR ((core_text_marks ->> 'revision'::text) IS DISTINCT FROM (revision)::text))",
  },
};

async function readMigrations() {
  const directory = new URL("../migrations/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async (id) => {
    const sql = await readFile(new URL(id, directory), "utf8");
    if (!id.endsWith(".concurrent.sql")) return { id, sql, concurrent: false };
    const index = concurrentIndexes[id];
    assert.ok(index, `Missing index definition for ${id}`);
    return { id, sql, concurrent: true, index };
  }));
}

function adminQuery(admin, label, sql, params) {
  return beforeDeadline(label, 18_000, () => admin.pool.query(sql, params));
}

async function closeDatabase(database, admin, name) {
  const cleanupSteps = [
    () => database.close("Case pool close"),
    () => adminQuery(admin, "Terminate case backends",
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [name]),
    () => adminQuery(admin, "Drop case database", `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
    () => admin.close("Admin pool close"),
  ];
  const errors = [];
  for (const step of cleanupSteps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Database teardown failed");
}

async function openDatabase() {
  const name = `core_conformance_test_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const admin = trackedPool(databaseUrl, {
    connectionTimeoutMillis: 1_000,
    // DROP DATABASE can wait for a checkpoint after marking the database invalid.
    statement_timeout: 15_000,
    query_timeout: 16_000,
  });
  const database = trackedPool(url.href, {
    connectionTimeoutMillis: 3_000,
    statement_timeout: 35_000,
    idle_in_transaction_session_timeout: 15_000,
    query_timeout: 38_000,
  });
  const { pool } = database;
  const source = {
    async connect() {
      const client = await pool.connect();
      return {
        query: (sql, values) => client.query(sql, values),
        release: (destroy) => client.release(destroy),
      };
    },
  };
  const close = () => closeDatabase(database, admin, name);

  try {
    await beforeDeadline("Database setup", 45_000, async () => {
      const [baseline, migrations] = await Promise.all([
        readFile(new URL("../schema/baseline.sql", import.meta.url), "utf8"),
        readMigrations(),
      ]);
      await adminQuery(admin, "Create case database", `CREATE DATABASE ${name} TEMPLATE template0`);
      await pool.query(baseline);
      await applyMigrations(source, migrations);
    });
    return { pool, source, close };
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Database setup and teardown both failed");
    }
    throw error;
  }
}

function postgresFactory(wrapSuppressions = (store) => store, {
  seedRetainedState = false, enableCardPlacement = false, hostedTopicFixtures = false,
} = {}) {
  return {
    name: "Postgres",
    async open({ capabilities: requested }) {
      const sessionKey = randomBytes(32);
      const hashSessionKey = (client, sessionId) =>
        createHmac("sha256", sessionKey).update(JSON.stringify([client, sessionId])).digest("hex");
      const { pool, source, close } = await openDatabase();
      const uow = createPostgresUnitOfWork(source);
      const lineageSecret = randomUUID();
      const nearDuplicate = requested.nearDuplicate !== false;
      let elapsed = 0;
      const now = () => (hostedTopicFixtures ? 1 : Date.now()) + elapsed;
      const semanticRetrieval = requested.semanticRetrieval !== false;
      const rawArchive = requested.rawArchive === true;
      const fingerprintKey = requested.fingerprintKey === true;
      const quantityLedger = requested.quantityLedger === true
        ? createPostgresQuantityLedgerStore({ allowNonNullNamespace: true }) : undefined;
      const flags = capabilities({
        embeddingRequiredOnInsert: true, nearDuplicate, vectorSuppression: true, supersession: true,
        conflictEdges: true, semanticRetrieval, rawArchive, rawWindowHide: rawArchive || requested.rawWindowHide === true,
        sessionLineage: rawArchive, rawSpans: true, fingerprintKey, shingleSuppression: rawArchive && fingerprintKey,
        placement: true, quantityLedger: quantityLedger !== undefined, documentCards: enableCardPlacement,
      });
      const fixtureSecrets = new Map(["test-secret-a", "test-secret-rotation", "test-secret-later"]
        .map(secret => [secret, randomUUID()]));
      const stagedSecrets = fingerprintKey ? [...fixtureSecrets.values()] : [];
      const provider = createPostgresFingerprintKeyProvider(null, { uow, stagedSecrets });
      /** @type {Map<string, RetainedDigestFixture>} */
      const retainedFixtures = new Map();
      const keys = {
        ...provider,
        async retainedDigesters(owner) {
          const fixture = retainedFixtures.get(owner);
          if (!fixture) return [];
          const scope = { owner, namespace: null };
          const { passages } = await uow.run(owner, { readOnly: true }, tx => suppressions.snapshot(tx, scope, {}));
          const live = passages.some(({ fact }) => fact.text.digests.every(({ alg }) => alg === "hmac") &&
            fact.text.digests.some(({ keyId, label, pipeline }) => keyId === fixture.keyId && (label ?? pipeline) === fixture.label));
          if (!live) return [];
          return [{ alg: "hmac", keyId: fixture.keyId, label: fixture.label,
            mac: (text) => createHmac("sha256", fixture.secret).update(text).digest("hex") }];
        },
      };
      const rawOptions = {
        lineageSecret, hashSessionKey,
        fingerprintKeys: async (owner) => {
          const key = await keys.userKey(owner);
          return key ? [key] : [];
        },
      };
      const capture = createPostgresCapturePorts({ ...rawOptions, nearDuplicate, allowNonNullNamespace: true, now,
        fingerprintKeys: async owner => Promise.all(stagedSecrets.map(secret =>
          userFingerprintKey(secret, owner, HOSTED_FINGERPRINT_LABELS))),
      });
      const suppressions = wrapSuppressions(createPostgresSuppressionStore({
        ...rawOptions, sessionRefs: "hashed", vectorSuppression: true, allowNonNullNamespace: true,
      }));
      const documentCards = enableCardPlacement ? createPostgresDocumentCardStore({
        ...(rawArchive ? rawOptions : { hashSessionKey }), sessionKey: hashSessionKey, fingerprintKey: keys.userKey,
      }) : undefined;
      const rawPorts = rawArchive ? createPostgresRawPorts({ ...rawOptions, purgeCards: documentCards?.purgeCards,
        fingerprintKeys: async (owner) => (await rawOptions.fingerprintKeys(owner)).map((key) => ({ key, pipeline: "core" })),
      }) : null;
      const readOptions = { hashSessionKey, allowNonNullNamespace: true };
      const memoryReads = createPostgresMemoryReads(rawArchive ? { ...readOptions, ...rawOptions } : readOptions);
      /** @type {typeof memoryReads.fence} */
      const fence = {
        async assertVisible(tx, selection, refs, intent) {
          if (!documentCards) return memoryReads.fence.assertVisible(tx, selection, refs, intent);
          const visible = await memoryReads.fence.assertVisible(tx, selection, refs.filter(ref => ref.type !== "card"), intent);
          if (!selection.namespaces.includes(null)) return visible;
          const cards = refs.filter(ref => ref.type === "card" && ref.namespace === null);
          const inputs = await documentCards.visibilityInputs(tx, { owner: selection.owner, namespace: null }, cards,
            { requireRaw: rawArchive });
          for (const [i, input] of inputs.entries()) {
            if (input && (await documentCardVisible(input)).visible) visible.push(cards[i]);
          }
          return visible;
        },
      };
      const { lexical, vector } = createPostgresMemoryCandidates(readOptions);
      const memories = createPostgresMemoryStore({ ...readOptions, nearDuplicate, purgeCards: documentCards?.purgeCards });
      /** @type {string[]} */
      const harnessOwners = [];
      /** @type {Omit<TestHarness, "counters"> & {seedOwners(owner: string, otherOwner: string): Promise<void>}} */
      const harness = {
        personalTopicsOnly: true,
        personalDocumentCardsOnly: true,
        placePendingCardsBatch,
        placePendingBatch,
        hashSessionKey,
        async advanceClock(ms) { elapsed += ms; },
        withHostedTopicIds,
        async rowsMissingKeyedDigest(owner) {
          return (await digestCoverage(owner)).missingPairs;
        },
        async setRetainedDigestFixture(owner, fixture) {
          if (fixture === null) retainedFixtures.delete(owner);
          else retainedFixtures.set(owner, fixture);
        },
        async setFingerprintSecret(secret) {
          const fixtureSecret = fixtureSecrets.get(secret);
          assert.ok(fingerprintKey && fixtureSecret);
          for (const owner of harnessOwners) {
            const key = await userFingerprintKey(fixtureSecret, owner, HOSTED_FINGERPRINT_LABELS);
            assert.ok(key);
            if (seedRetainedState && secret === "test-secret-rotation") {
              // This case starts from a retained fact and a newer active key.
              await uow.run(owner, {}, (tx) => query(tx,
                "UPDATE core_owner_state SET fingerprint_key_id = $2 WHERE user_id = $1", [owner, key.id]));
              continue;
            }
            // The host stages the new MACs before publication. Keep test staging and
            // publication atomic so a refused rotation leaves the fixture untouched.
            await uow.run(owner, {}, async (tx) => {
              const runQuery = (sql, values) => query(tx, sql, values);
              if (await readFingerprintKeyId(runQuery, owner) === key.id) return;
              const { rows } = await runQuery("SELECT id, text FROM memories WHERE user_id = $1", [owner]);
              for (const { id, text } of rows) {
                const digest = await coreDigest(text, key);
                await runQuery(`UPDATE memories SET core_digests = COALESCE(core_digests, '[]'::jsonb) || $3::jsonb
                    WHERE user_id = $1 AND id = $2`, [owner, id, JSON.stringify([digest])]);
              }
              if (rows.length) await advanceIndex(runQuery, owner, requireLiveRun(tx, true));
              await publishFingerprintKey(tx, key.id);
            });
          }
        },
        async seedClientlessRaw(scope, sessionId, { id, occurredAtMs, role, content }) {
          assert.equal(scope.namespace, null);
          await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
            VALUES ($1, $2, '', $3, $4, $5, $6, ${timestampUs("$7")})`,
          [randomUUID(), scope.owner, sessionId, id, role, content,
            occurredAtMs === null ? null : (BigInt(occurredAtMs) * 1000n).toString()]);
        },
        async seedOwners(owner, otherOwner) {
          await beforeDeadline("Owner fixture setup", 4_000,
            () => pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [owner, otherOwner]));
          harnessOwners.push(owner, otherOwner);
          if (fingerprintKey) await harness.setFingerprintSecret("test-secret-a");
        },
        async dump() {
          const { rows } = await pool.query(dumpSql);
          return rows[0].snapshot;
        },
        async setWriteTime({ owner, namespace }, id, updatedAtUs) {
          await uow.run(owner, {}, async (tx) => {
            const result = await query(tx, `UPDATE memories SET updated_at = ${timestampUs("$4")}
              WHERE user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2 AND id = $3`,
            [owner, namespace === null ? null : JSON.stringify(namespace), id, updatedAtUs.toString()]);
            assert.equal(result.rowCount, 1);
            await advanceIndex((sql, values) => query(tx, sql, values), owner, requireLiveRun(tx, true));
          });
        },
        async seedFact(owner, fact) {
          const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
          await uow.run(owner, {}, (tx) => suppressions.writeFact(tx, fact, incarnation));
        },
      };
      const digestCoverage = createPostgresDigestGate(uow, async (owner) => {
        const key = await keys.userKey(owner);
        return key ? [key.id] : [];
      });
      return {
        adapter: {
          capabilities: flags, uow, suppressions, keys, lexical, ...memoryReads,
          placement: createPostgresTopicStore({ hashSessionKey, now, documentCards }),
          ...(documentCards && { documentCards, fence }),
          ...(semanticRetrieval && { vector }),
          ...(rawPorts && { raw: { ...rawPorts.raw, ...createPostgresRawReads(rawOptions) }, sessionLineage: rawPorts.sessionLineage }),
          capture: requested.supersession ? withRelationCaptureFinish(capture, memories) : capture,
          memories: requested.supersession && requested.conflictEdges ? withDistinctNamespaceText(memories) : memories,
          pause: createPostgresPauseStore(),
          supersession: createPostgresSupersessionStore(readOptions),
          conflicts: createPostgresConflictEdgeStore(readOptions),
          ...(quantityLedger && { quantityLedger }),
        },
        sessionRefs: /** @type {const} */ ("hashed"),
        harness,
        nativeErrorMap,
        busyNativeCodes,
        embeddingDimensions: 1536,
        timeoutMs: 22_000,
        settleMs: 100,
        close,
      };
    },
  };
}

// Read each case body, its helpers and any follow-up against the implemented
// ports, hooks and profile. Check needs and needsOff as requirements and
// requests as preferences. K-CAP-2 exercises the semantic-retrieval-off profile.
const selected = new Set([
  "K-UOW-3", "K-UOW-3r", "K-ERR-1", "K-CAP-0", "K-CAP-2",
  "K-FACT-1", "K-FACT-2", "K-UOW-8a", "K-FACT-3",
  "K-FACT-5", "K-FACT-6", "K-FACT-7", "K-SESS-1",
  "K-ADM-1", "K-ADM-3", "K-ADM-4", "K-ADM-5", "K-ADM-9", "K-ADM-12", "K-ADM-13",
  "K-SRC-1", "K-SRC-2", "K-SRC-3", "K-SRC-4", "K-SRC-5",
  "K-RAW-LATE-1", "K-RAW-LATE-2",
  "K-UOW-1", "K-UOW-2", "K-UOW-4", "K-UOW-7", "K-UOW-8b",
  "K-MEM-1", "K-MEM-3", "K-CAP-1", "K-MEM-4", "K-MEM-4r", "K-MEM-5",
  "K-MEM-11", "K-MEM-12", "K-MEM-13",
  "K-HIDE-1", "K-HIDE-2", "K-HIDE-3", "K-HIDE-4", "K-WRITE-1", "K-WRITE-2",
  "K-FORK-1", "K-FORK-2", "K-FORK-3", "K-FORK-4", "K-FORK-5",
  "K-FORK-6", "K-FORK-7", "K-FORK-10",
  "K-RET-1", "K-RET-2", "K-RET-3", "K-FEN-1", "K-FEN-I1", "K-FEN-I2", "K-FEN-I3",
  "K-RET-W1", "K-RET-W2", "K-SNAP-W1", "K-RAW-W1", "K-RAW-3", "K-RAW-3w", "K-RAW-3c", "K-RAW-3s",
  "K-RAW-LEDGER-1", "K-RAW-LEDGER-2", "K-RAW-DEL-1", "K-RCPT-W1",
  "K-RET-9", "K-SNAP-1", "K-HYD-1", "K-HYD-2", "K-PAUSE-1", "K-IMP-T1", "K-IMP-T2", "K-IMP-T3",
  "K-SNAP-F1", "K-SNAP-F3", "K-SNAP-F4", "K-SNAP-F5", "K-SNAP-F5u", "K-SNAP-F6", "K-SNAP-F7",
  "K-SNAP-C1", "K-SNAP-C3", "K-SNAP-C4",
  "K-FACTSFOR-1", "K-KEY-1", "K-FACT-3r",
  "K-KD-1", "K-KD-2", "K-KD-3", "K-KD-4", "K-KD-5", "K-KD-6",
  "K-KD-7", "K-KD-7v", "K-KD-8", "K-HASH-1",
  "K-CLM-1", "K-CLM-2", "K-CLM-3", "K-CLM-4", "K-CLM-5", "K-CLM-6",
  "K-ADM-2", "K-ADM-6", "K-ADM-7", "K-ADM-8", "K-ADM-10", "K-ADM-11", "K-ADM-14",
  "K-IMP-RAW-1", "K-IMP-RAW-2", "K-IMP-RAW-3", "K-IMP-RAW-3s", "K-IMP-RAW-4k", "K-IMP-RAW-5",
  "K-IMP-RAW-6", "K-IMP-RAW-7", "K-IMP-RAW-8", "K-IMP-RAW-9", "K-IMP-RAW-10",
  "K-RAW-1", "K-RAW-2", "K-RAW-2s", "K-RAW-8w",
  "K-REL-1", "K-REL-2", "K-REL-3", "K-REL-4", "K-REL-5", "K-REL-6",
  "K-REL-7", "K-REL-8", "K-REL-9", "K-REL-10", "K-REL-11", "K-REL-12",
  "K-RELH-1", "K-RELH-2", "K-RELH-3", "K-RELH-4", "K-RELH-5", "K-RELH-6",
  "K-RELH-7", "K-RELH-8", "K-RELH-9",
  "K-RELNEAR-1", "K-RELNEAR-2", "K-RELNEAR-3", "K-RELNEAR-4", "K-RELNEAR-5", "K-RELNEAR-6",
  "K-RELNEAR-7", "K-RELNEAR-8", "K-RELNEAR-9", "K-RELNEAR-10", "K-RELNEAR-11",
  "K-RESTORE-1", "K-RESTORE-2", "K-RESTORE-3", "K-RESTORE-4",
  "K-RESTORE-5", "K-RESTORE-6", "K-RESTORE-7", "K-RESTORE-8",
  "K-RESTORE-9", "K-RESTORE-10", "K-RESTORE-11", "K-RESTORE-12",
  "K-RESTORE-13", "K-RESTORE-14", "K-RESTORE-15", "K-RESTORE-16",
  "K-RESTORE-17", "K-RESTORE-18", "K-RESTORE-19", "K-RESTORE-20",
  "K-RESTORE-21", "K-RESTORE-22",
  "K-RELJ-1", "K-RELJ-2", "K-RELJ-3", "K-RELJ-4", "K-RELJ-5", "K-RELJ-6",
  "K-RELJ-7", "K-RELJ-8", "K-RELJ-9", "K-RELJ-10", "K-RELJ-11", "K-RELJ-12",
  "K-RELJ-13", "K-RELJ-14", "K-RELJ-15", "K-RELJ-16", "K-RELJ-17", "K-RELJ-18",
  "K-RELJ-19", "K-RELJ-20",
  ...kit.RECEIPT_ROLE_CASES.map(({ id }) => id),
  ...kit.RECEIPT_STATEMENT_CASES.map(({ id }) => id),
  "T-TFM-1", "T-TFM-2", "T-TFM-3", "T-TFM-4", "T-TFM-5", "T-TFM-6", "T-TFM-7", "T-TFM-8",
  "T-TOP-HU-1", "T-TOP-HU-2", "T-TOP-HU-3",
  "T-TOP-HU-4",
  "T-TOP-1", "T-TOP-2", "T-TOP-5", "T-TOP-6", "T-TOP-7", "T-TOP-8",
  "T-TOP-9", "T-TOP-10", "T-TOP-11", "T-TOP-12", "T-TOP-13", "T-TOP-15", "T-TOP-16", "T-TOP-17",
  "T-TOP-18", "T-TOP-19", "T-TOP-20", "T-TOP-21",
  ...kit.TOPIC_CARD_CASES.map(({ id }) => id),
  ...HOSTED_TOPIC_CASES.map(({ id }) => id),
  "K-CAP-DEL-1", "K-CAP-DEL-2", "K-CAP-DEL-3",
  "K-FIN-BIND-1", "K-FIN-BIND-2", "K-FIN-BIND-3", "K-FIN-BIND-4",
  "K-IDX-COMMIT-1", "K-IDX-COMMIT-2", "K-IDX-COMMIT-3", "K-IDX-COMMIT-4",
  "K-PROC-13",
  "CAPTURE-LEDGER-1", "CAPTURE-FORGET-3",
  "K-LEG-PASS-1", "K-LEG-PASS-2", "K-LEG-PASS-3", "K-LEG-PASS-4", "K-LEG-PASS-5", "K-LEG-PASS-6",
  "K-LEG-PASS-7", "K-LEG-PASS-7-raw-import", "K-LEG-PASS-8", "K-LEG-PASS-9", "K-LEG-PASS-10", "K-LEG-PASS-N1", "K-LEG-PASS-N2",
  "K-RELH-11", "K-RELH-12",
]);

// Each entry names a missing port, method, capability, or profile behavior.
const notApplicable = {
  "contextRead.cardVector": [
    "T-CONTEXT-CARD-VECTOR-1", "T-CONTEXT-CARD-VECTOR-2", "T-CONTEXT-CARD-VECTOR-3", "T-CONTEXT-CARD-VECTOR-4",
  ],
  proceduralTags: ["K-PROC-1", "K-PROC-2", "K-PROC-3", "K-PROC-4", "K-PROC-5", "K-PROC-6",
    "K-PROC-7", "K-PROC-8", "K-PROC-9", "K-PROC-10", "K-PROC-11", "K-PROC-12"],
  "memories.insert and touchDuplicate return no stored receipt IDs": ["K-RID-1", "K-RID-2"],
  "hosted profile has no contextRawRead": ["K-RROLE-6"],
  "run by receipt-role-conformance.test.mjs": ["K-RROLE-7"],
  "K-FACT-4 expects changed pipeline, key ID, and redaction version to share an algorithm/value slot. Postgres slots include the full digest domain": ["K-FACT-4"],
  "K-KD-9 expects two missing domains. Its direct insert supplies no current digest, so Postgres counts three": ["K-KD-9"],
  "snapshot retains ineligible full facts in the no-key profile": ["K-SNAP-C2"],
  "hosted profile requires an embedding": ["K-MEM-10"],
  "relation stores are always enabled in the hosted profile": ["K-RELH-10"],
  "pending historical edit case has no assertions": ["K-MEM-5h"],
  "hosted raw is personal-only (namespace guard)": ["K-RAW-4", "K-RAW-5", "K-RAW-6", "K-RAW-8", "K-IMP-RAW-4", "K-IMP-RAW-4e"],
  "raw conflict counters": ["K-RAW-7"],
  "raw span purge": ["K-RAW-8s"],
  "raw.recordLineage": ["K-FORK-8", "K-FORK-9"],
  "spanLineage.resolveSpans": ["K-SPAN-1", "K-SPAN-2"],
  documentCards: ["T-CARD-AMEND-1", "T-CARD-AMEND-2", "T-CARD-AMEND-3", "T-CARD-AMEND-4", "T-CARD-AMEND-5", "T-CARD-AMEND-6",
    "T-CARD-LINK-1", "T-CARD-LINK-2", "T-CARD-LINK-3", "T-CARD-LINK-4", "T-CARD-LINK-5", "T-CARD-LINK-6", "T-CARD-LINK-7",
    "T-DVIS-text", "T-DVIS-identity", "T-DVIS-session", "T-DVIS-linked-session", "CAPTURE-CARD-1", "CAPTURE-AMEND-1",
    "CAPTURE-AMEND-2", "CAPTURE-FORGET-1", "CAPTURE-FORGET-2", "T-CARD-PURGE-1", "T-CARD-PURGE-2", "CAPTURE-LEDGER-2",
    "K-LEG-PASS-7-router"],
  "run by conformance-context-compact-v2-postgres.test.mjs": ["T-CARD-FOR-MEMORIES-1", "T-CARD-FOR-MEMORIES-2",
    "T-CONTEXT-COMPACT-V2-1", "T-CONTEXT-COMPACT-V2-2"],
  "topics.forCards": ["T-FOR-CARDS-1", "T-FOR-CARDS-2", "T-FOR-CARDS-3", "T-FOR-CARDS-4", "T-FOR-CARDS-5", "T-FOR-CARDS-6", "T-FOR-CARDS-7", "T-FOR-CARDS-8", "T-FOR-CARDS-9"],
  rationaleEdges: ["T-RAT-content", "T-RAT-correct", "T-RAT-currentness", "T-RAT-degree", "T-RAT-duplicate", "T-RAT-forget",
    "T-RAT-hidden", "T-RAT-index", "T-RAT-insert", "T-RAT-namespace", "T-RAT-raw-deleted", "T-RAT-receipt-add",
    "T-RAT-receipt-private", "T-RAT-receipt-remove", "T-RAT-receipt-update", "T-RAT-revision", "T-RAT-scope", "T-RAT-stale"],
  "topics.forMemories requires personal scope": ["T-TFM-4-namespace"],
  "placement requires personal scope": ["T-TOP-3", "T-TOP-4", "T-TOP-14"],
};

const { PRIVACY_CASES, runCase } = kit;

/** @param {unknown} entry @returns {entry is ConformanceCase} */
function isCase(entry) {
  const candidate = /** @type {Partial<ConformanceCase> | null | undefined} */ (entry);
  return typeof candidate?.id === "string" && typeof candidate?.run === "function";
}

/** @param {Readonly<Record<string, unknown>>} exports @returns {ConformanceCase[]} */
function discoverCases(exports) {
  const cases = [];
  for (const [name, value] of Object.entries(exports)) {
    if (!name.endsWith("CASES") && !(Array.isArray(value) && value.some(isCase))) continue;
    assert.ok(Array.isArray(value), `${name} must export an array of conformance cases`);
    for (let index = 0; index < value.length; index++) {
      const entry = value[index];
      assert.ok(isCase(entry), `${name}[${index}] must have a string id and a run function`);
      cases.push(entry);
    }
  }
  return cases;
}

const allCases = [...discoverCases(kit), ...HOSTED_TOPIC_CASES];
assert.deepEqual(
  [...selected, ...Object.values(notApplicable).flat()].sort(),
  allCases.map(({ id }) => id).sort(),
  "Every conformance case must be selected or have a reason it is not applicable",
);

test("conformance inventory rejects malformed case exports offline", () => {
  const valid = { id: "case", async run() {} };
  assert.throws(() => discoverCases({ FUTURE_CASES: [valid, undefined] }), /FUTURE_CASES\[1\]/);
  assert.throws(() => discoverCases({ future: [valid, undefined] }), /future\[1\]/);
  assert.throws(() => discoverCases({ FUTURE_CASES: [undefined] }), /FUTURE_CASES\[0\]/);
});

/** @param {ConformanceCase} testCase */
async function runPreparedCase(factory, testCase, t, execute = runCase) {
  const prepare = (run) => async (ctx) => {
    // runCase generates these IDs after open(), so seed both together at the case entry point.
    await ctx.harness.seedOwners(ctx.owner, ctx.otherOwner);
    // Equal lexical text in two namespaces needs distinct fixture hashes on hosted.
    if (testCase.id === "K-RET-1") {
      let fixture = 0;
      const hash = ctx.hash;
      ctx = { ...ctx, hash: (text) => hash(JSON.stringify([text, fixture++])) };
    }
    return beforeDeadline("Conformance case", 40_000, () => run(ctx));
  };
  const prepared = { ...testCase, run: prepare(testCase.run) };
  if (testCase.followUp) prepared.followUp = { ...testCase.followUp, run: prepare(testCase.followUp.run) };
  // The factory type describes the full kit. The selected cases define this driver's subset.
  const reason = await execute(/** @type {AdapterFactory} */ (/** @type {unknown} */ (factory)), prepared);
  if (reason !== null) t.skip(reason);
  return reason;
}

const factory = postgresFactory();
const retainedStateFactory = postgresFactory(undefined, { seedRetainedState: true });
const cardPlacementFactory = postgresFactory(undefined, { enableCardPlacement: true });
const hostedTopicFactory = postgresFactory(undefined, { enableCardPlacement: true, hostedTopicFixtures: true });
for (const testCase of allCases.filter(({ id }) => selected.has(id))) {
  const name = `${factory.name} conformance ${testCase.id} ${testCase.title}`;
  // K-HYD-2 contains assertions even though the kit marks the supersession suite pending.
  const prepared = testCase.id === "K-HYD-2" ? { ...testCase, pending: undefined } : testCase;
  // The primary cases cover the memory ports. Their semantic follow-ups belong to the vector lane.
  const memoryOnly = ["K-HIDE-2", "K-HIDE-3", "K-WRITE-1"].includes(testCase.id);
  const caseFactory = testCase.id === "K-KD-5" ? retainedStateFactory :
    testCase.id.startsWith("T-TCARD-") ? cardPlacementFactory :
      testCase.id.startsWith("T-TOP-HL-") ? hostedTopicFactory : factory;
  test(name, options, async t => {
    const reason = await runPreparedCase(caseFactory, memoryOnly ? { ...prepared, followUp: undefined } : prepared, t);
    if (caseFactory === cardPlacementFactory) assert.equal(reason, null, "Card placement cases must run on Postgres");
    if (caseFactory === hostedTopicFactory) assert.equal(reason, null, "Hosted topic cases must run on Postgres");
  });
}

async function openTopicCardFixture(t) {
  const { pool, source, close } = await openDatabase();
  t.after(close);
  const owner = randomUUID();
  const scope = { owner, namespace: null };
  const topicId = "fixture-topic";
  const cardOnlyTopic = "card-only-topic";
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query(`INSERT INTO topics (user_id, id, level, title, title_key)
    VALUES ($1, $2, 1, 'Topic', 'topic'), ($1, $3, 1, 'Card only', 'card only')`, [owner, topicId, cardOnlyTopic]);
  const { run } = createPostgresUnitOfWork(source);
  const write = work => run(owner, {}, work);
  const read = work => run(owner, { readOnly: true }, work);
  const importCard = id => ({
    id, contentHash: createHash("sha256").update(id).digest("hex"), scope, origin: "import",
    body: id, title: id, date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
  });
  const seedMemberships = (card, topics) => write(async tx => {
    await query(tx, `INSERT INTO card_placements (user_id, card_id, content_hash, status)
      VALUES ($1, $2, $3, 'filed')`, [owner, card.id, card.contentHash]);
    await query(tx, `INSERT INTO card_topics (user_id, card_id, content_hash, topic_id)
      SELECT $1, $2, $3, unnest($4::text[])`, [owner, card.id, card.contentHash, topics]);
  });
  return { pool, owner, scope, topicId, cardOnlyTopic, write, read, importCard, seedMemberships };
}

const firstTopicPage = { cursor: null, limit: 10 };
const noTopicItems = { items: [], nextCursor: null };
const cardGuard = ({ id, contentHash }) => ({ cardId: id, contentHash });
async function applyFixtureCard(placement, tx, scope, card, topicId) {
  const { indexRevision } = await placement.catalog(tx, scope, firstTopicPage);
  return placement.applyCardPlacement(tx, scope, { indexRevision, cards: [cardGuard(card)] },
    { items: [{ cardId: card.id, parentIds: [topicId] }] });
}

test("Postgres T-TOP-HL-PG seeks between adjacent microseconds and fences both topic clocks", options, async t => {
  const { pool, owner, scope, topicId, cardOnlyTopic, write, read } = await openTopicCardFixture(t);
  const placement = createPostgresTopicStore({ now: () => 1 });
  const guards = ["a-newer", "z-older"].map(memoryId => ({ memoryId, revision: 1 }));
  const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
  await pool.query(`INSERT INTO memories (user_id, id, text, text_hash, kind, embedding, embedding_model, source_kind)
    SELECT $1, id, id, md5(id), 'fact', $3, 'fixture', 'plugin' FROM unnest($2::text[]) AS rows(id)`,
  [owner, guards.map(({ memoryId }) => memoryId), vector]);
  await write(async tx => {
    const { indexRevision } = await placement.catalog(tx, scope, firstTopicPage);
    await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: guards }, {
      items: [{ memoryId: "a-newer", parentIds: [topicId, cardOnlyTopic] },
        { memoryId: "z-older", parentIds: [topicId] }],
    });
  });
  await pool.query(`UPDATE memory_topics SET placed_at = ${timestampUs("$3")}
    WHERE user_id = $1 AND memory_id = $2`, [owner, "a-newer", "1001"]);

  const page = { projection: "hosted", cursor: null, limit: 1 };
  const list = cursor => read(tx => placement.list(tx, scope, { ...page, cursor }));
  const members = cursor => read(tx => placement.members(tx, scope, topicId, { ...page, cursor }));
  const [firstList, firstMember] = [await list(null), await members(null)];
  assert.ok(firstList.nextCursor && firstMember.nextCursor);
  assert.deepEqual(firstMember.items, [{ kind: "memory", id: "a-newer", placedAtUs: 1001n }]);
  assert.deepEqual(await members(firstMember.nextCursor), {
    topic: { id: topicId, level: "L1", title: null },
    items: [{ kind: "memory", id: "z-older", placedAtUs: 1000n }], nextCursor: null,
  });

  await pool.query(`INSERT INTO topic_index_state (user_id, revision) VALUES ($1, 1)
    ON CONFLICT (user_id) DO UPDATE SET revision = topic_index_state.revision + 1`, [owner]);
  await assert.rejects(list(firstList.nextCursor), { code: "cursor_stale" });
  await assert.rejects(members(firstMember.nextCursor), { code: "cursor_stale" });

  const [secondList, secondMember] = [await list(null), await members(null)];
  assert.ok(secondList.nextCursor && secondMember.nextCursor);
  await write(tx => placement.dropMemory(tx, scope, "z-older"));
  await assert.rejects(list(secondList.nextCursor), { code: "cursor_stale" });
  await assert.rejects(members(secondMember.nextCursor), { code: "cursor_stale" });
});

test("Postgres T-TOP-HL-PG-refill pages across a whole batch of hidden members", options, async t => {
  const { pool, owner, scope, topicId, write, read } = await openTopicCardFixture(t);
  const placement = createPostgresTopicStore();
  const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
  const ids = ["a-newest", ...Array.from({ length: 17 }, (_, i) => `hidden-${i + 1}`), "y-middle", "z-oldest"];
  await pool.query(`
    INSERT INTO memories (user_id, id, text, text_hash, kind, embedding, embedding_model,
      source_kind, source_client, source_session_id)
    SELECT $1, id, id, md5(id), 'fact', $3, 'fixture', 'plugin', 'fixture-client',
      CASE WHEN id LIKE 'hidden-%' THEN 'hidden-session' END
    FROM unnest($2::text[]) AS members(id)`, [owner, ids, vector]);
  await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status)
    SELECT user_id, id, revision, 'filed' FROM memories WHERE user_id = $1`, [owner]);
  await pool.query(`INSERT INTO memory_topics (user_id, memory_id, memory_revision, topic_id, placed_at)
    SELECT m.user_id, m.id, m.revision, $2, to_timestamp(21 - members.ordinality)
    FROM unnest($3::text[]) WITH ORDINALITY AS members(id, ordinality)
    JOIN memories m ON m.user_id = $1 AND m.id = members.id`, [owner, topicId, ids]);
  const page = { projection: "hosted", cursor: null, limit: 1 };
  const before = await read(tx => placement.list(tx, scope, page));
  assert.deepEqual(before.items.map(({ id, memberCount, newestMemberIds }) => ({ id, memberCount, newestMemberIds })),
    [{ id: topicId, memberCount: 20, newestMemberIds: ["a-newest", "hidden-1", "hidden-2"] }]);
  await write(tx => createPostgresSuppressionStore().writeFact(tx, {
    ...scope, kind: "session", session: { client: "fixture-client", sessionId: "hidden-session" },
    origin: "forget", actionId: "hide-hosted-refill-batch",
  }, createHash("sha256").update("hide-hosted-refill-batch").digest("hex")));

  await read(async tx => {
    const list = await placement.list(tx, scope, page);
    assert.deepEqual(list.items.map(({ id, memberCount, newestMemberIds }) => ({ id, memberCount, newestMemberIds })),
      [{ id: topicId, memberCount: 3, newestMemberIds: ["a-newest", "y-middle", "z-oldest"] }]);
    assert.equal(list.nextCursor, null);

    const first = await placement.members(tx, scope, topicId, page);
    assert.deepEqual(first.items, [{ kind: "memory", id: "a-newest", placedAtUs: 20_000_000n }]);
    assert.ok(first.nextCursor);
    // The seek starts with 17 hidden candidates ahead of the next visible member.
    const second = await placement.members(tx, scope, topicId, { ...page, cursor: first.nextCursor });
    assert.deepEqual(second.items, [{ kind: "memory", id: "y-middle", placedAtUs: 2_000_000n }]);
    assert.ok(second.nextCursor);
    const last = await placement.members(tx, scope, topicId, { ...page, cursor: second.nextCursor });
    assert.deepEqual(last.items, [{ kind: "memory", id: "z-oldest", placedAtUs: 1_000_000n }]);
    assert.equal(last.nextCursor, null);
  });
});

test("Postgres keyed topic cards withhold an HMAC-only forgotten source without Raw", options, async t => {
  const { pool, owner, scope, topicId, cardOnlyTopic, write, read, importCard, seedMemberships } =
    await openTopicCardFixture(t);
  const key = await userFingerprintKey(randomUUID(), owner, HOSTED_FINGERPRINT_LABELS);
  const documentCards = createPostgresDocumentCardStore({
    fingerprintKey: requestedOwner => requestedOwner === owner ? key : null,
  });
  const placement = createPostgresTopicStore({ documentCards });
  const sourceMessage = { client: "fixture-client", sessionId: "fixture-session", messageId: "forgotten" };
  const { card: built } = await buildDocumentCard({
    id: sourceMessage.messageId, role: "user", content: "Private inventory of brass fasteners.",
  }, { scope, client: sourceMessage.client, canonicalSessionKey: JSON.stringify([sourceMessage.client, sourceMessage.sessionId]) });
  assert.ok(built);
  const forgotten = { ...importCard(built.id), origin: "router", title: built.title, body: built.body, sourceMessage };
  const visible = importCard("visible");
  await write(async tx => {
    for (const card of [forgotten, visible]) {
      assert.equal((await documentCards.put(tx, scope, card)).status, "inserted");
    }
    await applyFixtureCard(placement, tx, scope, visible, topicId);
  });
  const pending = () => read(tx => placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(await pending(), [cardGuard(forgotten)], "The routed card is fileable before the forget");

  const digest = await coreDigest(forgotten.body, key);
  assert.equal(digest.alg, "hmac");
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget-card-body",
    text: { digests: [digest], keyId: key.id } };
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  const facts = createPostgresSuppressionStore({ fingerprintKeys: requestedOwner => requestedOwner === owner ? [key] : [] });
  assert.equal((await write(tx => facts.writeFact(tx, fact, incarnation))).created, true);
  await read(async tx => {
    const [input] = await documentCards.visibilityInputs(tx, scope,
      [{ type: "card", id: forgotten.id, namespace: null }], { requireRaw: false });
    assert.ok(input);
    assert.deepEqual(await documentCardVisible(input), { visible: false, reason: "source_withheld" });
  });
  assert.deepEqual(await pending(), [], "The keyed store must withhold the card from the pending queue");
  await assert.rejects(write(tx => applyFixtureCard(placement, tx, scope, forgotten, topicId)),
    { code: "revision_conflict" });
  assert.equal((await pool.query("SELECT 1 FROM card_placements WHERE user_id = $1 AND card_id = $2",
    [owner, forgotten.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM card_topics WHERE user_id = $1 AND card_id = $2",
    [owner, forgotten.id])).rowCount, 0);

  // Stored hosted memberships still need the configured visibility check at read time.
  await seedMemberships(forgotten, [topicId, cardOnlyTopic]);
  await read(async tx => {
    const { items, nextCursor } = await placement.list(tx, scope, firstTopicPage);
    assert.equal(nextCursor, null);
    assert.deepEqual(items.map(({ id, memberCount, cardCount }) => ({ id, memberCount, cardCount })),
      [{ id: topicId, memberCount: 0, cardCount: 1 }]);
    assert.deepEqual(await placement.forCard(tx, scope, forgotten.id), []);
    assert.deepEqual(await placement.forCard(tx, scope, visible.id), [topicId]);
    assert.deepEqual(await placement.members(tx, scope, cardOnlyTopic, firstTopicPage), {
      ...noTopicItems, topic: { id: cardOnlyTopic, level: "L1", title: null },
    });
    const members = await placement.members(tx, scope, topicId, firstTopicPage);
    assert.deepEqual(members.items.map(({ kind, id }) => ({ kind, id })), [{ kind: "card", id: visible.id }]);
    assert.equal(members.nextCursor, null);
  });
});

test("Postgres memory-only topic placement ignores stored cards", options, async t => {
  const { pool, owner, scope, topicId, cardOnlyTopic, write, read, importCard, seedMemberships } =
    await openTopicCardFixture(t);
  const placement = createPostgresTopicStore({ now: () => 1_000 });
  const documentCards = createPostgresDocumentCardStore();
  const pending = importCard("pending-card");
  const filed = importCard("filed-card");
  await write(async tx => {
    for (const card of [pending, filed]) {
      assert.equal((await documentCards.put(tx, scope, card)).status, "inserted");
    }
  });
  await seedMemberships(filed, [topicId, cardOnlyTopic]);
  const memory = { memoryId: "memory", revision: 1 };
  const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
  await pool.query(`INSERT INTO memories (user_id, id, text, text_hash, kind, embedding, embedding_model, source_kind)
    VALUES ($1, $2, 'Personal memory', md5('Personal memory'), 'fact', $3, 'fixture', 'plugin')`,
  [owner, memory.memoryId, vector]);

  await read(async tx => {
    assert.deepEqual(await placement.pendingCards(tx, scope, { limit: 5 }), [], "Omitting the card store disables the queue");
    assert.deepEqual(await placement.pending(tx, scope, { limit: 5 }), [memory]);
  });
  await assert.rejects(write(tx => applyFixtureCard(placement, tx, scope, pending, topicId)),
    { code: "capability_unavailable" });
  await assert.rejects(write(tx => placement.markCardsFailed(tx, scope, [pending.id], "provider_error")),
    { code: "capability_unavailable" });
  assert.deepEqual(await write(tx => placement.dropCard(tx, scope, filed.id)), { dropped: 0 });
  await write(async tx => {
    const { indexRevision } = await placement.catalog(tx, scope, firstTopicPage);
    await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [memory] },
      { items: [{ memoryId: memory.memoryId, parentIds: [topicId] }] });
  });
  await read(async tx => {
    assert.deepEqual(await placement.forCard(tx, scope, filed.id), []);
    assert.deepEqual(await placement.forMemory(tx, scope, memory.memoryId), [topicId]);
    assert.deepEqual(await placement.pending(tx, scope, { limit: 5 }), []);
    assert.deepEqual(await placement.list(tx, scope, firstTopicPage), { items: [{
      id: topicId, level: "L1", title: null, parentIds: [], memberCount: 1, newestMemberIds: [memory.memoryId],
    }], nextCursor: null });
    assert.deepEqual(await placement.members(tx, scope, cardOnlyTopic, firstTopicPage), {
      ...noTopicItems, topic: { id: cardOnlyTopic, level: "L1", title: null },
    });
    assert.deepEqual(await placement.members(tx, scope, topicId, firstTopicPage), {
      topic: { id: topicId, level: "L1", title: null },
      items: [{ kind: "memory", id: memory.memoryId, placedAtUs: 1_000_000n }], nextCursor: null,
    });
  });
  assert.equal((await pool.query("SELECT 1 FROM card_placements WHERE user_id = $1 AND card_id = $2",
    [owner, pending.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM card_topics WHERE user_id = $1 AND card_id = $2",
    [owner, filed.id])).rowCount, 2);
});

test("Postgres personal topic card methods exclude same-owner team rows", options, async t => {
  const { pool, owner, scope, topicId, write, read, importCard, seedMemberships } = await openTopicCardFixture(t);
  const placement = createPostgresTopicStore({ documentCards: createPostgresDocumentCardStore() });
  const card = importCard("team-card");
  await pool.query(`INSERT INTO document_cards (user_id, scope_id, id, content_hash, title, body, origin,
      source_memories, sentences, stale)
    VALUES ($1, 'team:fixture', $2, $3, 'Team', 'Team', 'import', '[]', '[]', '[]')`, [owner, card.id, card.contentHash]);
  assert.deepEqual(await read(tx => placement.pendingCards(tx, scope, { limit: 5 })), []);
  await assert.rejects(write(tx => applyFixtureCard(placement, tx, scope, card, topicId)), { code: "revision_conflict" });
  await write(tx => placement.markCardsFailed(tx, scope, [card.id], "provider_error"));
  assert.equal((await pool.query("SELECT 1 FROM card_placements WHERE user_id = $1 AND card_id = $2",
    [owner, card.id])).rowCount, 0);

  await seedMemberships(card, [topicId]);
  await read(async tx => {
    assert.deepEqual(await placement.forCard(tx, scope, card.id), []);
    assert.deepEqual(await placement.list(tx, scope, firstTopicPage), noTopicItems);
    assert.deepEqual(await placement.members(tx, scope, topicId, firstTopicPage), {
      ...noTopicItems, topic: { id: topicId, level: "L1", title: null },
    });
  });
  assert.deepEqual(await write(tx => placement.dropCard(tx, scope, card.id)), { dropped: 0 });
  assert.equal((await pool.query("SELECT 1 FROM card_topics WHERE user_id = $1 AND card_id = $2",
    [owner, card.id])).rowCount, 1);
});

test("Postgres topic cards exchange current placement rows with the hosted product store", options, async t => {
  const { pool, source, close } = await openDatabase();
  t.after(close);
  const owner = randomUUID();
  const scope = { owner, namespace: null };
  const topicId = "existing-topic";
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, $2, 1, 'Topic', 'topic')",
    [owner, topicId]);

  const uow = createPostgresUnitOfWork(source);
  const documentCards = createPostgresDocumentCardStore();
  const placement = createPostgresTopicStore({ documentCards });
  const [adapterCard, hostedCard] = ["adapter-card", "hosted-card"].map(id =>
    ({ id, contentHash: createHash("sha256").update(id).digest("hex") }));
  await uow.run(owner, {}, async tx => {
    for (const card of [adapterCard, hostedCard]) {
      assert.equal((await documentCards.put(tx, scope, {
        ...card, scope, origin: "import", body: card.id, title: card.id, date: null, sourceMessage: null,
        sourceMemories: [], sentences: [], stale: [],
      })).status, "inserted");
    }
  });
  await uow.run(owner, {}, async tx => {
    const { indexRevision } = await placement.catalog(tx, scope, { cursor: null, limit: 1 });
    const { id: cardId, contentHash } = adapterCard;
    await placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId, contentHash }] },
      { items: [{ cardId, parentIds: [topicId] }] });
  });
  const { rows } = await pool.query(`
    SELECT ct.content_hash, ct.topic_id, p.status, p.code, p.attempts FROM card_topics ct
    JOIN card_placements p ON (p.user_id, p.card_id, p.content_hash) = (ct.user_id, ct.card_id, ct.content_hash)
      AND p.status = 'filed'
    JOIN document_cards c ON (c.user_id, c.id, c.content_hash) = (p.user_id, p.card_id, p.content_hash)
      AND c.scope_id = c.user_id AND c.hidden_reason IS NULL AND NOT c.tombstoned
    WHERE ct.user_id = $1 AND ct.card_id = $2`, [owner, adapterCard.id]);
  assert.deepEqual(rows, [{ content_hash: adapterCard.contentHash, topic_id: topicId, status: "filed", code: null, attempts: 0 }]);

  await uow.run(owner, {}, async tx => {
    await query(tx, "INSERT INTO card_placements (user_id, card_id, content_hash, status) VALUES ($1, $2, $3, 'filed')",
      [owner, hostedCard.id, hostedCard.contentHash]);
    await query(tx, "INSERT INTO card_topics (user_id, card_id, content_hash, topic_id) VALUES ($1, $2, $3, $4)",
      [owner, hostedCard.id, hostedCard.contentHash, topicId]);
  });
  await uow.run(owner, { readOnly: true }, async tx => {
    assert.deepEqual(await placement.forCard(tx, scope, hostedCard.id), [topicId]);
    assert.deepEqual(await placement.pendingCards(tx, scope, { limit: 5 }), []);
    const first = await placement.members(tx, scope, topicId, { cursor: null, limit: 1 });
    assert.ok(first.nextCursor);
    const second = await placement.members(tx, scope, topicId, { cursor: first.nextCursor, limit: 1 });
    assert.equal(second.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items].map(({ kind, id }) => [kind, id]).sort(),
      [["card", adapterCard.id], ["card", hostedCard.id]]);
  });

  // Fill the first SQL batch with hidden rows and a memory tied with a card.
  await uow.run(owner, {}, async tx => {
    await query(tx, `UPDATE card_topics SET placed_at = to_timestamp(CASE WHEN card_id = $2 THEN 2 ELSE 1 END)
      WHERE user_id = $1`, [owner, adapterCard.id]);
    const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
    await query(tx, `
      INSERT INTO memories (user_id, id, text, text_hash, kind, embedding, embedding_model,
        source_kind, source_client, source_session_id)
      SELECT $1, id, id, md5(id), 'fact', $3, 'fixture', 'plugin', 'fixture-client', session_id FROM (
        SELECT $2::text AS id, NULL::text AS session_id
        UNION ALL SELECT 'hidden-' || i, 'hidden-session' FROM generate_series(1, 15) AS i
      ) fixtures`, [owner, adapterCard.id, vector]);
    await query(tx, `INSERT INTO memory_placements (user_id, memory_id, memory_revision, status)
      SELECT user_id, id, revision, 'filed' FROM memories WHERE user_id = $1`, [owner]);
    await query(tx, `INSERT INTO memory_topics (user_id, memory_id, memory_revision, topic_id, placed_at)
      SELECT user_id, id, revision, $2, to_timestamp(CASE WHEN id = $3 THEN 2 ELSE 3 END)
      FROM memories WHERE user_id = $1`, [owner, topicId, adapterCard.id]);
    await createPostgresSuppressionStore().writeFact(tx, {
      ...scope, kind: "session", session: { client: "fixture-client", sessionId: "hidden-session" },
      origin: "forget", actionId: "hide-member-fixtures",
    }, createHash("sha256").update("hide-member-fixtures").digest("hex"));
  });
  await uow.run(owner, { readOnly: true }, async tx => {
    const first = await placement.members(tx, scope, topicId, { cursor: null, limit: 1 });
    assert.deepEqual(first.items.map(({ kind, id }) => [kind, id]), [["memory", adapterCard.id]]);
    assert.ok(first.nextCursor);
    const second = await placement.members(tx, scope, topicId, { cursor: first.nextCursor, limit: 1 });
    assert.deepEqual(second.items.map(({ kind, id }) => [kind, id]), [["card", adapterCard.id]]);
    assert.ok(second.nextCursor);
    const third = await placement.members(tx, scope, topicId, { cursor: second.nextCursor, limit: 1 });
    assert.deepEqual(third.items.map(({ kind, id }) => [kind, id]), [["card", hostedCard.id]]);
    assert.equal(third.nextCursor, null);
  });
});

test("Postgres conformance K-FACT-6 detects a bypassed foreign-owner guard", options, async (t) => {
  const testCase = PRIVACY_CASES.find(({ id }) => id === "K-FACT-6");
  assert.ok(testCase);
  let wroteFact = false;
  const mutant = postgresFactory((store) => ({
    ...store,
    async writeFact(tx, fact, incarnation) {
      if (tx.owner === fact.owner) return store.writeFact(tx, fact, incarnation);
      const result = await store.writeFact(tx, { ...fact, owner: tx.owner }, incarnation);
      wroteFact = result.created;
      return result;
    },
  }));
  await assert.rejects(runPreparedCase(mutant, testCase, t), { message: "Expected operation to reject" });
  assert.equal(wroteFact, true);
});

test("Postgres conformance tears down the database after a stalled pool drain", { timeout: 5_000 }, async (t) => {
  const database = trackedPool(undefined, {});
  const socket = database.pool.options.stream();
  t.mock.method(database.pool, "end", () => new Promise(() => {}));
  const calls = [];
  const admin = {
    pool: {
      async query(sql) {
        assert.equal(socket.destroyed, true);
        calls.push(sql);
      },
    },
    async close() {
      calls.push("admin closed");
    },
  };
  await assert.rejects(closeDatabase(database, admin, "case_database"), { message: "Case pool close exceeded 750 ms" });
  assert.deepEqual(calls, [
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1",
    "DROP DATABASE IF EXISTS case_database WITH (FORCE)",
    "admin closed",
  ]);
});
