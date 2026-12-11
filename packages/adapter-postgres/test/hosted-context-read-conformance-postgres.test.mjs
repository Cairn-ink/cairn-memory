import assert from "node:assert/strict";
import test from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { CONTEXT_READ_CASES } from "@cairn-ink/conformance/context-read";
import { CONTEXT_ASSEMBLY_CASES } from "@cairn-ink/conformance/context-assembly";
import { CONTEXT_READ_SEMANTIC_CASES } from "@cairn-ink/conformance/context-read-semantic";
import { hostedConformanceAdapterClock, openRanking, selection } from "./hosted-ranking-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

const applicable = new Set([
  "T-CONTEXT-READ-3", "T-CONTEXT-READ-4", "T-CONTEXT-ASSEMBLY-3",
  "T-CONTEXT-SEMANTIC-3", "T-CONTEXT-SEMANTIC-4", "T-CONTEXT-SEMANTIC-5",
  "T-CONTEXT-SEMANTIC-6", "T-CONTEXT-SEMANTIC-7", "T-CONTEXT-SEMANTIC-8",
]);

for (const candidate of [...CONTEXT_READ_CASES, ...CONTEXT_ASSEMBLY_CASES, ...CONTEXT_READ_SEMANTIC_CASES]) {
  if (!applicable.has(candidate.id)) continue;
  test(`${candidate.id} ${candidate.title}`, migrationDbTest, async t => {
    const factory = { name: "hosted personal context", async open({ capabilities }) {
      // The kit clock starts at zero; the adapter clock leaves each bounded statement a real time budget.
      const f = await openRanking(t, {
        fingerprintKey: capabilities.fingerprintKey,
        monotonicMs: hostedConformanceAdapterClock(candidate.id),
      });
      return { adapter: f.storage, embeddingDimensions: 1536, sessionRefs: "plain", nativeErrorMap: {}, busyNativeCodes: [],
        harness: { seedOwners: f.seedOwners, seedFact: f.seedFact }, async close() {} };
    } };
    assert.equal(await runCase(factory, { ...candidate, async run(ctx) {
      await ctx.harness.seedOwners(ctx.owner, ctx.otherOwner);
      const scope = ctx.scope(null);
      // Qualify the hosted publication in the valid read set before running the kit.
      const observed = await ctx.adapter.uow.run(scope.owner, { readOnly: true }, tx =>
        ctx.adapter.contextRead.observeIndex(tx, { ...scope, namespaces: [null], accessGenerations: [1] }, selection));
      assert.equal(observed.ready, true);
      await candidate.run({ ...ctx, scope: () => scope });
    } }), null);
  });
}
