import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { createPostgresMemoryCandidates, createPostgresUnitOfWork, factSlot } from "../src/index.mjs";
import { VECTOR_FACTS } from "../src/memory-visibility.mjs";

const owner = "own-vectors-owner";
const scope = { owner, namespaces: [null] };
const axis = Float32Array.of(1, ...Array(1535).fill(0));

const range = (from, length) => Array.from({ length }, (_, i) => from + i);
const id = i => String(i).padStart(5, "0");

/** Answers like a table of `count` memories, the closest first. The first `forgotten` ones are forgotten by their id, and
 * the `hidden(i)` ones are near a forgotten text. */
async function find(count, { depth = 50, hidden, forgotten = 0, counted = count, options } = {}) {
  const pages = [];
  const settings = [];
  const compared = [];
  const bodies = [
    ...(hidden ? [{ kind: "text", namespace: null, origin: "forget", mode: "full", text: {
      digests: [{ alg: "sha256", keyId: null, pipeline: "core", redactionVersion: 1, value: "2".repeat(64) }],
      embedding: Array.from(axis),
    } }] : []),
    ...range(0, forgotten).map(i => ({ kind: "identity", namespace: null, origin: "forget", memoryId: id(i) })),
  ];
  const facts = bodies.map((body, i) => {
    const fact = { ...body, owner, actionId: `forget-${i}` };
    return { fact_id: `fact-${i}`, action_id: fact.actionId, epoch: "1", created_at_us: "0", body,
      kind: body.kind, origin: body.origin, mode: body.mode ?? null, slot: factSlot(fact),
      incarnation: createHash("sha256").update(factIncarnationBody(fact)).digest("hex") };
  });
  const uow = createPostgresUnitOfWork({
    async connect() {
      return {
        release() {},
        async query(sql, values) {
          const result = rows => ({ command: "SELECT", rows });
          if (sql.startsWith("WITH owner_state")) return result(facts);
          if (sql.includes("AS eligible")) return result([{ eligible: counted, embedded: counted }]);
          if (sql.includes("jsonb_to_recordset($7")) {
            return result(range(0, forgotten).map(i => ({ id: id(i), embedding_model: "test" })));
          }
          if (sql.includes("current_setting")) return result([{ enable_sort: "on" }]);
          if (sql.startsWith("SET LOCAL enable_sort")) settings.push(sql);
          if (sql.includes("vector_norm(embedding) = 0")) return result([]);
          if (sql.startsWith("WITH candidates")) {
            const size = values[8];
            const index = sql.includes("ORDER BY embedding <=> $8::vector LIMIT $9");
            assert.equal(sql.includes("ORDER BY (embedding <=> $8::vector) + 0 FETCH FIRST $9 ROWS WITH TIES"), !index);
            pages.push([index ? "index" : "own", size]);
            compared.push(sql.includes(VECTOR_FACTS) && /FROM vector_facts f/u.test(sql) && values.length === 10);
            // The distance of row i is i / 10,000, so the row after a distance is known without a search.
            const from = index ? values[9].length : values[9] === null ? 0 : Math.round(values[9] * 10_000) + 1;
            return result(Array.from({ length: Math.max(0, Math.min(size, count - from)) }, (_, k) => ({
              id: id(from + k), core_namespace: null, revision: 1, updated_us: "0",
              distance: (from + k) / 10_000, vector_hidden: hidden?.(from + k) ?? false, logical_hash: `sha256:${"1".repeat(64)}` })));
          }
          return { command: sql === "COMMIT" || sql === "DISCARD ALL" ? sql : "SET", rows: [] };
        },
      };
    },
  });
  const { rows, coverage } = await uow.run(owner, { readOnly: true },
    tx => createPostgresMemoryCandidates(options).vector.vector(tx, scope, axis, "test", depth));
  return { ids: rows.map(({ ref }) => Number(ref.id)), complete: coverage.complete, pages, settings, compared };
}

for (const [count, way] of [[1600, "own"], [1601, "own"], [5000, "own"], [5001, "index"]]) {
  test(`an owner with ${count} vectors is searched by ${way === "own" ? "its own rows" : "the shared index"}`, async () => {
    const found = await find(count);
    assert.deepEqual(found.ids, range(0, 50));
    assert.equal(found.complete, true);
    assert.deepEqual(found.pages, [[way, way === "own" ? 200 : 400]]);
    assert.equal(found.settings.length, way === "own" ? 0 : 2);
  });
}

test("the limit is an option, and a scope that eight pages cover never needs the index", async () => {
  assert.deepEqual((await find(1601, { options: { maxOwnVectors: 1600 } })).pages, [["index", 400]]);
  assert.deepEqual((await find(1600, { options: { maxOwnVectors: 0 } })).pages, [["own", 200]]);
});

test("the search goes on past thousands of hidden memories to the visible ones behind them", async () => {
  const found = await find(5000, { hidden: i => i < 4940 });
  assert.deepEqual(found.ids, range(4940, 50));
  assert.equal(found.complete, true);
  // One page of the usual size, and then seven of a seventh of all.
  assert.deepEqual(found.pages, [["own", 200], ...Array(7).fill(["own", 715])]);
});

test("memories forgotten by their id take up page places too", async () => {
  const found = await find(5000, { forgotten: 2500, hidden: i => i < 4960 });
  assert.deepEqual(found.ids, range(4960, 40));
  assert.equal(found.complete, true);
  assert.deepEqual(found.pages, [["own", 200], ...Array(7).fill(["own", 715])]);
});

for (const [count, forgotten, depth] of [[900, 540, 6], [4000, 2400, 6], [4000, 2400, 50]]) {
  test(`${forgotten} closest ones of ${count} forgotten by their id do not hide the next ${depth}`, async () => {
    const found = await find(count, { depth, forgotten });
    assert.deepEqual(found.ids, range(forgotten, depth));
    assert.equal(found.complete, true);
  });
}

for (const depth of [1, 200]) {
  test(`a depth of ${depth} finds that many of the closest`, async () => {
    const found = await find(5000, { depth, hidden: i => i < 4000 });
    assert.deepEqual(found.ids, range(4000, depth));
    assert.equal(found.complete, true);
    assert.ok(found.pages.every(([way]) => way === "own"));
  });
}

test("every page of the own rows compares with the stored forgotten vectors, and sends none", async () => {
  const found = await find(3200, { hidden: () => true });
  assert.deepEqual(found.ids, []);
  assert.deepEqual(found.pages.map(([way]) => way), Array(8).fill("own"));
  assert.deepEqual(found.compared, Array(8).fill(true));
});

test("pages keep their size when eight of them reach everything", async () => {
  const found = await find(1600, { hidden: i => i < 1590 });
  assert.deepEqual(found.ids, range(1590, 10));
  assert.deepEqual(found.pages, Array(8).fill(["own", 200]));
});

test("a search that ends before it has seen every memory does not call itself complete", async () => {
  // More rows than were counted: the closest ones are hidden, and the budget ends before the visible ones.
  const found = await find(7000, { counted: 5000, hidden: i => i < 6500 });
  assert.equal(found.pages.length, 8);
  assert.deepEqual(found.ids, []);
  assert.equal(found.complete, false);
});
