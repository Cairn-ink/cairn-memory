import assert from "node:assert/strict";
import test from "node:test";
import { CoreError } from "../../core/src/index.mjs";
import { createPostgresQuantityLedgerStore } from "../src/index.mjs";
import { openRanking, readSet, selection } from "./hosted-ranking-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

const calls = ["findCandidates", "representation-v2-dated", "representation-v2", "memory-compact-v1", "context-compact-v2"];
const stages = ["settings", "observeIndex", "first pool", "second pool", "admission", "restore", "snapshotState", "evidence", "final fence"];
const isPool = sql => sql.includes("pgroonga_query_escape(");
const isEvidence = sql => sql.includes("kind = 'rawSpan'") && sql.includes("SELECT message_id FROM core_memory_receipts");
const isVisibility = sql => sql.includes("FROM memories WHERE user_id = $1") &&
  sql.includes("AND id = ANY($7::text[])");
const isOwnerRevision = sql => sql.startsWith("SELECT index_revision::text FROM core_owner_state");
const read = (service, operation, query, options) => {
  const input = { ...selection, query, semantic: false, deadlineMs: 5000 };
  return operation === "findCandidates" ? service.findCandidates(readSet, input, options) :
    service.readContext(readSet, { ...input, representation: operation, raw: false }, options);
};

test("hosted search rejects native timeouts in every read phase", migrationDbTest, async t => {
  let fault;
  let pools;
  let phase;
  let fences;
  const f = await openRanking(t, { async intercept(sql, values, execute) {
    if (sql.startsWith("SET LOCAL statement_timeout = '30s'")) {
      return execute("SET LOCAL statement_timeout = '10s'", []);
    }
    const stage = isPool(sql) ? (++pools === 1 ? "first pool" : "second pool") :
      phase === "snapshotState" && isOwnerRevision(sql) ? "snapshotState" :
      phase === "final fence" && isVisibility(sql) ? "final fence" :
      isEvidence(sql) ? "evidence" :
      pools > 0 && isVisibility(sql) && !phase ? "admission" :
      isOwnerRevision(sql) && !phase ? "observeIndex" :
      sql.includes("FROM pg_settings") ? "settings" :
      sql === "SET LOCAL statement_timeout = '10000ms'" ? "restore" : null;
    if (!fault || stage !== fault.stage || fault.hit) return execute();
    fault.hit = true;
    if (fault.controller) {
      const result = await execute();
      fault.controller.abort();
      return result;
    }
    try {
      if (fault.code === "abort") throw new DOMException("cancelled", "AbortError");
      if (fault.code === "signal timeout") throw new DOMException("cancelled", "TimeoutError");
      if (fault.code === "57014") {
        await execute("SET LOCAL statement_timeout = '25ms'", []);
        return await execute("SELECT pg_sleep(1)", []);
      }
      await execute("SET LOCAL lock_timeout = '25ms'", []);
      return await execute("SELECT * FROM held_lock", []);
    } catch (error) {
      fault.native = error.code;
      throw error;
    }
  } });
  await f.seedOwners();
  await f.insert("penguin navigation");
  await f.hideHigherMatches(await f.insert("egret navigation"), 256);
  await f.pool.query("CREATE TABLE held_lock (id integer)");

  const { contextRead, fence } = f.storage;
  const snapshot = contextRead.snapshotState;
  contextRead.snapshotState = async (...args) => {
    phase = "snapshotState";
    try { return await snapshot(...args); } finally { phase = undefined; }
  };
  const assertVisible = fence.assertVisible;
  fence.assertVisible = async (...args) => {
    phase = ++fences === fault?.finalFence ? "final fence" : "earlier fence";
    try { return await assertVisible(...args); } finally { phase = undefined; }
  };
  const service = f.service();
  const blocker = await f.pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE held_lock IN ACCESS EXCLUSIVE MODE");
    for (const code of ["57014", "55P03", "abort", "signal timeout"]) {
      const native = code === "57014" || code === "55P03";
      for (const stage of native ? stages : ["final fence"]) {
        for (const operation of calls) {
          if (operation === "findCandidates" && ["snapshotState", "evidence"].includes(stage)) continue;
          await t.test(`${code} at ${stage} in ${operation}`, async () => {
            // Ranked Find checks one fence. Assembly checks ranking, hydration, and delivery.
            pools = 0;
            fences = 0;
            fault = { code, stage, finalFence: operation === "findCandidates" ? 1 : 3 };
            const query = stage === "second pool" ? "egret" : "penguin";
            await assert.rejects(read(service, operation, query), error => {
              assert.ok(fault.hit, "the selected statement was reached");
              if (native) assert.equal(fault.native, code);
              assert.ok(error instanceof CoreError);
              assert.equal(error.code, "index_unavailable");
              if (error.diagnostics) assert.equal(error.diagnostics.coverage.status, "unavailable");
              assert.ok(!Object.hasOwn(error, "items") && !Object.hasOwn(error, "assembly"));
              return true;
            });
          });
        }
      }
    }
    // The same evidence snapshot retains the ordinary adapter error contract.
    for (const [code, expected] of [["57014", "statement_timeout"], ["55P03", "lock_timeout"]]) {
      const { items: [item] } = await read(service, "findCandidates", "penguin");
      fault = { code, stage: "snapshotState" };
      await assert.rejects(service.fetchEvidence(readSet, { refs: [item.ref], intent: "current" }), { code: expected });
      assert.equal(fault.native, code);
    }
    for (const operation of calls) {
      await t.test(`caller abort at final fence in ${operation}`, async () => {
        fences = 0;
        const controller = new AbortController();
        fault = { stage: "final fence", controller, finalFence: operation === "findCandidates" ? 1 : 3 };
        await assert.rejects(read(service, operation, "penguin", { signal: controller.signal }), { code: "index_unavailable" });
        assert.ok(fault.hit);
      });
    }
  } finally {
    fault = undefined;
    await blocker.query("ROLLBACK").finally(() => blocker.release());
  }
  const result = await read(service, "memory-compact-v1", "penguin");
  assert.deepEqual(result.assembly.items, [{ date: null, body: "penguin navigation" }]);
});

