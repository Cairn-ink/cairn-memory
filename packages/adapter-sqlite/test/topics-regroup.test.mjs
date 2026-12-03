import assert from "node:assert/strict";
import test from "node:test";
import { TOPIC_REGROUP_CASES, topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { regroupTopics } from "@cairn-ink/core";
import { openSqliteAdapter } from "../src/index.mjs";
import { createLocalProvider } from "../../../packaging/core-local/local-provider.mjs";
import tokenizer from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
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
    await run(topicRegroupFixture({ ...adapter, scope: { owner: "owner", namespace: null },
      regroup: regroupTopics, tokenizer: () => tokenizer.get_encoding("o200k_base") }));
  });
}

test("authorization during either outbound send cannot expose an erased title source", async t => {
  const { regroupTopics: regroup } = await import("../../core/src/index.mjs");
  const { createRegroupLocalProvider = createLocalProvider } = await import("../../../packaging/core-local/adapter-slot.mjs");
  const encoding = tokenizer.get_encoding("o200k_base");
  t.after(() => encoding.free());
  const countTokens = text => encoding.encode(text, [], []).length;

  for (const eraseOn of [1, 3]) {
    await t.test("authorization " + eraseOn, async t => {
      const { path, remove } = scratch();
      const adapter = await openSqliteAdapter(path, { capabilities: { placement: true, documentCards: true } });
      t.after(async () => {
        try { await adapter.close(); }
        finally { remove(); }
      });
      const scope = { owner: "owner", namespace: null };
      const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
      const title = "Title to withdraw";
      const { memoryId } = await store.topic(title);
      await store.topic("Other subject");
      const sends = [];
      let authorizations = 0;
      let erased = false;
      const { model } = createRegroupLocalProvider({ owner: scope.owner, key: "stub", countTokens,
        async authorize() {
          if (++authorizations === eraseOn) {
            await store.erase(memoryId);
            erased = true;
          }
        },
        async request(_url, { body }) {
          sends.push({ body, erased });
          return Response.json({ object: "response.input_tokens", input_tokens: countTokens(body) });
        },
      });
      const result = await regroup({ ...adapter, scope, model, gate: { async assertOpen() {} } });
      assert.equal(sends.some(send => send.erased && send.body.includes(title)), false);
      assert.equal(sends.length, eraseOn === 1 ? 0 : 1);
      assert.deepEqual(result, { status: "failed", mode: "full", error: { code: "topic_index_moved", retryable: true } });
      assert.deepEqual((await store.snapshot()).islands, []);
    });
  }
});
