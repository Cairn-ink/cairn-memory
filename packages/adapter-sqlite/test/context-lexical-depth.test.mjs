import assert from "node:assert/strict";
import { test } from "node:test";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const owner = "rank-depth";
const namespaces = [null, "project\0east", "project\0楓樹"];
const set = { owner, namespaces, accessGenerations: [1, 1, 1] };
const source = { kind: "import", client: null, sessionId: null };
const depths = [1, 11, 12, 13, 23, 24, 25, 63, 64, 65, 95, 96, 97, 106, 107, 108, 214, 215];
const cmp = (x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y));

function order(a, b) {
  const x = a.ref.scope.namespace, y = b.ref.scope.namespace;
  const scope = x === y ? 0 : x === null ? -1 : y === null ? 1 : cmp(x, y);
  return b.score - a.score || scope || cmp(a.ref.type, b.ref.type) || cmp(a.ref.id, b.ref.id);
}

test("late rare hit displaces one of the tied results at each lexical depth", async t => {
  const file = scratch();
  t.after(file.remove);
  const store = await openSqliteAdapter(file.path, {
    capabilities: { contextRead: true, documentCards: true },
    now: () => 100, monotonicMs: () => 0,
  });
  try {
    await store.uow.run(owner, { pauseLock: true }, async tx => {
      for (let i = 0; i < 107; i++) {
        const scope = { owner, namespace: namespaces[i % namespaces.length] };
        const text = i < 106 ? "petrel" : "willow";
        const id = "depth-" + String(i).padStart(3, "0");
        await store.memories.insert(tx, scope, { text, textHash: "sha256:" + sha256(text),
          source, kind: "fact", origin: "explicit", confidence: 1, embedding: null }, [], i + 1);
        await store.documentCards.put(tx, scope, { id, scope, origin: "manual", title: "Field",
          body: text, contentHash: id, date: null, sourceMessage: null, sourceMemories: [],
          sentences: [], stale: [] });
      }
    });
    let checked = 0;
    for (const types of [["memory"], ["card"], ["memory", "card"]]) {
      const selection = { types, intent: "current" };
      await store.contextRead.prepareLexical(set, selection, {});
      await store.uow.run(owner, { readOnly: true }, async tx => {
        for (const query of ["petrel willow", "willow petrel"]) {
          const search = depth => store.contextRead.lexical(tx, set, selection, query, depth, {});
          const all = await search(Infinity);
          const ordered = all.rows.slice().sort(order);
          assert.equal(all.matched, 107 * types.length);
          assert.equal(ordered.length, all.matched);
          if (types.length === 1) {
            assert.ok(ordered[0].score > ordered[1].score);
            if (types[0] === "card") assert.equal(ordered[0].ref.id, "depth-106");
            for (const boundary of [12, 24, 64, 96]) {
              assert.equal(ordered[boundary - 1].score, ordered[boundary].score);
            }
          }
          for (const depth of depths) {
            const got = await search(depth);
            const expected = { rows: ordered.slice(0, depth), matched: all.matched };
            if (types.length === 2) {
              expected.memoryRows = all.memoryRows.slice().sort(order).slice(0, depth);
            }
            assert.deepEqual(got, expected, [types.join("+"), query, depth].join(" / "));
            checked++;
          }
        }
      });
    }
    assert.equal(checked, 108);
    t.diagnostic("108 bounded rank comparisons, 3 type sets, 2 term orders, 18 depths");
  } finally {
    await store.close();
  }
});

for (const depth of [2, 24]) {
  test(`exact lexical ties keep encounter order at depth ${depth}`, async t => {
    const file = scratch();
    t.after(file.remove);
    const store = await openSqliteAdapter(file.path, {
      capabilities: { contextRead: true, documentCards: true },
      now: () => 100, monotonicMs: () => 0,
    });
    // Distinct namespaces whose lone surrogates encode to the same UTF-8 bytes.
    const namespaces = ["project\0\ud800", "project\0\ud801"];
    const readSet = { owner, namespaces, accessGenerations: [1, 1] };
    const selection = { types: ["card"], intent: "current" };
    try {
      await store.uow.run(owner, { pauseLock: true }, async tx => {
        const put = (namespace, id, body) => {
          const scope = { owner, namespace };
          return store.documentCards.put(tx, scope, { id, scope, origin: "manual", title: "Field",
            body, contentHash: id, date: null, sourceMessage: null, sourceMemories: [],
            sentences: [], stale: [] });
        };
        for (const namespace of namespaces) await put(namespace, "same", "petrel");
        await put(namespaces[0], "rare", "willow");
        for (let i = 0; i < depth - 2; i++) await put(namespaces[0], "a" + i, "petrel");
      });
      await store.contextRead.prepareLexical(readSet, selection, {});
      await store.uow.run(owner, { readOnly: true }, async tx => {
        const search = limit => store.contextRead.lexical(tx, readSet, selection, "petrel willow", limit, {});
        const all = await search(Infinity);
        assert.equal(all.matched, depth + 1);
        assert.equal(all.rows[0].ref.id, "rare");
        assert.equal(all.rows[depth - 1].score, all.rows[depth].score);
        assert.deepEqual(await search(depth), { rows: all.rows.slice(0, depth), matched: all.matched });
      });
    } finally {
      await store.close();
    }
  });
}

test("exact lexical ties keep encounter order when every hit fits", async t => {
  const file = scratch();
  t.after(file.remove);
  const store = await openSqliteAdapter(file.path, {
    capabilities: { contextRead: true, documentCards: true },
    now: () => 100, monotonicMs: () => 0,
  });
  // Two equal hits followed by weaker ones reorder heap slots without truncation.
  const namespaces = ["project\0\ud800", "project\0\ud801"];
  const readSet = { owner, namespaces, accessGenerations: [1, 1] };
  const selection = { types: ["card"], intent: "current" };
  const weaker = ["petrel shore wind", "petrel shore wind tide", "petrel shore wind tide rock"];
  try {
    await store.uow.run(owner, { pauseLock: true }, async tx => {
      const put = (namespace, id, body) => {
        const scope = { owner, namespace };
        return store.documentCards.put(tx, scope, { id, scope, origin: "manual", title: "Field",
          body, contentHash: id, date: null, sourceMessage: null, sourceMemories: [],
          sentences: [], stale: [] });
      };
      for (const namespace of namespaces) await put(namespace, "same", "petrel");
      for (const [i, body] of weaker.entries()) await put(namespaces[1], "w" + i, body);
    });
    await store.contextRead.prepareLexical(readSet, selection, {});
    await store.uow.run(owner, { readOnly: true }, async tx => {
      const search = limit => store.contextRead.lexical(tx, readSet, selection, "petrel", limit, {});
      const all = await search(Infinity);
      assert.equal(all.matched, 5);
      assert.deepEqual(all.rows.slice(0, 2).map(({ ref }) => ref.id), ["same", "same"]);
      assert.equal(all.rows[0].score, all.rows[1].score);
      for (const depth of [3, 4, 5, 6]) {
        assert.deepEqual(await search(depth), { rows: all.rows.slice(0, depth), matched: all.matched }, `depth ${depth}`);
      }
    });
  } finally {
    await store.close();
  }
});
