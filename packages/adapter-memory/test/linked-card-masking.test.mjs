import assert from "node:assert/strict";
import { test } from "node:test";
import { runCase } from "@cairn-ink/conformance";
import * as assembly from "@cairn-ink/conformance/context-assembly";
import { linkedCardMaskingCases } from "../../conformance/test/linked-card-masking-cases.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const factory = {
  name: "memory-linked-card-masking",
  async open({ capabilities }) {
    const adapter = createMemoryAdapter({ capabilities });
    return { adapter, harness: adapter.harness, nativeErrorMap: adapter.nativeErrorMap,
      busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "plain", async close() {} };
  },
};

for (const candidate of linkedCardMaskingCases(assembly, {
  // Memory ignores an unproven sentence receipt on ordinary reads.
  servesUnmaskedAfterReceipt: true,
})) {
  test(candidate.id + " " + candidate.title, async () => {
    assert.equal(await runCase(factory, candidate), null);
  });
}
