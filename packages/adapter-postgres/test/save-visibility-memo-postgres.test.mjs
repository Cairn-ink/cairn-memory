import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { capabilities, coreDigest, factIncarnationBody } from "../../core/src/index.mjs";
import { withSaveVisibility } from "../../core/src/privacy/withholds.mjs";
import { withSaveVisibility as withSeparateCore } from "../../core/src/privacy/withholds.mjs?separate-core";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresConflictEdgeStore, createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
  createPostgresSuppressionStore, createPostgresUnitOfWork, query,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const postgresTest = { ...migrationDbTest, timeout: 60_000 };
const scope = { owner: "owner", namespace: null };
const text = "The workshop has a brass compass";
const unrelated = "The garden has a ceramic bench";
const origin = { kind: "mcp", client: null, sessionId: null };
const model = "fixture";
const vector = [1, ...Array(1535).fill(0)];
const far = [0, 1, ...Array(1534).fill(0)];
const hash = value => createHash("sha256").update(value).digest("hex");

async function fixture(t) {
  const { pool, source } = await migrationDatabase(t);
  const transactions = [];
  const relationFacts = [];
  let afterWrite;
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      const reads = [];
      return {
        ...connection,
        async query(sql, values) {
          if (sql.startsWith("WITH hits AS")) reads.push("core admission");
          if (sql.startsWith("WITH owner_state AS") && sql.includes("FROM suppressions")) {
            reads.push(sql.includes(" AS needs_digests") ? "memory visibility" : "legacy admission");
          }
          const result = await connection.query(sql, values);
          if (sql.startsWith("WITH edges AS")) {
            relationFacts.push(...result.rows.filter(row => row.kind === "fact").map(row => row.payload));
          }
          if (sql === "COMMIT" && reads.length) {
            transactions.push(reads);
            if (afterWrite && reads.includes("core admission")) {
              const insertFact = afterWrite;
              afterWrite = undefined;
              await insertFact();
            }
          }
          return result;
        },
      };
    },
  });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const suppressions = createPostgresSuppressionStore();
  const memories = createPostgresMemoryStore();
  const reads = createPostgresMemoryReads();
  let current;
  // Compose sequential service calls on one real transaction to exercise changes between reads.
  const joined = { run: (owner, options, body) => current ? body(current) : uow.run(owner, options, body) };
  const unused = () => assert.fail("Unexpected dependency call");
  const service = createMemoryService({
    storage: { name: "postgres", uow: joined, ...reads, memories, suppressions,
      conflicts: createPostgresConflictEdgeStore(), pause: createPostgresPauseStore(),
      capabilities: capabilities({ embeddingRequiredOnInsert: true, conflictEdges: true }) },
    config: {}, model: null,
    embedder: { model, dimensions: vector.length, async embed(inputs) {
      return inputs.map(() => new Float32Array(vector));
    } },
    gate: { async assertOpen() {} }, tokens: { countTokens: unused },
    clock: { nowMs: Date.now, monotonicMs: unused, sha256Hex: hash, hmacHex: unused },
  });
  async function inTransaction(body) {
    return uow.run(scope.owner, { pauseLock: true }, async tx => {
      current = tx;
      try {
        return await body(tx);
      } finally {
        current = undefined;
      }
    });
  }
  async function legacy(digest, tx, id = "legacy") {
    const sql = "INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding) VALUES ($1, $2, 'text', 'edit', $3, $4)";
    const values = [id, scope.owner, digest, JSON.stringify(far)];
    return tx ? query(tx, sql, values) : pool.query(sql, values);
  }
  async function core(tx, digest) {
    const fact = { ...scope, kind: "text", mode: "full", origin: "forget", actionId: "control",
      explicitSaveExemptAfterUs: "infinity", text: { digests: [digest], embedding: far } };
    return suppressions.writeFact(tx, fact, hash(factIncarnationBody(fact)));
  }
  return { uow, suppressions, service, transactions, relationFacts, inTransaction, legacy, core,
    afterCommit: callback => { afterWrite = callback; } };
}

test("save, forget and repeat save see a new fact in the same transaction", postgresTest, async t => {
  const f = await fixture(t);
  await f.legacy((await coreDigest(unrelated)).value);
  await f.inTransaction(async tx => {
    const saved = await f.service.save(scope, text, origin);
    assert.equal(saved.status, "saved");
    assert.equal((await f.service.forget(scope, saved.item.id, origin)).status, "forgotten");
    const { rows } = await query(tx, "SELECT kind FROM core_suppression_facts WHERE user_id = $1", [scope.owner]);
    assert.ok(rows.some(row => row.kind === "text"));
    assert.equal((await f.service.save(scope, text, origin)).status, "suppressed");
  });
});

