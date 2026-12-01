import test from "node:test";
import { CONTEXT_READ_COMPACT_V2_CASES, DOCUMENT_CARD_FOR_MEMORIES_CASES, runCase } from "@cairn-ink/conformance";
import { createMemoryAdapter } from "../src/index.mjs";

const factory = {
  name: "memory compact context",
  async open({ capabilities }) {
    const adapter = createMemoryAdapter({ capabilities });
    return { adapter, harness: adapter.harness, nativeErrorMap: adapter.nativeErrorMap, busyNativeCodes: [],
      embeddingDimensions: null, sessionRefs: "plain", async close() {} };
  },
};

for (const candidate of [...DOCUMENT_CARD_FOR_MEMORIES_CASES, ...CONTEXT_READ_COMPACT_V2_CASES]) {
  test(`${candidate.id} ${candidate.title}`, async t => {
    const reason = await runCase(factory, candidate);
    if (reason !== null) t.skip(reason);
  });
}
