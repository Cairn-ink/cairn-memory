import assert from "node:assert/strict";
import { test } from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { CONTEXT_READ_CARD_REF_OMISSION_CASES } from "@cairn-ink/conformance/context-read-card-ref-omission";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

function factoryFor(getScope) {
  return {
    name: "sqlite-card-ref-omission",
    async open({ capabilities }) {
      const file = scratch();
      try {
        const adapter = await openSqliteAdapter(file.path, { capabilities, now: () => 1, monotonicMs: () => 0 });
        return { adapter, nativeErrorMap: {}, busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "hashed",
          harness: { seedFact: (_owner, fact) => seedFact(adapter, fact),
            hashSessionKey: (client, sessionId) => adapter.hashSessionKey(getScope(), client, sessionId) },
          async close() {
            try { await adapter.close(); }
            finally { file.remove(); }
          },
        };
      } catch (error) {
        file.remove();
        throw error;
      }
    },
  };
}

for (const candidate of CONTEXT_READ_CARD_REF_OMISSION_CASES) {
  test(`${candidate.id} ${candidate.title}`, async () => {
    let target;
    assert.equal(await runCase(factoryFor(() => target), { ...candidate, run(ctx) {
      target = ctx.scope(null);
      return candidate.run(ctx);
    } }), null);
  });
}
