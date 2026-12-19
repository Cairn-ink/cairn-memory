import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const work = globalThis[Symbol.for("test.citation.work")] = { candidates: 0 };
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url.endsWith("/adapter-postgres/src/delivery-sources.mjs")) {
      const input = Buffer.from(loaded.source).toString();
      const anchor = "const masks = visibility.sourceMasks(owner);";
      assert.ok(input.includes(anchor));
      return { ...loaded, source: input.replace(anchor,
        'globalThis[Symbol.for("test.citation.work")].candidates += checked.length; ' + anchor) };
    }
    if (!url.endsWith("/adapter-postgres/src/memory-candidates.mjs")) return loaded;
    const input = Buffer.from(loaded.source).toString();
    assert.ok(input.includes("const MAX_COVERAGE_DENIAL_CHECKS = 1000;"));
    return { ...loaded, source: input.replace("const MAX_COVERAGE_DENIAL_CHECKS = 1000;",
      "const MAX_COVERAGE_DENIAL_CHECKS = 8;").replace("const BATCH_SIZE = 128;", "const BATCH_SIZE = 4;") };
  },
});
const { fixture, migrationDbTest } = await import("./masked-fixture.mjs").finally(() => hook.deregister());
const { prefix } = await import("../../core/test/helpers/masked-prefix.mjs");

test("bounded candidate work never promotes an unchecked citation", migrationDbTest, async t => {
  const setup = await fixture(t, "prefix");
  const { storage } = setup;
  const { read, selection, vector } = await prefix(setup, 16);
  await t.test("lexical prefix", async () => {
    work.candidates = 0;
    const result = await read(tx => storage.lexical.lexical(tx, selection, "notebook", 1));
    assert.deepEqual(result.rows, []);
    assert.equal(result.coverage.complete, false);
    assert.equal(work.candidates, 8);
  });
  await t.test("vector coverage", async () => {
    work.candidates = 0;
    const result = await read(tx => storage.vector.vector(tx, selection, vector, "fixture", 1));
    assert.equal(result.coverage.complete, false);
    assert.deepEqual(result.coverage, { eligible: 0, embedded: 0, complete: false });
    assert.ok(work.candidates <= 8);
    assert.equal(work.candidates, 0, "an over-budget corpus needs no per-source work");
    assert.deepEqual(result.rows, []);
  });
});
