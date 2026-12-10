import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { judgeWithheldReceipt, RECEIPT_ROLE_CASES, RECEIPT_ROLE_READ_PATH_CASES } from "@cairn-ink/conformance/receipt-role";
import { capabilities } from "../../core/src/index.mjs";
import {
  createPostgresCapturePorts, createPostgresConflictEdgeStore, createPostgresMemoryCandidates,
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresRawCorrectionStore, createPostgresRawPorts,
  createPostgresSupersessionStore,
} from "../src/index.mjs";
import { hostedContextReadFactory } from "./hosted-context-read-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

async function runPostgresCase(t, testCase) {
  const base = hostedContextReadFactory(t);
  const factory = {
    ...base,
    async open({ capabilities: requested }) {
      const opened = await base.open({ capabilities: requested });
      const options = { allowNonNullNamespace: true, lineageSecret: randomUUID() };
      return {
        ...opened,
        adapter: {
          ...opened.adapter,
          capabilities: capabilities({ ...opened.adapter.capabilities, ...requested, contextRawRead: false,
            embeddingRequiredOnInsert: true, supersession: true, conflictEdges: true }),
          ...createPostgresMemoryReads(options),
          capture: createPostgresCapturePorts(options),
          conflicts: createPostgresConflictEdgeStore(options),
          memories: createPostgresMemoryStore(options),
          supersession: createPostgresSupersessionStore(options),
          raw: createPostgresRawPorts(options).raw,
          ...(requested.rawCorrections && { rawCorrections: createPostgresRawCorrectionStore(options) }),
          ...(requested.semanticRetrieval && { vector: createPostgresMemoryCandidates(options).vector }),
        },
      };
    },
  };
  assert.equal(await runCase(factory, {
    ...testCase,
    async run(ctx) {
      await ctx.harness.seedOwners(ctx.owner, ctx.otherOwner);
      return testCase.run(ctx);
    },
  }), null);
}

const hostedReadPathCases = RECEIPT_ROLE_READ_PATH_CASES.filter(({ needs }) => !needs.includes("contextRawRead"));
for (const testCase of [...RECEIPT_ROLE_CASES, ...hostedReadPathCases]) {
  test(`postgres ${testCase.id} ${testCase.title}`, migrationDbTest, async t => runPostgresCase(t, testCase));
}

test("postgres judge cannot retire a predecessor using forgotten applied Raw", migrationDbTest, async t => {
  await runPostgresCase(t, {
    needs: ["rawArchive", "rawCorrections", "semanticRetrieval"],
    run: ctx => judgeWithheldReceipt(ctx, "corrected Raw"),
  });
});
