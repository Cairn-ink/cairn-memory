import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { RECEIPT_ROLE_CASES } from "../../conformance/src/receipt-role-cases.mjs";
import { capabilities } from "../../core/src/index.mjs";
import {
  createPostgresCapturePorts, createPostgresConflictEdgeStore, createPostgresMemoryCandidates,
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresRawPorts, createPostgresSupersessionStore,
} from "../src/index.mjs";
import { hostedContextReadFactory } from "./hosted-context-read-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

for (const testCase of RECEIPT_ROLE_CASES) {
  test(`postgres ${testCase.id} ${testCase.title}`, migrationDbTest, async t => {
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
            capabilities: capabilities({ ...opened.adapter.capabilities, ...requested, embeddingRequiredOnInsert: true,
              supersession: true, conflictEdges: true }),
            ...createPostgresMemoryReads(options),
            capture: createPostgresCapturePorts(options),
            conflicts: createPostgresConflictEdgeStore(options),
            memories: createPostgresMemoryStore(options),
            supersession: createPostgresSupersessionStore(options),
            raw: createPostgresRawPorts(options).raw,
            ...(requested.semanticRetrieval && { vector: createPostgresMemoryCandidates(options).vector }),
          },
        };
      },
    };
    assert.equal(await runCase(factory, {
      ...testCase,
      async run(ctx) {
        await ctx.harness.seedOwners(ctx.owner, ctx.otherOwner);
        await testCase.run(ctx);
      },
    }), null);
  });
}
