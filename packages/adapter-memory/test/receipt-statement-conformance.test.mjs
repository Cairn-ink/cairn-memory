import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { RECEIPT_STATEMENT_CASES, runCase } from "@cairn-ink/conformance";

const factory = {
  name: "memory",
  async open({ capabilities }) {
    const adapter = createMemoryAdapter({ capabilities: { ...capabilities, supersession: true, conflictEdges: true } });
    return {
      adapter, harness: adapter.harness, sessionRefs: "plain", embeddingDimensions: null,
      nativeErrorMap: adapter.nativeErrorMap, busyNativeCodes: [], async close() {},
    };
  },
};

for (const testCase of RECEIPT_STATEMENT_CASES) {
  test(`memory ${testCase.id} ${testCase.title}`, async () => {
    assert.equal(await runCase(factory, testCase), null);
  });
}
