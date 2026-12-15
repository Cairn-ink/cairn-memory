import { test } from "node:test";
import { maskedCardBatchBlameCases } from "@cairn-ink/conformance/topics-batch-blame";
import { memoryFixture, scope } from "./fixtures/delivery-visibility.mjs";

for (const [name, verify] of maskedCardBatchBlameCases) {
  test(name, async () => {
    const { adapter } = memoryFixture({ placement: true, documentCards: true });
    await verify({ ...adapter, scope, seedFact: fact => adapter.harness.seedFact(scope.owner, fact) });
  });
}
