import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { capabilities, CoreError, userFingerprintKey } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawPorts,
  createPostgresSuppressionStore, createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const author = { kind: "mcp", client: null, sessionId: null };
const content = "The equipment locker contains a folding ladder.";
const control = "A kestrel flew over the orchard.";
const vector = Float32Array.of(1, ...Array(1535).fill(0));
const snapshotTables = [
  "raw_messages", "capture_events", "memories", "core_memory_receipts", "core_suppression_facts",
  "core_fact_digests", "core_forgotten_sources", "core_owner_state",
];

async function fixture(t, lookup, retainedText) {
  const { pool, source } = await migrationDatabase(t);
  const key = await userFingerprintKey("fixture-signing-seed", scope.owner, HOSTED_FINGERPRINT_LABELS);
  const options = { lineageSecret: "fixture-lineage", nearDuplicate: false };
  const { raw } = createPostgresRawPorts({ ...options, fingerprintKeys: () => [{ key, pipeline: "core" }] });
  const api = createMemoryService({
    storage: {
      name: "postgres", uow: createPostgresUnitOfWork(source), raw,
      suppressions: createPostgresSuppressionStore({ ...options, fingerprintKeys: owner => {
        assert.equal(owner, scope.owner);
        return lookup(key);
      } }),
      pause: createPostgresPauseStore(), keys: { userKey: async () => key },
      capabilities: capabilities({ rawArchive: true, fingerprintKey: true, embeddingRequiredOnInsert: true }),
      memories: createPostgresMemoryStore(options), ...createPostgresMemoryReads(options),
    },
    clock: { nowMs: () => 1234, monotonicMs: () => 1234,
      sha256Hex: value => createHash("sha256").update(value).digest("hex"),
      hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex") },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1,
      async call() { assert.fail("unexpected model call"); } },
    embedder: { model: "fixture", dimensions: vector.length, async embed(texts) { return texts.map(() => vector); } },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 }, config: { explicitWindowFence: { enabled: false } },
  });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, true)`, [scope.owner]);
  const saved = await api.save(scope, content, author);
  assert.equal(saved.status, "saved");
  if (retainedText !== undefined) {
    // Older rows can retain a spelling that the current save path redacts.
    await pool.query("UPDATE memories SET text = $2 WHERE user_id = $1 AND id = $3",
      [scope.owner, retainedText, saved.item.id]);
  }
  return {
    forget: () => api.forget(scope, saved.item.id, author),
    addRaw: (id, text) => pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
      VALUES ($1, $2, 'fixture', 'archive', $2, 'user', $3)`, [scope.owner, id, text]),
    async snapshot() {
      const columns = snapshotTables.map(table => `ARRAY(SELECT row_to_json(r)::text FROM ${table} r
        ORDER BY row_to_json(r)::text COLLATE "C") AS ${table}`);
      const { rows: [dump] } = await pool.query(`SELECT ${columns.join(", ")}`);
      return Buffer.from(JSON.stringify(dump));
    },
    async denials() {
      const { rows } = await pool.query("SELECT user_id, core_namespace, client, session_id, message_id FROM core_forgotten_sources");
      return rows;
    },
    async rawIds() {
      const { rows } = await pool.query("SELECT id FROM raw_messages ORDER BY id");
      return rows.map(({ id }) => id);
    },
    async digestAlgorithms() {
      const { rows } = await pool.query("SELECT DISTINCT alg FROM core_fact_digests");
      return rows.map(({ alg }) => alg);
    },
  };
}

function denial(messageId) {
  return {
    user_id: scope.owner, core_namespace: null, client: "fixture", session_id: "archive", message_id: messageId,
  };
}

test("Fingerprint unavailability remains non-retryable", () => {
  const { kind, retryable } = new CoreError("fingerprint_unavailable");
  assert.deepEqual({ kind, retryable }, { kind: "unavailable", retryable: false });
});

for (const [reason, fail] of [
  ["missing", () => []],
  ["lookup throws", () => { throw new Error("Fixture signer lookup failure"); }],
  ["lookup rejects", async () => { throw new Error("Fixture signer lookup failure"); }],
]) {
  test(`Postgres forget rolls back and can retry when the signer is unavailable (${reason})`, migrationDbTest, async t => {
    let ready = false;
    const f = await fixture(t, key => ready ? [key] : fail());
    await f.addRaw("match", content);
    await f.addRaw("control", control);
    const before = await f.snapshot();

    await assert.rejects(f.forget, error => {
      assert.ok(error instanceof CoreError);
      assert.equal(error.code, "forget_key_unavailable");
      assert.equal(error.kind, "retryable");
      assert.equal(error.retryable, true);
      return true;
    });
    assert.deepEqual(await f.snapshot(), before);

    ready = true;
    assert.equal((await f.forget()).status, "forgotten");
    assert.deepEqual(await f.rawIds(), ["control"]);
    assert.deepEqual(await f.denials(), [denial("match")]);
  });
}

test("Postgres forget keeps the denial for a Raw row beyond the verdict size cap", migrationDbTest, async t => {
  const f = await fixture(t, key => [key]);
  await f.addRaw("oversize", "x".repeat(20_001));
  await f.addRaw("control", control);

  assert.equal((await f.forget()).status, "forgotten");
  assert.deepEqual(await f.rawIds(), ["control", "oversize"]);
  assert.deepEqual(await f.denials(), [denial("oversize")]);
});

test("Postgres forget can retry a missing signer for a fact with only keyed digests", migrationDbTest, async t => {
  const retainedText = "The archived equipment note says password: fixture-value.";
  let ready = false;
  const f = await fixture(t, key => ready ? [key] : [], retainedText);
  await f.addRaw("match", retainedText);
  await f.addRaw("control", control);
  const before = await f.snapshot();

  await assert.rejects(f.forget, { code: "forget_key_unavailable", kind: "retryable", retryable: true });
  assert.deepEqual(await f.snapshot(), before);
  ready = true;
  assert.equal((await f.forget()).status, "forgotten");
  assert.deepEqual(await f.digestAlgorithms(), ["hmac"]);
  assert.deepEqual(await f.rawIds(), ["control"]);
  assert.deepEqual(await f.denials(), [denial("match")]);
});
