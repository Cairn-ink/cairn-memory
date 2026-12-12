import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { capabilities, factIncarnationBody } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
  createPostgresSupersessionStore, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [scope.namespace] };
const web = { kind: "web", client: "fixture-client", sessionId: null };
const manual = { kind: "mcp", client: null, sessionId: null };
const sha256Hex = text => createHash("sha256").update(text).digest("hex");

async function windowedPair(t) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const uow = createPostgresUnitOfWork(source);
  const memories = createPostgresMemoryStore();
  const suppressions = createPostgresSuppressionStore();
  const reads = createPostgresMemoryReads();
  const unused = () => assert.fail("Unexpected model or key call");
  let now = 1_700_000_000_000;
  const api = createMemoryService({
    storage: {
      name: "postgres", uow, memories, suppressions, ...reads, ...createPostgresMemoryCandidates(),
      pause: createPostgresPauseStore(), supersession: createPostgresSupersessionStore(),
      capabilities: capabilities({ embeddingRequiredOnInsert: true, supersession: true }),
    },
    config: {},
    model: { model: "fixture", contextWindow: 2048, call: unused, countTokens: () => 1 },
    embedder: { model: "fixture", dimensions: 1536,
      embed: async texts => texts.map(() => Float32Array.of(1, ...Array(1535).fill(0))) },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    clock: { nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex, hmacHex: unused },
  });
  const previous = await api.save(scope, "The supply room closes at noon.", web, "fact");
  assert.equal(previous.status, "saved");
  now = 1_700_000_001_000;
  const replacement = await api.save(scope, "Access to the supply room ends at dusk.", manual, "fact",
    { relations: { replaces: { id: previous.item.id, expectedRevision: previous.item.revision } } });
  assert.equal(replacement.status, "saved");
  const fact = { owner: scope.owner, kind: "window", origin: "forget", actionId: "fixture-window", client: web.client,
    window: { startMs: 1_700_000_060_990, endMs: 1_700_000_061_010 } };
  await uow.run(scope.owner, { pauseLock: true }, tx => suppressions.writeFact(tx, fact, sha256Hex(factIncarnationBody(fact))));
  now = 1_700_000_061_000;

  const ref = { type: "memory", namespace: scope.namespace, id: previous.item.id };
  const visible = (...intent) => uow.run(scope.owner, { readOnly: true }, tx =>
    reads.fence.assertVisible(tx, selection, [ref], ...intent));
  const read = () => uow.run(scope.owner, { readOnly: true }, tx => memories.get(tx, scope, ref.id));
  async function snapshot() {
    const { rows: [state] } = await pool.query(`SELECT
      ARRAY(SELECT to_jsonb(m) FROM memories m ORDER BY id) AS memories,
      ARRAY(SELECT to_jsonb(s) FROM memory_supersessions s ORDER BY previous_memory_id) AS edges,
      (SELECT index_revision::integer FROM core_owner_state WHERE user_id = $1) AS index`, [scope.owner]);
    return state;
  }
  return { api, ref, replacement: replacement.item, read, snapshot, visible };
}

test("restore rolls back a receiptless predecessor whose update enters a forget window", migrationDbTest, async t => {
  const { api, ref, replacement, read, snapshot, visible } = await windowedPair(t);
  const before = await snapshot();
  const row = await read();
  assert.equal(row.historical, true);
  assert.equal(row.revision, 2);
  assert.equal(before.edges[0].replacement_memory_id, replacement.id);
  assert.deepEqual(await visible("read"), [ref]);

  assert.deepEqual(await api.restore(scope, ref.id, row.revision, web),
    { status: "not_found", indexRevision: before.index });
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await visible("read"), [ref]);
});

test("forget leaves a receiptless predecessor historical when its update enters a forget window", migrationDbTest, async t => {
  const { api, ref, replacement, read, snapshot, visible } = await windowedPair(t);
  const before = await read();
  assert.deepEqual(await visible("read"), [ref]);

  assert.equal((await api.forget(scope, replacement.id, manual)).status, "forgotten");
  const row = await read();
  assert.equal(row.historical, true);
  assert.equal(row.revision, before.revision + 2);
  assert.deepEqual((await snapshot()).edges, []);
  assert.deepEqual(await visible(), []);
  assert.deepEqual(await visible("read"), []);
});
