import tokenizer from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import assert from "node:assert/strict";
import test from "node:test";
import { TOPIC_REGROUP_CASES, topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { regroupTopics } from "@cairn-ink/core";
import { createMemoryAdapter } from "../src/index.mjs";

function fixture() {
  let nextId = 0;
  const adapter = createMemoryAdapter({ capabilities: { placement: true, documentCards: true }, newId: () => "fixture-" + ++nextId });
  return topicRegroupFixture({ ...adapter, scope: { owner: "owner", namespace: null },
    regroup: regroupTopics, tokenizer: () => tokenizer.get_encoding("o200k_base") });
}

for (const { title, run } of TOPIC_REGROUP_CASES) test(title, () => run(fixture()));

test("120 synthetic topics converge in one call and two more ticks preserve the map", async t => {
  const store = fixture();
  for (let i = 0; i < 120; i++) await store.topic("Fixture topic " + i);
  const other = snapshot => snapshot.topics.filter(({ parentIds }) => parentIds.length === 0).length;
  const before = await store.snapshot();
  const result = await store.run(({ topics }) => ({ islands: Array.from({ length: 8 }, (_, index) => {
    const topicIds = topics.filter((_, position) => position % 8 === index).map(({ id }) => id);
    return { keepId: null, title: "Fixture island " + index, topicIds, nameFrom: topicIds.slice(0, 2) };
  }) }));
  assert.equal(result.status, "applied");
  const grouped = await store.snapshot();
  assert.deepEqual([other(before), other(grouped), before.islands.length, grouped.islands.length], [120, 0, 0, 8]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await store.run(() => null), { status: "idle", mode: "idle" });
    assert.deepEqual(await store.snapshot(), grouped);
  }
  assert.equal(store.calls(), 1);
  t.diagnostic(JSON.stringify({ topics: 120, otherBefore: other(before), otherAfter: other(grouped),
    islandsBefore: before.islands.length, islandsAfter: grouped.islands.length, stableTicks: 2, modelCalls: store.calls() }));
});
