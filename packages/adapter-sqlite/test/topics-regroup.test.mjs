import test from "node:test";
import { TOPIC_REGROUP_CASES, topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { regroupTopics } from "@cairn-ink/core";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const { title, run } of TOPIC_REGROUP_CASES) {
  test(title, async t => {
    const { path, remove } = scratch();
    let adapter;
    t.after(async () => {
      try { await adapter?.close(); }
      finally { remove(); }
    });
    adapter = await openSqliteAdapter(path, { capabilities: { placement: true, documentCards: true } });
    await run(topicRegroupFixture({ ...adapter, scope: { owner: "owner", namespace: null }, regroup: regroupTopics }));
  });
}
