import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities, userFingerprintKey } from "@cairn-ink/core";
import { forgottenSourceFixture } from "../../conformance/test/forgotten-source-memories.mjs";
import {
  createPostgresCapturePorts, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresTopicStore, createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS,
} from "../src/index.mjs";
import { memoryReceiptSourcesSql, readReceipts } from "../src/memory-rows.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const sentence = "The archive documents are kept in a wooden cabinet.";

async function fixture(t, { sessionLineage = false, outboxOnly = false, keyed = false } = {}) {
  const { pool, source } = await migrationDatabase(t);
  const uow = createPostgresUnitOfWork(source);
  const actions = [];
  const f = await forgottenSourceFixture(async (_t, owner) => {
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
      VALUES ($1, true, true)`, [owner]);
    const secret = randomBytes(32);
    const hashSessionKey = (client, sessionId) => createHmac("sha256", secret)
      .update(JSON.stringify([client, sessionId])).digest("hex");
    const key = keyed ? await userFingerprintKey(randomUUID(), owner, HOSTED_FINGERPRINT_LABELS) : null;
    const readOptions = { hashSessionKey, fingerprintKeys: async () => key ? [key] : [] };
    const rawOptions = { ...readOptions, lineageSecret: randomUUID() };
    const ports = createPostgresRawPorts({ ...rawOptions, fingerprintKeys: async owner =>
      (await rawOptions.fingerprintKeys(owner)).map(key => ({ key, pipeline: "core" })) });
    return {
      dimensions: 1536,
      storage: {
        name: "postgres",
        capabilities: capabilities({
          embeddingRequiredOnInsert: true, nearDuplicate: false, vectorSuppression: true, semanticRetrieval: true,
          rawArchive: true, rawWindowHide: true, rawSpans: true, sessionLineage, fingerprintKey: keyed,
        }),
        uow,
        suppressions: createPostgresSuppressionStore({ ...readOptions, sessionRefs: "plain", vectorSuppression: true }),
        keys: { userKey: async () => key },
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
  const denials = async () => (await pool.query(`SELECT core_namespace, created_at::text, client, session_id, message_id
    FROM public.core_forgotten_sources WHERE user_id = $1 ORDER BY client, session_id, message_id`, [f.scope.owner])).rows;
  return { ...f, pool, uow, denials, actions };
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
  const f = await fixture(t, { outboxOnly: true });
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
  await f.forget(saved.item.id);
  const { rows: [fact] } = await f.pool.query(`SELECT mode, key_id FROM core_suppression_facts
    WHERE user_id = $1 AND kind = 'text' AND origin = 'forget'`, [f.scope.owner]);
  assert.equal(fact.mode, "full");
  assert.ok(fact.key_id);
  assert.deepEqual((await f.rawIds()).sort(), ["control", "target"]);
  assert.deepEqual(await f.denials(), []);
  await f.visibility(f.ids);
});
