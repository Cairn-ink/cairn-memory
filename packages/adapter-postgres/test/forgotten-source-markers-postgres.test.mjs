import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities } from "@cairn-ink/core";
import { forgottenSourceFixture } from "../../conformance/test/forgotten-source-memories.mjs";
import {
  createPostgresCapturePorts, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresUnitOfWork,
} from "../src/index.mjs";
import { memoryReceiptSourcesSql, readReceipts } from "../src/memory-rows.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const markerId = ":forgotten-source:";
const sentence = "The archive documents are kept in a wooden cabinet.";

async function fixture(t, { sessionLineage = false, outboxOnly = false } = {}) {
  const { pool, source } = await migrationDatabase(t);
  const actions = [];
  const f = await forgottenSourceFixture(async (_t, owner) => {
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
      VALUES ($1, true, true)`, [owner]);
    const secret = randomBytes(32);
    const hashSessionKey = (client, sessionId) => createHmac("sha256", secret)
      .update(JSON.stringify([client, sessionId])).digest("hex");
    const readOptions = { hashSessionKey, fingerprintKeys: async () => [] };
    const rawOptions = { ...readOptions, lineageSecret: randomUUID() };
    const ports = createPostgresRawPorts(rawOptions);
    return {
      dimensions: 1536,
      storage: {
        name: "postgres",
        capabilities: capabilities({
          embeddingRequiredOnInsert: true, nearDuplicate: false, vectorSuppression: true, semanticRetrieval: true,
          rawArchive: true, rawWindowHide: true, rawSpans: true, sessionLineage,
        }),
        uow: createPostgresUnitOfWork(source),
        suppressions: createPostgresSuppressionStore({ ...readOptions, sessionRefs: "plain", vectorSuppression: true }),
        keys: { userKey: async () => null },
        ...createPostgresMemoryCandidates(readOptions),
        ...createPostgresMemoryReads(rawOptions),
        capture: createPostgresCapturePorts({ ...rawOptions, nearDuplicate: false }),
        memories: createPostgresMemoryStore({ ...readOptions, nearDuplicate: false }),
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
  }, t, { verbatim: sessionLineage });
  if (outboxOnly) {
    const result = await pool.query("DELETE FROM raw_messages WHERE user_id = $1 AND message_id = 'target'", [f.scope.owner]);
    assert.equal(result.rowCount, 1);
  }
  const markers = async () => (await pool.query(`SELECT role, forgotten_at::text, client, session_id, message_id
    FROM core_memory_receipts WHERE user_id = $1 AND memory_id = $2`, [f.scope.owner, markerId])).rows;
  return { ...f, pool, markers, actions };
}

test("a real receipt upsert leaves the marker set and the citing memories hidden", migrationDbTest, async t => {
  const f = await fixture(t);
  const { owner } = f.scope;
  await f.recordText(sentence, "forget");
  const before = await f.markers();
  assert.equal(before.length, 1);
  const [{ role, forgotten_at, client, session_id, message_id }] = before;
  assert.equal(role, "user");
  assert.ok(forgotten_at);
  assert.equal(message_id, "target");

  const upsert = await f.pool.query(`INSERT INTO core_memory_receipts
    (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, $2, $3, $4, $5, 'user', NULL)
    ON CONFLICT (user_id, memory_id, client, session_id, message_id)
    DO UPDATE SET forgotten_at = EXCLUDED.forgotten_at RETURNING forgotten_at`,
  [owner, f.ids[0], client, session_id, message_id]);
  assert.deepEqual(upsert.rows, [{ forgotten_at: null }]);
  assert.deepEqual(await f.markers(), before);
  await f.visibility(f.control);
});

test("a marker with or without a timestamp stays out of receipt and source delivery", migrationDbTest, async t => {
  const f = await fixture(t);
  const { owner } = f.scope;
  const ids = [f.ids[0], markerId];
  const query = f.pool.query.bind(f.pool);
  await f.recordText(sentence, "forget");
  // Remove the fact to distinguish its Raw withholding from the marker's memory denial.
  await query("DELETE FROM core_suppression_facts WHERE user_id = $1", [owner]);
  const assertDelivery = async () => {
    const receipts = await readReceipts(query, owner, ids, undefined, true);
    assert.deepEqual([...receipts.keys()], [f.ids[0]]);
    assert.deepEqual(receipts.get(f.ids[0]).map(({ messageId }) => messageId), ["target"]);
    const { rows } = await query(memoryReceiptSourcesSql("$2::text[]"), [owner, ids]);
    assert.deepEqual(rows.map(({ memory_id }) => memory_id), [f.ids[0]]);
    assert.deepEqual((await f.rawIds()).sort(), ["control", "target"]);
    assert.deepEqual(await f.service.read(f.scope, { type: "memory", id: markerId }), { status: "not_found" });
    await f.visibility(f.control);
  };
  await assertDelivery();
  await query("UPDATE core_memory_receipts SET forgotten_at = NULL WHERE user_id = $1 AND memory_id = $2", [owner, markerId]);
  await assertDelivery();
});

test("a standalone fact denies the source even when only the outbox still has the text", migrationDbTest, async t => {
  const f = await fixture(t, { outboxOnly: true });
  const outbox = async () => (await f.pool.query("SELECT raw_request FROM capture_events WHERE user_id = $1", [f.scope.owner])).rows;
  const before = await outbox();
  assert.ok(JSON.stringify(before).includes(sentence));
  await f.recordText(sentence, "forget");
  assert.deepEqual(await outbox(), before);
  assert.deepEqual((await f.markers()).map(({ message_id }) => message_id), ["target"]);
  await f.visibility(f.control);
});

test("forget scans the quoted turn before proven-session erasure", migrationDbTest, async t => {
  const f = await fixture(t, { sessionLineage: true });
  await f.forget(f.ids[0]);
  assert.deepEqual(f.actions, ["purge", "erase"]);
  assert.deepEqual(await f.rawIds(), []);
  assert.deepEqual((await f.markers()).map(({ message_id }) => message_id), ["target"]);
  await f.visibility(f.control);
});
