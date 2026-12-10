import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { runCase } from "@cairn-ink/conformance";
import { judgeWithheldReceipt, RECEIPT_ROLE_CASES, RECEIPT_ROLE_READ_PATH_CASES } from "@cairn-ink/conformance/receipt-role";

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

for (const testCase of [...RECEIPT_ROLE_CASES, ...RECEIPT_ROLE_READ_PATH_CASES]) {
  test(`memory ${testCase.id} ${testCase.title}`, async () => {
    assert.equal(await runCase(factory, testCase), null);
  });
}

test("memory judge cannot retire a predecessor using an address-only receipt", async () => {
  assert.equal(await runCase(factory, {
    needs: ["rawArchive", "contextRead", "contextRawRead", "semanticRetrieval"],
    run: ctx => judgeWithheldReceipt(ctx, "address-only"),
  }), null);
});
