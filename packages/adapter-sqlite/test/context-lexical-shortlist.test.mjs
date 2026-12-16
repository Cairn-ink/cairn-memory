import assert from "node:assert/strict";
import { test } from "node:test";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const compare = (x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y));

function order(a, b) {
  const left = a.ref.scope.namespace, right = b.ref.scope.namespace;
  const scope = left === right ? 0 : left === null ? -1 : right === null ? 1 : compare(left, right);
  return b.score - a.score || scope || compare(a.ref.type, b.ref.type) || compare(a.ref.id, b.ref.id);
}

test("bounded lexical search keeps canonical ties, revisions, scores and the full match count", async t => {
  const file = scratch();
  t.after(file.remove);
  const store = await openSqliteAdapter(file.path, { capabilities: { contextRead: true } });
  const owner = "rank";
  const namespaces = [null, "orchard", "楓樹"];
  const readSet = { owner, namespaces, accessGenerations: [1, 1, 1] };
  const selection = { types: ["memory"], intent: "current" };
  const source = { kind: "mcp", client: null, sessionId: null };
  try {
    await store.uow.run(owner, { pauseLock: true }, async tx => {
      for (let i = 0; i < 107; i++) {
        const scope = { owner, namespace: namespaces[i % namespaces.length] };
        const text = ["willow", i % 7 ? "orchard" : "willow", "word" + i].join(" ");
        await store.memories.insert(tx, scope, {
          text, textHash: "sha256:" + sha256(text), source,
          kind: "fact", origin: "explicit", confidence: 1, embedding: null,
        }, [], i + 1);
      }
    });
    await store.contextRead.prepareLexical(readSet, selection, {});
    await store.uow.run(owner, { readOnly: true }, async tx => {
      const search = (q, depth, options = {}) =>
        store.contextRead.lexical(tx, readSet, selection, q, depth, options);
      for (const [query, count] of [["willow", 107], ["orchard willow orchard", 107], ["word48", 1], ["mango", 0]]) {
        const all = await search(query, Infinity);
        assert.equal(all.rows.length, count);
        assert.equal(all.matched, count);
        const full = all.rows.slice().sort(order);
        if (count > 24) assert.equal(full[23].score, full[24].score);
        for (const depth of [0, 1, 2, 7, 23, 24, 25, 96, 107, 108]) {
          const result = await search(query, depth);
          assert.deepEqual(result, { ...all, rows: full.slice(0, depth) }, query + " at " + depth);
        }
      }
    });
    await assert.rejects(store.uow.run(owner, { readOnly: true }, tx =>
      store.contextRead.lexical(tx, readSet, selection, "willow", 24,
        { signal: AbortSignal.abort() })), { code: "index_unavailable" });
  } finally {
    await store.close();
  }
});
