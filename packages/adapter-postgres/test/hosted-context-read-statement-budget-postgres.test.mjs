import assert from "node:assert/strict";
import test from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { CONTEXT_ASSEMBLY_CASES } from "@cairn-ink/conformance/context-assembly";
import { hostedConformanceAdapterClock, openRanking, selection } from "./hosted-ranking-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

test("T-CONTEXT-ASSEMBLY-3 tolerates slow Postgres statements during the first read", migrationDbTest, async t => {
  const candidate = CONTEXT_ASSEMBLY_CASES.find(({ id }) => id === "T-CONTEXT-ASSEMBLY-3");
  assert.ok(candidate);
  let firstReadSignal;
  let delayedStatements = 0;
  const factory = { name: "hosted personal context", async open({ capabilities }) {
    const f = await openRanking(t, {
      fingerprintKey: capabilities.fingerprintKey,
      monotonicMs: hostedConformanceAdapterClock(candidate.id),
      async intercept(sql, _values, execute) {
        if (firstReadSignal && !firstReadSignal.aborted && sql !== "ROLLBACK") {
          // This query uses the same connection and its current statement_timeout.
          await execute("SELECT pg_sleep(0.02)", []);
          delayedStatements++;
        }
        return execute();
      },
    });
    const { runContextRead } = f.storage.uow;
    f.storage.uow.runContextRead = (owner, signal, read) => {
      // The first read shares its signal across all of its read transactions.
      firstReadSignal ??= signal;
      return runContextRead(owner, signal, read);
    };
    return { adapter: f.storage, embeddingDimensions: 1536, sessionRefs: "plain", nativeErrorMap: {}, busyNativeCodes: [],
      harness: { seedOwners: f.seedOwners, seedFact: f.seedFact }, async close() {} };
  } };
  assert.equal(await runCase(factory, { ...candidate, async run(ctx) {
    await ctx.harness.seedOwners(ctx.owner, ctx.otherOwner);
    const scope = ctx.scope(null);
    const observed = await ctx.adapter.uow.run(scope.owner, { readOnly: true }, tx =>
      ctx.adapter.contextRead.observeIndex(tx, { ...scope, namespaces: [null], accessGenerations: [1] }, selection));
    assert.equal(observed.ready, true);
    await candidate.run({ ...ctx, scope: () => scope });
  } }), null);
  assert.ok(delayedStatements > 0, "the first read executed the server-side delays");
});
