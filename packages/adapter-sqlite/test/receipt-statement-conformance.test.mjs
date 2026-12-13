import assert from "node:assert/strict";
import { test } from "node:test";
import { RECEIPT_STATEMENT_CASES, runCase } from "@cairn-ink/conformance";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

const factory = {
  name: "sqlite",
  async open({ capabilities }) {
    const { path, remove } = scratch();
    let adapter;
    try {
      adapter = await openSqliteAdapter(path, { capabilities: { ...capabilities, supersession: true, conflictEdges: true } });
    } catch (error) {
      remove();
      throw error;
    }
    return {
      adapter, sessionRefs: "hashed", embeddingDimensions: null,
      nativeErrorMap: {}, busyNativeCodes: [],
      harness: { seedFact: (_owner, fact) => seedFact(adapter, fact) },
      async close() {
        try { await adapter.close(); }
        finally { remove(); }
      },
    };
  },
};

for (const testCase of RECEIPT_STATEMENT_CASES) {
  test(`sqlite ${testCase.id} ${testCase.title}`, async () => {
    assert.equal(await runCase(factory, testCase), null);
  });
}