test("ordinary hosted assembly rejects a timeout while reading optional ledger evidence", migrationDbTest, async t => {
  let cancelled;
  const f = await openRanking(t, { async intercept(sql, values, execute) {
    if (!sql.includes("FROM core_quantity_ledger l JOIN memories m")) return execute();
    try {
      await execute("SET LOCAL statement_timeout = '25ms'", []);
      return await execute("SELECT pg_sleep(1)", []);
    } catch (error) {
      cancelled = error.code;
      throw error;
    }
  } });
  await f.seedOwners();
  await f.insert("total distance for penguin navigation");
  f.storage.quantityLedger = createPostgresQuantityLedgerStore();
  f.storage.capabilities = { ...f.storage.capabilities, quantityLedger: true };
  await assert.rejects(read(f.service(), "representation-v2", "total distance"), { code: "index_unavailable" });
  assert.equal(cancelled, "57014");
});

test("the shadow connection enforces its own statement budget when adapter timeout settings are acknowledged", migrationDbTest, async t => {
  let armed = false;
  let cancelled;
  let acknowledgements = 0;
  const f = await openRanking(t, { async intercept(sql, values, execute) {
    if (sql.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")) {
      const result = await execute();
      await execute("SET LOCAL statement_timeout = '1650ms'", []);
      await execute("SET LOCAL lock_timeout = '250ms'", []);
      return result;
    }
    if (/^SET LOCAL (?:statement|lock)_timeout/u.test(sql)) {
      if (/statement_timeout = '\d+ms'/u.test(sql)) acknowledgements++;
      return { command: "SET", rows: [] };
    }
    if (isPool(sql) || armed && isEvidence(sql)) {
      const { rows: [settings] } = await execute("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock", []);
      assert.deepEqual(settings, { statement: "1650ms", lock: "250ms" });
      if (armed && isEvidence(sql)) {
        try {
          return await execute("SELECT pg_sleep(3)", []);
        } catch (error) {
          cancelled = error.code;
          throw error;
        }
      }
    }
    return execute();
  } });
  await f.seedOwners();
  await f.insert("fulmar navigation");
  const service = f.service();
  const start = performance.now();
  const result = await read(service, "memory-compact-v1", "fulmar", { deadlineAtMs: start + 1000 });
  assert.deepEqual(result.assembly.items, [{ date: null, body: "fulmar navigation" }]);
  assert.ok(performance.now() < start + 1000);
  assert.ok(acknowledgements > 0);
  armed = true;
  await assert.rejects(read(service, "memory-compact-v1", "fulmar"), { code: "index_unavailable" });
  assert.equal(cancelled, "57014");
});
