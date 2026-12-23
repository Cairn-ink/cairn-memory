import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { coreDigest, factIncarnationBody } from "../../core/src/index.mjs";
import { withSaveVisibility } from "../../core/src/privacy/withholds.mjs";
import {
  createPostgresMemoryReads, createPostgresSuppressionStore, createPostgresUnitOfWork, query,
  readVisibility as publicReadVisibility,
} from "../src/index.mjs";
import { readEntry } from "../src/memory-rows.mjs";
import { factSlot } from "../src/facts.mjs";
import {
  decodeVisibilityFacts, prepareRowVisibilityFact, readVisibility, ROW_CHECKS, visibilityFactReader, visibilityFactsSql,
} from "../src/memory-visibility.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// Row checks decode a fact's text embedding without freezing it (a frozen double array is
// boxed element by element). These tests pin what that may and may not change: the rest of
// the fact stays frozen, matching still compares vectors, no check writes to an embedding,
// and a stored embedding the strict validator rejects still fails the read.

const owner = "owner";
const selection = { owner, namespaces: [null] };
const ref = (/** @type {string} */ id) => ({ type: "memory", id, namespace: null });
/** @param {number} axis @param {number} seed */
const vector = (axis, seed) => Array.from({ length: 1536 }, (_, i) => i === axis ? 1 : Math.sin(seed * 1536 + i) * 1e-4);

