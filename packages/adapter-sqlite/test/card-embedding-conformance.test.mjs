import assert from "node:assert/strict";
import test from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { DOCUMENT_CARD_EMBEDDING_CASES } from "@cairn-ink/conformance/document-card-embedding";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch } from "./storage-fixtures.mjs";

const factory = getScope => ({
  name: "sqlite card embedding",
  async open({ capabilities }) {
    const { path, remove } = scratch();
    try {
      const adapter = await openSqliteAdapter(path, { capabilities, monotonicMs: () => 0 });
      return { adapter, embeddingDimensions: null, sessionRefs: "hashed",
        harness: {
          hashSessionKey: (client, sessionId) => adapter.hashSessionKey(getScope(), client, sessionId),
        },
        async close() {
          try { await adapter.close(); }
          finally { remove(); }
        },
      };
    } catch (error) {
      remove();
      throw error;
    }
  },
});

for (const candidate of DOCUMENT_CARD_EMBEDDING_CASES) {
  test(`${candidate.id} ${candidate.title}`, async () => {
    let scope;
    assert.equal(await runCase(factory(() => scope), { ...candidate, run(ctx) {
      scope = ctx.scope(null);
      return candidate.run(ctx);
    } }), null);
  });
}