test("same-ID changes and removals of legacy and Core facts change the next save verdict", postgresTest, async t => {
  const f = await fixture(t);
  const hit = (await coreDigest(text)).value;
  const miss = await coreDigest(unrelated);
  const save = () => f.service.save(scope, text, origin);
  await f.inTransaction(async tx => {
    await f.legacy(miss.value, tx);
    const { factId } = await f.core(tx, miss);
    assert.equal((await save()).status, "saved");

    await query(tx, "UPDATE suppressions SET text_hash = $1 WHERE id = 'legacy'", [hit]);
    assert.equal((await save()).status, "suppressed");
    await query(tx, "DELETE FROM suppressions WHERE id = 'legacy'");
    assert.equal((await save()).status, "duplicate");

    await query(tx, "UPDATE core_suppression_facts SET body = jsonb_set(body, '{text,embedding}', $2::jsonb) WHERE fact_id = $1",
      [factId, JSON.stringify(vector)]);
    assert.equal((await save()).status, "suppressed");
    await query(tx, "DELETE FROM core_suppression_facts WHERE fact_id = $1", [factId]);
    assert.equal((await save()).status, "duplicate");
  });
});

test("the write readers and the post-commit fence select independently", postgresTest, async t => {
  const f = await fixture(t);
  const miss = await coreDigest(unrelated);
  await f.legacy(miss.value);
  await f.uow.run(scope.owner, {}, tx => f.core(tx, miss));
  assert.equal((await f.service.save(scope, text, origin)).status, "saved");
  const hit = (await coreDigest(text)).value;
  f.afterCommit(() => f.legacy(hit, undefined, "newly-committed"));
  assert.equal((await f.service.save(scope, text, origin)).status, "suppressed");
  assert.deepEqual(f.transactions, [
    ["legacy admission", "core admission", "memory visibility"], ["memory visibility"],
    ["legacy admission", "core admission", "memory visibility", "memory visibility"], ["memory visibility"],
  ]);
});

test("a duplicate conflict hint reuses prepared facts in the endpoint read", postgresTest, async t => {
  const f = await fixture(t);
  const miss = await coreDigest(unrelated);
  await f.legacy(miss.value);
  const { factId } = await f.uow.run(scope.owner, {}, tx => f.core(tx, miss));
  const target = await f.service.save(scope, "The planter contains a small cactus", origin);
  assert.equal(target.status, "saved");
  const options = { relations: { contradicts: [{ id: target.item.id, expectedRevision: target.item.revision }] } };
  const save = () => f.service.save(scope, text, origin, "fact", options);
  assert.equal((await save()).status, "saved");
  const duplicate = await save();
  assert.equal(duplicate.status, "duplicate");
  assert.deepEqual(duplicate.relations, { replaced: null, contradicts: [target.item.id] });
  const [projection] = f.relationFacts.filter(row => row.fact_id === factId);
  assert.ok(projection, "the endpoint statement selected the Core fact");
  // Decoding freezes the original embedding. The endpoint's copy was only compared with the memoized projection.
  assert.equal(Object.isFrozen(projection.body.text.embedding), false);
});

test("a fresh retry and a rotated key get new prepared data", postgresTest, async t => {
  const f = await fixture(t);
  const digest = await coreDigest(text);
  await f.legacy(digest.value);
  const read = async tx => (await f.suppressions.snapshot(tx, scope, {})).passages[0];
  const rollback = new Error("retry");
  let first, rotated;
  await assert.rejects(f.uow.run(scope.owner, {}, async tx => {
    await withSaveVisibility({ id: "old" }, async tx => {
      first = await read(tx);
      assert.equal(await read(tx), first);
    })(tx);
    await withSeparateCore({ id: "new" }, async tx => {
      rotated = await read(tx);
      assert.notEqual(rotated, first);
      assert.equal(await read(tx), rotated);
      assert.equal(rotated.fact.text.digests[0].value, digest.value);
    })(tx);
    throw rollback;
  }), error => error === rollback);
  await f.uow.run(scope.owner, {}, withSaveVisibility({ id: "new" }, async tx => {
    const retry = await read(tx);
    assert.notEqual(retry, rotated);
    assert.deepEqual(retry, rotated);
  }));
  assert.equal((await f.service.save(scope, text, origin)).status, "suppressed");
});

test("an invalid fact repeatedly refuses admission and a repaired fact still blocks", postgresTest, async t => {
  const f = await fixture(t);
  const hit = (await coreDigest(text)).value;
  const miss = (await coreDigest(unrelated)).value;
  await f.inTransaction(async tx => {
    await f.legacy(miss, tx);
    const read = () => f.suppressions.snapshot(tx, scope, {});
    assert.equal((await read()).passages[0].fact.text.digests[0].value, miss);
    await query(tx, "UPDATE suppressions SET text_hash = 'invalid' WHERE id = 'legacy'");
    await assert.rejects(read, { code: "ineligible" });
    await assert.rejects(read, { code: "ineligible" });
    await query(tx, "UPDATE suppressions SET text_hash = $1 WHERE id = 'legacy'", [hit]);
    assert.equal((await f.service.save(scope, text, origin)).status, "suppressed");
  });
});
