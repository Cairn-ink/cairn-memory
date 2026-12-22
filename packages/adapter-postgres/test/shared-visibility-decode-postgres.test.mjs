import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { coreDigest, factIncarnationBody } from "../../core/src/index.mjs";
import { withSaveVisibility } from "../../core/src/privacy/withholds.mjs";
import { createPostgresMemoryReads, createPostgresSuppressionStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { readVisibility, ROW_CHECKS, sharedRowReader, visibilityFactReader } from "../src/memory-visibility.mjs";
import { runOperation } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A read-only run is one REPEATABLE READ snapshot, so its read and fence checks share one decode of each fact.
// Write runs read a new snapshot per statement and must keep seeing facts committed or written meanwhile.

const owner = "owner";
const selection = { owner, namespaces: [null] };
const ref = (/** @type {string} */ id) => ({ type: "memory", id, namespace: null });
/** @param {number} axis @param {number} seed */
const vector = (axis, seed) => Array.from({ length: 1536 }, (_, i) => i === axis ? 1 : Math.sin(seed * 1536 + i) * 1e-4);
const MEMORIES = [["near-core", 0], ["near-legacy", 1], ["far", 2], ["near-new", 3], ["near-own", 4], ["near-moved", 5]];

async function setup(t) {
  const { pool, source } = await migrationDatabase(t);
  const { run } = createPostgresUnitOfWork(source);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  for (const [id, axis] of MEMORIES) {
    const text = `${id} orchard note`;
    await pool.query(`INSERT INTO memories
      (id, user_id, core_namespace, text, text_hash, kind, source_kind, source_client, source_session_id,
        embedding, embedding_model)
      VALUES ($1, $2, NULL, $3, $4, 'fact', 'mcp', 'client', 'session', $5, 'test')`,
    [id, owner, text, (await coreDigest(text)).value, JSON.stringify(vector(Number(axis), 7))]);
  }
  await run(owner, {}, async tx => writeCoreFact(tx, "forget-core", 0));
  await insertLegacy(pool, "legacy-text", 1);
  // A legacy fact far from every memory; one test moves it next to near-moved.
  await insertLegacy(pool, "legacy-movable", 9);
  return { pool, run };
}

/** @param {any} tx @param {string} actionId @param {number} axis */
async function writeCoreFact(tx, actionId, axis) {
  const fact = {
    owner, namespace: null, kind: "text", origin: "forget", actionId, mode: "full",
    text: { digests: [await coreDigest(`${actionId} sentence`)], embedding: vector(axis, 11) },
  };
  await createPostgresSuppressionStore().writeFact(tx, fact, createHash("sha256").update(factIncarnationBody(fact)).digest("hex"));
}

/** @param {any} pool @param {string} id @param {number} axis */
async function insertLegacy(pool, id, axis) {
  await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, created_at)
    VALUES ($1, $2, 'text', 'forget', $3, $4, now())`, [id, owner, (await coreDigest(`${id} sentence`)).value, JSON.stringify(vector(axis, 13))]);
}

/** @param {readonly any[]} rows */
const ids = rows => rows.map(row => row.memory?.id ?? row.id ?? row).sort();
const allRefs = MEMORIES.map(([id]) => ref(String(id)));
const textFacts = (/** @type {readonly any[]} */ facts) => facts.filter(({ fact }) => fact.kind === "text" && fact.text.embedding != null);

test("a read-only run's read and fence checks share one decode of each fact", migrationDbTest, async (t) => {
  const { run } = await setup(t);
  const { hydrate, fence } = createPostgresMemoryReads();
  const visible = await run(owner, { readOnly: true }, async tx => {
    const read = await hydrate.hydrate(tx, selection, allRefs, "read");
    const checked = await fence.assertVisible(tx, selection, allRefs);
    return { read: ids(read), checked: ids(checked) };
  });
  const expected = ["far", "near-moved", "near-new", "near-own"];
  assert.deepEqual(visible.read, expected);
  assert.deepEqual(visible.checked, expected);
  await run(owner, { readOnly: true }, async tx => {
    await runOperation(tx, async (query, unit) => {
      const read = await readVisibility(query, owner, undefined, unit.visibilityFacts, sharedRowReader(tx, unit), ROW_CHECKS);
      const fenced = await readVisibility(query, owner, undefined, undefined, visibilityFactReader(tx, unit, ROW_CHECKS));
      const a = read.selectedFacts([null]), b = fenced.selectedFacts([null]);
      assert.equal(a.length, 3);
      assert.equal(b.length, a.length);
      for (let i = 0; i < a.length; i++) assert.equal(b[i], a[i], `fact ${a[i].factId} is one object`);
      // No row is kept for comparison: the snapshot cannot change inside the run.
      assert.equal(unit.preparedVisibilityFacts.size, 0);
      assert.equal(unit.sharedVisibilityFacts?.get(owner)?.size, 3);
    });
  });
});

test("frozen and row-check readers, and different save keys, never share a decode", migrationDbTest, async (t) => {
  const { run } = await setup(t);
  await run(owner, { readOnly: true }, async tx => {
    await runOperation(tx, async (query, unit) => {
      const rows = textFacts((await readVisibility(query, owner, undefined, undefined, visibilityFactReader(tx, unit, ROW_CHECKS))).selectedFacts([null]));
      const frozen = textFacts((await readVisibility(query, owner, undefined, undefined, visibilityFactReader(tx, unit))).selectedFacts([null]));
      assert.equal(frozen.length, 3);
      for (const stored of frozen) assert.ok(Object.isFrozen(stored.fact.text.embedding), stored.factId);
      for (const stored of rows) assert.equal(Object.isFrozen(stored.fact.text.embedding), false, stored.factId);
    });
  });
  await run(owner, { readOnly: true }, withSaveVisibility({ id: "key-a" }, async tx => {
    await runOperation(tx, async (query, unit) => {
      await readVisibility(query, owner, undefined, undefined, visibilityFactReader(tx, unit, ROW_CHECKS));
      const keys = [...(unit.sharedVisibilityFacts?.get(owner)?.keys() ?? [])].map(key => JSON.parse(key));
      assert.ok(keys.length > 0 && keys.every(key => key[1] === "key-a" && key[4] === true), JSON.stringify(keys));
    });
  }));
});

test("a write run sees facts committed elsewhere, its own writes, and a changed fact row", migrationDbTest, async (t) => {
  const { pool, run } = await setup(t);
  const { hydrate, fence } = createPostgresMemoryReads();
  const scope = { owner, namespace: null };
  const seen = await run(owner, {}, async tx => {
    const out = {};
    const readable = async () => ids(await hydrate.hydrate(tx, selection, allRefs, "read"));
    const writable = async (/** @type {string} */ id) => fence.allowsMemoryWrite(tx, scope, id);
    out.before = await readable();
    out.writableBefore = { new: await writable("near-new"), own: await writable("near-own"), moved: await writable("near-moved") };
    // Another connection commits a forget fact while this run is open.
    await insertLegacy(pool, "legacy-new", 3);
    // This run writes a fact itself.
    await writeCoreFact(tx, "forget-own", 4);
    // The same legacy fact id now holds a vector next to near-moved.
    await runOperation(tx, query => query("UPDATE suppressions SET embedding = $2 WHERE user_id = $1 AND id = 'legacy-movable'",
      [owner, JSON.stringify(vector(5, 13))]));
    out.after = await readable();
    out.writableAfter = { new: await writable("near-new"), own: await writable("near-own"), moved: await writable("near-moved") };
    return out;
  });
  assert.deepEqual(seen.before, ["far", "near-moved", "near-new", "near-own"]);
  assert.deepEqual(seen.writableBefore, { new: true, own: true, moved: true });
  assert.deepEqual(seen.after, ["far"]);
  assert.deepEqual(seen.writableAfter, { new: false, own: false, moved: false });
});

test("the shared decode refuses a run that is not read-only", () => {
  const row = { legacy: true, fact_id: "x", created_at_us: "0", body: {} };
  const reader = visibilityFactReader(/** @type {any} */ ({ owner, readOnly: true }), /** @type {any} */ ({ preparedVisibilityFacts: new Map() }), ROW_CHECKS);
  assert.throws(() => reader(row, owner), { code: "internal_error" });
});

test("every place that drops a run's visibility facts drops its shared decodes too", () => {
  const src = new URL("../src/", import.meta.url);
  let drops = 0;
  for (const name of readdirSync(src).filter(name => name.endsWith(".mjs"))) {
    const lines = readFileSync(new URL(name, src), "utf8").split("\n");
    lines.forEach((line, i) => {
      const drop = /\bvisibilityFacts\??\.(delete|clear)\(/u.exec(line);
      if (!drop) return;
      drops++;
      const near = lines.slice(Math.max(0, i - 2), i + 3).join("\n");
      assert.match(near, new RegExp(`sharedVisibilityFacts\\??\\.${drop[1]}\\(`, "u"), `${name}:${i + 1}`);
    });
  }
  assert.ok(drops >= 2, `drops found: ${drops}`);
});