async function setup(t) {
  const { pool, source } = await migrationDatabase(t);
  /** @type {any[]} Core fact rows as the driver returned them to visibility reads. */
  const factRows = [];
  const { run } = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return {
        ...connection,
        async query(/** @type {any} */ sql, /** @type {any} */ values) {
          const result = await connection.query(sql, values);
          if (typeof sql === "string" && sql.startsWith("WITH owner_state AS")) {
            factRows.push(...(result.rows ?? []).filter((/** @type {any} */ row) => !row.legacy && row.body?.text?.embedding));
          }
          return result;
        },
      };
    },
  });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  // Each memory has its own text, so only a vector can hide it.
  for (const [id, axis] of [["near-core", 0], ["near-legacy", 1], ["far", 2]]) {
    const text = `${id} orchard note`;
    await pool.query(`INSERT INTO memories
      (id, user_id, core_namespace, text, text_hash, kind, source_kind, source_client, source_session_id,
        embedding, embedding_model)
      VALUES ($1, $2, NULL, $3, $4, 'fact', 'mcp', 'client', 'session', $5, 'test')`,
    [id, owner, text, (await coreDigest(text)).value, JSON.stringify(vector(axis, 7))]);
  }
  const fact = {
    owner, namespace: null, kind: "text", origin: "forget", actionId: "forget-core", mode: "full",
    text: { digests: [await coreDigest("a forgotten sentence")], embedding: vector(0, 11) },
  };
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  await run(owner, {}, tx => createPostgresSuppressionStore().writeFact(tx, fact, incarnation));
  await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, created_at)
    VALUES ('legacy-text', $1, 'text', 'forget', $2, $3, now())`,
  [owner, (await coreDigest("a legacy sentence")).value, JSON.stringify(vector(1, 13))]);
  return { pool, run, factRows };
}

/** @param {any} tx */
const bound = tx => (/** @type {string} */ sql, /** @type {unknown[]} */ values) => query(tx, sql, values);

/** @param {any} tx @param {any} visibility */
async function checkAll(tx, visibility) {
  const { rows } = await query(tx, `SELECT ${visibility.candidateColumns([null])} FROM memories
    WHERE user_id = $1 ORDER BY id COLLATE "C"`, [owner]);
  const checked = await visibility.check(rows.map(row => readEntry(row, owner)));
  return Object.fromEntries(checked.map(({ memory, hidden }) => [memory.id, hidden]));
}

/** @param {readonly any[]} facts */
const textFacts = facts => facts.filter(({ fact }) => fact.kind === "text" && fact.text.embedding != null);

test("row checks compare vectors without writing to the unfrozen embeddings", migrationDbTest, async (t) => {
  const { run } = await setup(t);
  await run(owner, { readOnly: true }, async (tx) => {
    const visibility = await readVisibility(bound(tx), owner, undefined, new Map(), undefined, ROW_CHECKS);
    const facts = textFacts(visibility.selectedFacts([null]));
    assert.deepEqual(facts.map(({ factId }) => factId === "legacy-text" ? "legacy" : "core").sort(), ["core", "legacy"]);
    const before = facts.map(({ fact }) => [...fact.text.embedding]);
    for (const stored of facts) {
      assert.ok(Object.isFrozen(stored) && Object.isFrozen(stored.fact) && Object.isFrozen(stored.fact.text));
      assert.ok(Object.isFrozen(stored.fact.text.digests));
      assert.equal(Object.isFrozen(stored.fact.text.embedding), false, "row checks leave the embedding unfrozen");
      const field = Object.getOwnPropertyDescriptor(stored.fact.text, "embedding");
      assert.equal(field?.writable, false);
      assert.equal(field?.configurable, false);
      assert.throws(() => { /** @type {any} */ (stored.fact.text).embedding = []; }, TypeError);
    }
    // near-core matches the core fact first; near-legacy compares against both; far against both.
    assert.deepEqual(await checkAll(tx, visibility), { far: false, "near-core": true, "near-legacy": true });
    facts.forEach(({ fact }, index) => {
      const after = fact.text.embedding;
      assert.equal(after.length, before[index].length);
      for (let i = 0; i < after.length; i++) assert.ok(Object.is(after[i], before[index][i]), `fact ${index} element ${i}`);
    });
  });
});

test("frozen readers never receive row-check facts from a shared cache", migrationDbTest, async (t) => {
  const { run } = await setup(t);
  await run(owner, { readOnly: true }, async (tx) => {
    const cache = new Map();
    const rows = textFacts((await readVisibility(bound(tx), owner, undefined, cache, undefined, ROW_CHECKS)).selectedFacts([null]));
    const frozen = textFacts((await readVisibility(bound(tx), owner, undefined, cache)).selectedFacts([null]));
    assert.equal(rows.length, 2);
    assert.equal(frozen.length, 2);
    for (const { fact } of rows) assert.equal(Object.isFrozen(fact.text.embedding), false);
    for (const { fact } of frozen) assert.ok(Object.isFrozen(fact.text.embedding));
    assert.ok(frozen.every(stored => !rows.includes(stored)));
    // The prepared-fact cache of a unit of work keys by reader mode as well.
    const { rows: found } = await query(tx, visibilityFactsSql({ rowEvidence: true }), [owner]);
    const unit = /** @type {any} */ ({ preparedVisibilityFacts: new Map() });
    for (const row of found.filter(row => row.kind === "text" || row.legacy)) {
      const row1 = visibilityFactReader(tx, unit, ROW_CHECKS)(row, owner).stored;
      const plain = visibilityFactReader(tx, unit)(row, owner).stored;
      assert.notEqual(plain, row1);
      assert.ok(Object.isFrozen(plain.fact.text.embedding));
      assert.equal(visibilityFactReader(tx, unit, ROW_CHECKS)(row, owner).stored, row1);
    }
  });
});

test("ports hide by vector in row checks, and the public reader still freezes", migrationDbTest, async (t) => {
  const { run } = await setup(t);
  const { hydrate, fence } = createPostgresMemoryReads();
  await run(owner, { readOnly: true }, async (tx) => {
    const refs = ["far", "near-core", "near-legacy"].map(ref);
    assert.deepEqual((await hydrate.hydrate(tx, selection, refs, "read")).map(item => item.ref.id), ["far"]);
    assert.deepEqual(await fence.assertVisible(tx, selection, refs), [ref("far")]);
    const visibility = await publicReadVisibility(bound(tx), owner);
    for (const { fact } of textFacts(visibility.selectedFacts([null]))) assert.ok(Object.isFrozen(fact.text.embedding));
    // The public export cannot opt in: only the engine's own token selects row-check decoding.
    for (const mode of [true, "rows", { rowChecks: true }]) {
      const opted = await publicReadVisibility(bound(tx), owner, undefined, new Map(), undefined, /** @type {any} */ (mode));
      for (const { fact } of textFacts(opted.selectedFacts([null]))) assert.ok(Object.isFrozen(fact.text.embedding), String(mode));
    }
    assert.deepEqual(await checkAll(tx, visibility), { far: false, "near-core": true, "near-legacy": true });
  });
});

test("a stored embedding the strict check rejects still fails row checks closed", migrationDbTest, async (t) => {
  for (const [label, value] of [["infinite", "1e999"], ["string", '"0.5"'], ["object", '{"0": 1}']]) {
    await t.test(label, async (t) => {
      const { pool, run } = await setup(t);
      const path = label === "object" ? "{text,embedding}" : "{text,embedding,0}";
      const { rowCount } = await pool.query(`UPDATE core_suppression_facts SET body = jsonb_set(body, $2, $3::jsonb)
        WHERE user_id = $1 AND kind = 'text'`, [owner, path, value]);
      assert.equal(rowCount, 1);
      const { hydrate } = createPostgresMemoryReads();
      for (const mode of [ROW_CHECKS, undefined]) {
        await assert.rejects(run(owner, { readOnly: true }, tx => readVisibility(bound(tx), owner, undefined, new Map(), undefined, mode)),
          { code: "invalid_input" }, `${label} ${mode ? "row checks" : "frozen"}`);
      }
      await assert.rejects(run(owner, { readOnly: true }, tx => hydrate.hydrate(tx, selection, [ref("near-core")], "read")));
    });
  }
});

test("row checks still validate every other field strictly", migrationDbTest, async (t) => {
  // Row-check facts are registered as trusted in a save context, so decoding is their only validation.
  for (const [label, sql] of [
    ["core digests", `UPDATE core_suppression_facts SET body = jsonb_set(body, '{text,digests}', '"not-an-array"'::jsonb)
      WHERE user_id = $1 AND kind = 'text'`],
    ["legacy key id", `UPDATE suppressions SET key_id = repeat('k', 65) WHERE user_id = $1 AND id = 'legacy-text'`],
  ]) {
    await t.test(label, async (t) => {
      const { pool, run } = await setup(t);
      assert.equal((await pool.query(sql, [owner])).rowCount, 1);
      for (const mode of [ROW_CHECKS, undefined]) {
        await assert.rejects(run(owner, { readOnly: true }, tx => readVisibility(bound(tx), owner, undefined, new Map(), undefined, mode)),
          { code: "invalid_input" }, `${label} ${mode ? "row checks" : "frozen"}`);
      }
      const { hydrate } = createPostgresMemoryReads();
      await assert.rejects(run(owner, { readOnly: true }, tx => hydrate.hydrate(tx, selection, [ref("far")], "read")));
    });
  }
});

test("a save-context write check through row checks leaves the decoded embeddings unchanged", migrationDbTest, async (t) => {
  const { run, factRows } = await setup(t);
  const { fence } = createPostgresMemoryReads();
  const allowed = await run(owner, {}, withSaveVisibility(null, async (tx) => {
    const result = {};
    // The write check here is the service's visible(): assertVisible on the one memory ref.
    for (const id of ["far", "near-core", "near-legacy"]) {
      const refs = await fence.assertVisible(tx, { owner, namespaces: [null] }, [{ type: "memory", id, namespace: null }]);
      result[id] = refs.some(item => item.type === "memory" && item.id === id && item.namespace === null);
    }
    return result;
  }));
  assert.deepEqual(allowed, { far: true, "near-core": false, "near-legacy": false });
  assert.ok(factRows.length > 0, "the core fact's driver row was captured");
  // The row-check decoder keeps the driver's own array, so these are the arrays the checks compared against.
  for (const row of factRows) {
    const live = row.body.text.embedding;
    assert.equal(Object.isFrozen(live), false);
    const expected = vector(0, 11);
    assert.equal(live.length, expected.length);
    for (let i = 0; i < live.length; i++) assert.ok(Object.is(live[i], expected[i]), `element ${i}`);
  }
});

test("row-check decoding accepts and rejects exactly what the strict check does on parsed input", async (t) => {
  // Storage reads already refuse non-finite numbers before decoding; this pins the decoder itself.
  const fact = {
    owner, namespace: null, kind: "text", origin: "forget", actionId: "forget-unit", mode: "full",
    text: { digests: [await coreDigest("a unit sentence")], embedding: vector(0, 3) },
  };
  const { owner: _owner, actionId: _actionId, ...body } = fact;
  const row = (/** @type {unknown} */ embedding) => ({
    legacy: false, pending: false, fact_id: "fact-1", action_id: "forget-unit", incarnation: "a".repeat(64), epoch: "1",
    created_at_us: "1000", kind: "text", origin: "forget", mode: "full", slot: factSlot(fact),
    body: JSON.parse(JSON.stringify({ ...body, text: { ...body.text, embedding } }, (_key, value) => value)),
  });
  const at = (/** @type {number} */ index, /** @type {unknown} */ value) => {
    const values = /** @type {unknown[]} */ (vector(0, 3)); values[index] = value; return values;
  };
  const variants = /** @type {[string, unknown][]} */ ([
    ["valid", vector(0, 3)], ["empty", []], ["null", null], ["infinite", at(0, Infinity)], ["negative infinite", at(1535, -Infinity)],
    ["NaN", at(7, NaN)], ["string", at(0, "0.5")], ["null element", at(3, null)], ["object", { 0: 1 }], ["boolean", at(0, true)],
    ["nested", at(0, [1])],
  ]);
  for (const [label, embedding] of variants) {
    const input = row(embedding);
    // JSON cannot carry non-finite numbers; put them back as JSON.parse of a driver value with 1e999 would.
    if (Array.isArray(embedding)) input.body.text.embedding = embedding.slice();
    const outcome = (/** @type {() => unknown} */ decode) => {
      try { decode(); return "accepted"; } catch (error) { return /** @type {any} */ (error).code ?? String(error); }
    };
    const strict = outcome(() => decodeVisibilityFacts([structuredClone(input)], owner));
    const rows = outcome(() => prepareRowVisibilityFact(structuredClone(input), owner));
    assert.equal(rows, strict, label);
    if (label === "valid") assert.equal(strict, "accepted");
    else if (label !== "empty" && label !== "null") assert.equal(strict, "invalid_input", label);
    t.diagnostic(`${label}: ${rows}`);
  }
});
