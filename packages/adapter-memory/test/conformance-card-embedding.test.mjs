import assert from "node:assert/strict";
import test from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { DOCUMENT_CARD_EMBEDDING_CASES } from "@cairn-ink/conformance/document-card-embedding";
import { createMemoryAdapter } from "../src/index.mjs";

const factory = {
  name: "memory card embedding",
  async open({ capabilities }) {
    const adapter = createMemoryAdapter({ capabilities });
    return { adapter, harness: adapter.harness, embeddingDimensions: null, sessionRefs: "plain", async close() {} };
  },
};

for (const candidate of DOCUMENT_CARD_EMBEDDING_CASES) {
  test(`${candidate.id} ${candidate.title}`, async () => {
    assert.equal(await runCase(factory, candidate), null);
  });
}
