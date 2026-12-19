import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const work = globalThis[Symbol.for("test.recent.work")] = { decoded: 0, prepared: 0 };
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/adapter-sqlite/src/retrieval.mjs") && !url.endsWith("/privacy/withholds.mjs")) return loaded;
    const input = Buffer.from(loaded.source).toString();
    const probe = 'globalThis[Symbol.for("test.recent.work")]';
    const source = input.replaceAll(/const entry = decodeEntry\((?:scope|target), record\);/g, match => match + probe + ".decoded++;")
      .replace("async function prepareMaskedTextRead(scope, textFacts, loadKeys, options) {", match => match + probe + ".prepared++;")
      .replace("const recentBudget = 1024;", "const recentBudget = 16;")
      .replace("const recentBatch = 128;", "const recentBatch = 4;");
    return { ...loaded, source };
  },
});
const { fixture } = await import("./storage-fixtures.mjs").finally(() => hook.deregister());
const { prefix } = await import("../../core/test/helpers/masked-prefix.mjs");
const { absent } = await import("../../core/test/helpers/masked-dependents.mjs");

for (const count of [16, 17]) test("bounded recent refill with " + count + " cited rows", async t => {
  const { adapter: storage, close } = await fixture();
  t.after(close);
  const scope = { owner: "recent", namespace: null };
  const { ids, read, selection } = await prefix({ storage, scope }, count);
  work.decoded = work.prepared = 0;
  const result = await read(tx => storage.recent.recent(tx, selection, { limit: 1, cursor: null }));
  assert.deepEqual(result.items.map(item => item.id), count === 16 ? [ids[0]] : []);
  assert.equal(work.decoded, 16);
  assert.equal(work.prepared, 1);
  if (count > 16) assert.equal(result.coverage.complete, false);
});

test("each recent row sharing a pending source must wait for its verdict", async t => {
  const { adapter: storage, close } = await fixture();
  t.after(close);
  const scope = { owner: "repeat", namespace: null };
  const { ids, read, selection } = await prefix({ storage, scope }, 4, true);
  const result = await read(tx => storage.recent.recent(tx, selection, { limit: 4, cursor: null }));
  assert.deepEqual(result.items.map(item => item.id), [ids[0]]);
  absent(result, [...ids.slice(1), "Notebook inventory 1", "Notebook inventory 2", "Notebook inventory 3"], "recent");
});
