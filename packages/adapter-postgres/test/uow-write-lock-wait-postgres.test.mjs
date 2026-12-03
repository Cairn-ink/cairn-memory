import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { capabilities, CoreError } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
  createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const options = { ...migrationDbTest, timeout: 35_000 };
const scope = { owner: "write-lock-wait-owner", namespace: null };
const origin = { kind: "mcp", client: null, sessionId: null };
const original = "Keep the brass compass in the workshop.";
const text = "Water the herb garden after dusk.";
const pauseLock = "SELECT pg_advisory_xact_lock(hashtextextended('cairn:memory-pause:' || $1, 0))";

async function fixture(t, onPauseLock) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return {
        ...connection,
        queryBatch: sql => connection.query(sql),
        query(sql, values) {
          const pending = connection.query(sql, values);
          if (sql === pauseLock) onPauseLock?.();
          return pending;
        },
      };
    },
  });
  const memories = createPostgresMemoryStore();
  const pause = createPostgresPauseStore();
  const storage = {
    name: "postgres", ...createPostgresMemoryReads(), memories, pause,
    suppressions: createPostgresSuppressionStore(),
    capabilities: capabilities({ embeddingRequiredOnInsert: true }),
  };
  const unused = () => assert.fail("Unexpected dependency call");
  function createService({ failAt, failureCode = "lock_timeout", ...overrides } = {}) {
    const entries = [];
    const service = createMemoryService({
      storage: { ...storage, ...overrides, uow: {
        async run(owner, options, callback) {
          if (options.readOnly) return uow.run(owner, options, callback);
          const attempt = entries.push(0) - 1;
          if (attempt === failAt) throw new CoreError(failureCode);
          return uow.run(owner, options, tx => {
            entries[attempt]++;
            return callback(tx);
          });
        },
      } },
      config: {}, model: null,
      embedder: { model: "fixture", dimensions: 1536, async embed(inputs) {
        return inputs.map(input => {
          const vector = new Float32Array(1536);
          vector[input.includes("compass") ? 0 : 1] = 1;
          return vector;
        });
      } },
      gate: { async assertOpen() {} }, tokens: { countTokens: unused },
      clock: { nowMs: Date.now, monotonicMs: unused,
        sha256Hex: value => createHash("sha256").update(value).digest("hex"), hmacHex: unused },
    });
    return { service, entries };
  }
  async function rows() {
    return (await pool.query("SELECT id, text FROM memories WHERE user_id = $1", [scope.owner])).rows;
  }
  return { createService, uow, memories, pause, rows };
}

test("same-owner save succeeds during an eight-second Postgres forget hold", options, async t => {
  let pauseAttempt;
  const { createService, memories, rows } = await fixture(t, () => pauseAttempt?.resolve());
  const { service, entries } = createService();
  const seeded = await createService().service.save(scope, original, origin);
  assert.equal(seeded.status, "saved");

  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const forgetter = createService({ memories: {
    ...memories,
    async erase(...args) {
      held.resolve();
      await release.promise;
      return memories.erase(...args);
    },
  } });
  const forgetting = forgetter.service.forget(scope, seeded.item.id, origin);
  const pending = [forgetting];
  let saving;
  try {
    await Promise.race([held.promise, forgetting]);
    pauseAttempt = Promise.withResolvers();
    const started = performance.now();
    saving = service.save(scope, text, origin).finally(() => {
      t.diagnostic(`save settled after ${Math.round(performance.now() - started)} ms`);
    });
    pending.push(saving);
    await Promise.race([pauseAttempt.promise, saving]);
    await delay(8_000);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    t.diagnostic(`save callback entries by attempt: ${JSON.stringify(entries)}`);
  }

  assert.equal((await forgetting).status, "forgotten");
  assert.deepEqual(forgetter.entries, [1]);
  const saved = await saving;
  assert.equal(saved.status, "saved");
  assert.deepEqual(entries, [0, 1, 1], "the first preflight times out, then preflight and commit enter once each");
  assert.deepEqual(await rows(), [{ id: saved.item.id, text }]);
});

test("a Postgres owner-lock hold exhausts three attempts and leaves no saved row", options, async t => {
  const { createService, uow, rows } = await fixture(t);
  const { service, entries } = createService();
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holding = uow.run(scope.owner, {}, async () => {
    held.resolve();
    await release.promise;
  });

  try {
    await Promise.race([held.promise, holding]);
    const started = performance.now();
    await assert.rejects(service.save(scope, text, origin), {
      name: "CoreError", message: "lock_timeout", code: "lock_timeout", retryable: true,
    });
    t.diagnostic(`save settled after ${Math.round(performance.now() - started)} ms with callback entries ${JSON.stringify(entries)}`);
    assert.deepEqual(entries, [0, 0, 0]);
  } finally {
    release.resolve();
    await holding;
  }
  assert.deepEqual(await rows(), []);
});

test("lock_timeout raised inside a write callback surfaces after one entry", options, async t => {
  const { createService, pause, rows } = await fixture(t);
  const { service, entries } = createService({ pause: {
    ...pause,
    async get() { throw new CoreError("lock_timeout"); },
  } });
  await assert.rejects(service.save(scope, text, origin), { code: "lock_timeout" });
  assert.deepEqual(entries, [1]);
  assert.deepEqual(await rows(), []);
});

test("a pre-callback statement_timeout surfaces on the first attempt", options, async t => {
  const { createService } = await fixture(t);
  const { service, entries } = createService({ failAt: 0, failureCode: "statement_timeout" });
  await assert.rejects(service.save(scope, text, origin), { code: "statement_timeout" });
  assert.deepEqual(entries, [0]);
});

test("save commit retries a pre-callback lock_timeout and inserts once", options, async t => {
  const { createService, rows } = await fixture(t);
  const { service, entries } = createService({ failAt: 1 });
  const saved = await service.save(scope, text, origin);
  assert.equal(saved.status, "saved");
  assert.deepEqual(entries, [1, 0, 1]);
  assert.deepEqual(await rows(), [{ id: saved.item.id, text }]);
});

for (const [stage, failAt, expectedEntries] of [
  ["preflight", 0, [0, 1, 1]],
  ["commit", 1, [1, 0, 1]],
]) {
  test(`correct ${stage} retries a pre-callback lock_timeout and keeps the memory ID`, options, async t => {
    const { createService, rows } = await fixture(t);
    const saved = await createService().service.save(scope, original, origin);
    assert.equal(saved.status, "saved");
    const { id, revision } = saved.item;
    const { service, entries } = createService({ failAt });
    const corrected = await service.correct(scope, id, revision, text, origin);
    assert.equal(corrected.status, "saved");
    assert.equal(corrected.item.id, id);
    assert.equal(corrected.item.revision, revision + 1);
    assert.deepEqual(entries, expectedEntries);
    assert.deepEqual(await rows(), [{ id, text }]);
  });
}

test("forget retries a pre-callback lock_timeout and enters once", options, async t => {
  const { createService, rows } = await fixture(t);
  const saved = await createService().service.save(scope, original, origin);
  assert.equal(saved.status, "saved");
  const { service, entries } = createService({ failAt: 0 });
  const forgotten = await service.forget(scope, saved.item.id, origin);
  assert.equal(forgotten.status, "forgotten");
  assert.deepEqual(entries, [0, 1]);
  assert.deepEqual(await rows(), []);
});
