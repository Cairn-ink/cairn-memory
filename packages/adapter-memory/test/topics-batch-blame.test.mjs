import { test } from "node:test";
import { topicBatchBlameCases, topicBatchBlameScope as scope } from "@cairn-ink/conformance/topics-batch-blame";
import { createMemoryAdapter } from "../src/index.mjs";

for (const [name, verify] of topicBatchBlameCases) {
  test(name, async () => {
    const adapter = createMemoryAdapter({ capabilities: { placement: true, documentCards: true } });
    await verify({
      ...adapter, scope,
      async attempts(kind, id) {
        const [owner] = await adapter.harness.dump();
        const scoped = owner.topics.find(row => row.namespace === scope.namespace);
        const failures = kind === "card" ? scoped?.cardFailures : scoped?.failures;
        return new Map(failures).get(id)?.attempts ?? 0;
      },
    });
  });
}
