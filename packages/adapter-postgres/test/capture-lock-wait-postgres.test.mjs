import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { capabilities } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresCapturePorts, createPostgresFingerprintKeyProvider, createPostgresMemoryReads,
  createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawPorts, createPostgresSuppressionStore,
  createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const options = { ...migrationDbTest, timeout: 90_000 };
const selection = { client: "client", sessionId: "session", eventId: "event" };
const content = "The herb garden gets watered after dusk.";
const message = { id: "message", role: "user", content, occurredAtMs: 42 };
const vector = new Float32Array(1536);
vector[0] = 1;
const lineageSecret = "capture lock fixture";
const ownerLock = "SELECT pg_advisory_xact_lock(hashtext('w3:' || $1))";

test("capture waits for the owner's Postgres write lock at each service phase", {
  ...options, concurrency: 5,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  const holder = createPostgresUnitOfWork(source);

  async function runCase(t, phase) {
    const owner = `capture-lock-${phase}`;
    const scope = { owner, namespace: null };
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
    let holding;
    let held = false;
    let attemptsWhileHeld = 0;
    const attempted = Promise.withResolvers();
    async function holdWrite() {
      const entered = Promise.withResolvers();
      holding = holder.run(owner, {}, async () => {
        held = true;
        entered.resolve();
        await attempted.promise;
        await delay(22_000);
        held = false;
      });
      await Promise.race([entered.promise, holding]);
    }

    const uow = createPostgresUnitOfWork({
      async connect() {
        const connection = await source.connect();
        return {
          ...connection,
          queryBatch: sql => connection.query(sql),
          query(sql, values) {
            const pending = connection.query(sql, values);
            if (held && sql === ownerLock) {
              attemptsWhileHeld++;
              attempted.resolve();
            }
            return pending;
          },
        };
      },
    });
    const tokens = { countTokens: () => 1 };
    let modelCalls = 0;
    const caller = phase === "cancelled final commit" ? new AbortController() : undefined;
    const callOptions = caller && { signal: caller.signal };
    let abortTimer;
    let abortedAt;
    const { raw } = createPostgresRawPorts({ lineageSecret });
    const service = createMemoryService({
      storage: {
        name: "postgres", uow, ...createPostgresMemoryReads(), memories: createPostgresMemoryStore(),
        pause: createPostgresPauseStore(), suppressions: createPostgresSuppressionStore({ lineageSecret }),
        keys: createPostgresFingerprintKeyProvider(), capture: createPostgresCapturePorts({ lineageSecret }), raw,
        capabilities: capabilities({ rawArchive: true, embeddingRequiredOnInsert: true }),
      },
      config: { deadlines: { extract: 18_000 } },
      clock: { nowMs: Date.now, monotonicMs: () => performance.now(),
        sha256Hex: value => createHash("sha256").update(value).digest("hex"),
        hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex") },
      tokens,
      gate: { async assertOpen(_owner, gatePhase) {
        if (phase === "pre-send" && gatePhase === "pre-send") await holdWrite();
      } },
      model: {
        model: "fixture", contextWindow: 40_000, ...tokens,
        async call() {
          modelCalls++;
          if (phase === "pre-embedding") await holdWrite();
          return { items: [{ content, kind: "fact", confidence: 0.9, sourceIndices: [0] }] };
        },
      },
      embedder: {
        model: "fixture", dimensions: vector.length,
        async embed(texts) {
          if (phase === "final commit" || caller) await holdWrite();
          if (caller) abortTimer = setTimeout(() => {
            abortedAt = performance.now();
            caller.abort();
          }, 8_000);
          return texts.map(() => vector);
        },
      },
    });

    try {
      if (phase === "admission") await holdWrite();
      assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages: [message] }, callOptions), { status: "accepted" });
      const done = await service.runCapture(scope, selection, callOptions);
      if (caller) {
        assert.deepEqual(done, { status: "failed", code: "model_cancelled" });
        assert.ok(held, "the caller received cancellation before the lock was released");
        const afterAbort = Math.round(performance.now() - abortedAt);
        assert.ok(afterAbort < 6_000, `capture returned ${afterAbort} ms after abort`);
        t.diagnostic(`capture returned ${afterAbort} ms after abort`);
        assert.ok(attemptsWhileHeld > 1, "cancellation interrupted a retry's lock wait");
        await holding;
        const { rows } = await pool.query(`
          SELECT (SELECT count(*)::int FROM capture_events WHERE user_id = $1 AND core_admitted) AS admissions,
                 (SELECT count(*)::int FROM raw_messages WHERE user_id = $1) AS raw,
                 (SELECT count(*)::int FROM memories WHERE user_id = $1) AS memories
        `, [owner]);
        assert.deepEqual(rows, [{ admissions: 1, raw: 0, memories: 0 }]);
        assert.equal(modelCalls, 1);
        return;
      }
      assert.equal(done.status, "done", done.code);
      assert.equal(modelCalls, 1);
      const [{ id }] = done.result.memories;
      assert.equal(done.result.memories.length, 1);
      const { rows } = await pool.query(`
        SELECT (SELECT count(*)::int FROM capture_events WHERE user_id = $1 AND core_admitted) AS admissions,
               (SELECT count(*)::int FROM raw_messages WHERE user_id = $1) AS raw,
               (SELECT count(*)::int FROM memories WHERE user_id = $1) AS memories,
               (SELECT count(*)::int FROM core_memory_receipts WHERE user_id = $1) AS receipts,
               (SELECT memory_id FROM core_memory_receipts WHERE user_id = $1 AND message_id = $2) AS "receiptMemory"
      `, [owner, message.id]);
      assert.deepEqual(rows, [{ admissions: 1, raw: 1, memories: 1, receipts: 1, receiptMemory: id }]);
      assert.ok(attemptsWhileHeld > 1, "capture retried while the same owner still held the lock");
    } finally {
      clearTimeout(abortTimer);
      attempted.resolve();
      await holding;
      t.diagnostic(`capture sent ${modelCalls} model call(s) and attempted ${attemptsWhileHeld} lock(s) during the hold`);
    }
  }

  await Promise.all(["admission", "pre-send", "pre-embedding", "final commit", "cancelled final commit"].map(phase =>
    t.test(`capture survives a write hold at ${phase}`, options, child => runCase(child, phase))));
});
