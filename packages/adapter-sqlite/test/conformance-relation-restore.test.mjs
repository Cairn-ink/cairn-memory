import assert from "node:assert/strict";
import { test } from "node:test";
import { RELATION_RESTORE_CASES, runCase } from "@cairn-ink/conformance";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

const factory = {
  name: "sqlite",
  async open({ capabilities }) {
    const { path, remove } = scratch();
    let storage;
    try {
      storage = await openStorage(path);
      const adapter = createSqliteAdapter(storage, { capabilities });
      return {
        adapter,
        embeddingDimensions: null,
        sessionRefs: "hashed",
        harness: {
          seedFact(owner, fact) {
            assert.equal(owner, fact.owner);
            return seedFact(adapter, fact);
          },
        },
        async close() {
          try { await adapter.close(); }
          finally { remove(); }
        },
      };
    } catch (error) {
      try { await storage?.close(); }
      finally { remove(); }
      throw error;
    }
  },
};

for (const testCase of RELATION_RESTORE_CASES) {
  test(`sqlite ${testCase.id} ${testCase.title}`, async () => {
    assert.equal(await runCase(factory, testCase), null);
  });
}
