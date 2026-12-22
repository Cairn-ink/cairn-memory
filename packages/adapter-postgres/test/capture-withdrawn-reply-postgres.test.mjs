import assert from "node:assert/strict";
import { attachReceipts } from "../src/memory-rows.mjs";
import test from "node:test";
import { aliasTodo, checkAlias, checkLegacy, legacyCuts } from "../../core/test/helpers/capture-withdrawn-reply.mjs";
import { runOperation } from "../src/uow.mjs";
import { checkFinishRace, finishCases, checkMissingEvidence, checkWithdrawal } from "../../core/test/helpers/capture-withdrawn-reply.mjs";
import { createPostgresUnitOfWork } from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("PostgreSQL withdrawal during extraction", { ...migrationDbTest, timeout: 120_000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  await t.test("PostgreSQL public save with a receipt without source evidence is suppressed", async () => {
    const { storage, owner } = await raceFixture(pool, createPostgresUnitOfWork(source));
    await checkMissingEvidence(storage, owner);
  });
  for (const scenario of [...finishCases, "waiting for owner lock"]) {
    await t.test("finish / " + scenario, async () => {
      const { storage, owner } = await raceFixture(pool, createPostgresUnitOfWork(source));
      const stored = async () => (await pool.query("SELECT text FROM memories WHERE user_id = $1", [owner])).rows;
      // Take only OWNER_LOCK so finish can acquire PAUSE_LOCK first. Wait
      // for a real advisory-lock waiter before committing the forget fact.
      let waiter, checked = false;
      async function contend(write, finish) {
        let pending;
        try {
          await storage.uow.run(owner, { pauseLock: false }, async tx => {
            const { rows: [row] } = await runOperation(tx, query =>
              query("SELECT pg_backend_pid() AS pid, current_setting('transaction_isolation') AS isolation"));
            assert.equal(row.isolation, "read committed");
            assert.ok((await write(tx)).created);
            pending = finish();
            pending.catch(() => {});
            const deadline = performance.now() + 3000;
            while (performance.now() < deadline) {
              const waiting = await pool.query(`SELECT pid FROM pg_locks
                WHERE locktype = 'advisory' AND NOT granted AND $1 = ANY(pg_blocking_pids(pid))`, [row.pid]);
              if (waiting.rowCount > 0) {
                waiter = waiting.rows[0].pid;
                return;
              }
              await new Promise(resolve => setTimeout(resolve, 10));
            }
            assert.fail("finish never waited on the owner lock");
          });
        } catch (error) {
          await pending?.catch(() => {});
          throw error;
        }
        return pending;
      }
      if (scenario === "waiting for owner lock") {
        const observed = { ...storage, uow: { ...storage.uow, run(user, options, work) {
          return storage.uow.run(user, options, async tx => {
            if (waiter) {
              const { rows: [row] } = await runOperation(tx, query =>
                query("SELECT pg_backend_pid() AS pid, current_setting('transaction_isolation') AS isolation"));
              assert.equal(row.pid, waiter);
              assert.equal(row.isolation, "read committed");
              checked = true;
              waiter = undefined;
            }
            return work(tx);
          });
        } } };
        await checkFinishRace({ storage: observed, owner, stored, contend }, "unrelated");
        assert.ok(checked);
      }
      else await checkFinishRace({ storage, owner, stored }, scenario);
    });
  }
  for (const scenario of ["oracle", "reuse", ...legacyCuts]) {
    const alias = !legacyCuts.includes(scenario);
    await t.test(alias ? scenario : "legacy-postgres / " + scenario, alias ? { todo: aliasTodo } : {}, async () => {
      const { storage, owner } = await raceFixture(pool, createPostgresUnitOfWork(source));
      const stored = async () => (await pool.query("SELECT id, text FROM memories WHERE user_id = $1", [owner])).rows;
      const reopen = async () => ({ ...storage, uow: createPostgresUnitOfWork(source) });
      if (alias) return checkAlias({ storage, owner, stored, reopen }, scenario);
      async function attach(id, receipt) {
        assert.equal(await attachReceipts(pool.query.bind(pool), owner, id, [receipt]), true);
      }
      await checkLegacy({ storage, owner, stored, reopen, attach }, scenario);
    });
  }
  const cases = ["wrong", "correct", "no earlier Raw"].map(label => ({ label, timing: "reply" }));
  for (const timing of ["embedding", "commit", "Raw fallback"]) cases.push({ label: "no earlier Raw", timing });
  for (const alias of [false, true]) for (const { label, timing } of cases) {
    // Receipt-only Raw fallback: PostgreSQL clears the admitted slot, so the capture fails closed
    // (extraction_failed) with no Raw rows instead of the helper's done outcome. Not asserted here.
    if (timing === "Raw fallback" && !alias) continue;
    const shape = timing === "reply" ? `${alias ? "explicit save" : "ordinary"} / ${label}`
        : `${timing} / ${alias ? "alias" : "receipt only"}`;
    await t.test(shape, async () => {
      const { storage, owner } = await raceFixture(pool, createPostgresUnitOfWork(source));
      const reopen = async () => ({ ...storage, uow: createPostgresUnitOfWork(source) });
      const stored = async () => (await pool.query("SELECT id, text FROM memories WHERE user_id = $1", [owner])).rows;
      const claim = async () => {
        const { rows } = await pool.query(`SELECT status, core_failure_code, core_lease_token
          FROM capture_events WHERE user_id = $1 AND event_id = $2`, [owner, "pair"]);
        const [row] = rows;
        return { status: row.status === "pending" && row.core_lease_token === null && row.core_failure_code
          ? "failed" : row.status, code: row.core_failure_code };
      };
      async function attach(id, receipt) {
        assert.equal(await attachReceipts(pool.query.bind(pool), owner, id, [receipt]), true);
      }
      await checkWithdrawal({ storage, owner, reopen, stored, claim, attach }, label, alias, timing);
    });
  }
});
