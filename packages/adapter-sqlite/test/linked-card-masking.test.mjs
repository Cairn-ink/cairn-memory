import assert from "node:assert/strict";
import { test } from "node:test";
import { runCase } from "@cairn-ink/conformance";
import * as assembly from "@cairn-ink/conformance/context-assembly";
import { linkedCardMaskingCases } from "../../conformance/test/linked-card-masking-cases.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

const factory = {
  name: "sqlite-linked-card-masking",
  async open({ capabilities }) {
    const file = scratch();
    try {
      const adapter = await openSqliteAdapter(file.path, { capabilities, now: () => 1, monotonicMs: () => 0 });
      return { adapter, nativeErrorMap: {}, busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "hashed",
        async close() {
          try { await adapter.close(); }
          finally { file.remove(); }
        } };
    } catch (error) {
      file.remove();
      throw error;
    }
  },
};

for (const candidate of linkedCardMaskingCases(assembly, {
  // SQLite withholds the card when a sentence receipt lacks proven lineage.
  servesUnmaskedAfterReceipt: false,
})) {
  test(candidate.id + " " + candidate.title, async () => {
    assert.equal(await runCase(factory, candidate), null);
  });
}
