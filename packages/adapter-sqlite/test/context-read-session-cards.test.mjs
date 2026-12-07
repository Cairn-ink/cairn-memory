import assert from "node:assert/strict";
import { test } from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { CONTEXT_READ_SESSION_CARDS_CASES } from "@cairn-ink/conformance/context-read-session-cards";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

function factoryFor() {
  return {
    name: "sqlite-session-cards",
    async open({ capabilities }) {
      const file = scratch();
      try {
        const adapter = await openSqliteAdapter(file.path, { capabilities, now: () => 1, monotonicMs: () => 0 });
        return { adapter, nativeErrorMap: {}, busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "hashed",
          harness: { seedFact: (_owner, fact) => seedFact(adapter, fact) },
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

for (const candidate of CONTEXT_READ_SESSION_CARDS_CASES) {
  test(`${candidate.id} ${candidate.title}`, async () => {
    assert.equal(await runCase(factoryFor(), candidate), null);
  });
}
