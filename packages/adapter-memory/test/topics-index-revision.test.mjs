import assert from "node:assert/strict";
import test from "node:test";
import { TOPIC_INDEX_REVISION_CASES } from "@cairn-ink/conformance/topics-index-revision";
import { regroupTopics } from "@cairn-ink/core";
import { createMemoryAdapter } from "../src/index.mjs";
import { createTopicStore } from "../src/topics.mjs";

const scope = { owner: "owner", namespace: null };

for (const { title, run } of TOPIC_INDEX_REVISION_CASES) {
  test(`memory index revision: ${title}`, async () => {
    const adapter = createMemoryAdapter({ capabilities: { placement: true, documentCards: true } });
    await run({ ...adapter, scope, otherOwner: "other", regroup: regroupTopics,
      forget: memoryId => adapter.harness.seedFact(scope.owner,
        { ...scope, kind: "identity", origin: "forget", actionId: "index-revision-forget", memoryId }) });
  });
}

test("the memory adapter reads nothing but the revision", async () => {
  const read = [];
  const state = new Proxy({ indexRevision: 5 }, { get(target, key) {
    read.push(key);
    assert.equal(key, "indexRevision", "No topic, memory, card, or fact is read");
    return target[key];
  } });
  const port = { read: async (_tx, _scope, body) => body(() => state) };
  const store = createTopicStore(port, {}, () => "unused", () => 0, () => assert.fail("No visibility is evaluated"), {});
  assert.equal(await store.indexRevision({ owner: scope.owner, readOnly: true }, scope), 5);
  assert.deepEqual(read, ["indexRevision"]);
});
