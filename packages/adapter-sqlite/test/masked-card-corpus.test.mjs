import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

const fault = globalThis[Symbol.for("test.card.delivery")] = { enabled: false };
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/adapter-sqlite/src/masked-read.mjs")) return loaded;
    const anchor = ": token => read(content, token));";
    const input = Buffer.from(loaded.source).toString();
    assert.ok(input.includes(anchor));
    return { ...loaded, source: input.replace(anchor, `: token =>
      globalThis[Symbol.for("test.card.delivery")].enabled && evidence?.[0] === "delivery" &&
        content.includes("deck@example.org") ? Promise.resolve("unavailable") : read(content, token));`) };
  },
});
const { createSqliteAdapter } = await import("../src/adapter.mjs").finally(() => hook.deregister());
const { scratch } = await import("./storage-fixtures.mjs");
const { openStorage } = await import("../src/schema/open.mjs");
const { absent, clock, features, openService } = await import("../../core/test/helpers/masked-dependents.mjs");
const { corpus } = await import("../../core/test/helpers/masked-card-corpus.mjs");

async function setup(t, options) {
  const file = scratch();
  t.after(() => file.remove());
  const storage = createSqliteAdapter(await openStorage(file.path), { now: clock.nowMs,
    capabilities: { ...features, documentCardSearch: true } });
  t.after(() => storage.close());
  const scope = { owner: "cards", namespace: null };
  return { storage, scope, context: storage.contextRead, ...await corpus({ storage, scope }, options) };
}

test("card ranking, coverage and target probes retry delivery in every snapshot", async t => {
  const { read, selection, vector, context } = await setup(t, { miss: true, clean: false });
  t.after(() => { fault.enabled = false; });
  const target = { model: "fixture", dimensions: vector.length };
  async function probe(generation, enabled) {
    fault.enabled = enabled;
    const set = { ...selection, accessGenerations: [generation] };
    const ranked = await read(tx => context.cardVector(tx, set, vector, "fixture", 10, {}));
    const counts = await read(tx => context.cardVector(tx, set, vector, "fixture", 0, {}));
    const ready = await read(tx => context.cardVectorsStoredForTarget(tx, set, { target }));
    const any = await read(tx => context.cardVectorsStored(tx, set, { target }));
    return [ranked.rows.length, counts.coverage.eligible, ranked.coverage.embedded, ready, any];
  }
  const visible = [2, 2, 2, true, true], withheld = [0, 0, 0, false, false];
  assert.deepEqual([await probe(1, false), await probe(1, true), await probe(2, true), await probe(2, false)],
    [visible, withheld, withheld, visible]);
});

for (const miss of [false, true]) test("live card corpus and BM25, unrelated fact " + miss, async t => {
  const { storage, scope, context, read, selection, ids } = await setup(t, { miss });
  t.after(() => { fault.enabled = false; });
  const cards = { types: ["card"], intent: "current" };
  const observe = () => read(tx => context.observeIndex(tx, selection, cards));
  for (let i = 0; i < 12; i++) {
    await context.prepareLexical(selection, cards, {});
    const state = await observe();
    if (state.ready && !state.cardPending) break;
  }
  const words = () => read(tx => context.lexical(tx, selection, cards, "guide", 10, {}));
  const initial = await words();
  assert.equal(initial.rows.length, miss ? 4 : 2);
  fault.enabled = miss;
  const result = await words();
  absent(result, ids.slice(0, 2), "lexical");
  assert.equal(result.matched, 2);
  assert.deepEqual((await observe()).byType.card, { eligible: 2, indexed: 2 });
  const output = await openService(storage).findCandidates(selection, { ...cards, query: "guide", semantic: false });
  absent(output, ids.slice(0, 2), "public coverage");
  assert.equal(output.coverage.byType.card.eligible, 2);
  assert.equal(output.coverage.byType.card.indexed, 2);
  if (miss) {
    assert.notEqual(result.rows[0].score, initial.rows[0].score);
    fault.enabled = false;
    assert.deepEqual(await words(), initial);
    assert.deepEqual((await observe()).byType.card, { eligible: 4, indexed: 4 });
  }
});
