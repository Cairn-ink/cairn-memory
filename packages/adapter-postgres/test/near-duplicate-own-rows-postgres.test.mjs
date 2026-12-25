import assert from "node:assert/strict";
import { test } from "node:test";
import { NEAR_DUPLICATE_DISTANCE } from "../../core/src/decisions.mjs";
import { createPostgresMemoryStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { READ_SORT } from "../src/statement-batches.mjs";
import { query } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "small-owner", namespace: null };
const sourceRef = { kind: "mcp", client: null, sessionId: null };
const embedding = (x, y) => Float32Array.of(x, y, ...Array(1534).fill(0));
const incoming = [{ textHash: `sha256:${"f".repeat(64)}`, embedding: embedding(1, 0) }];
const match = { nearDistance: NEAR_DUPLICATE_DISTANCE };
const nearOwn = ["tie-b", "tie-a", "near-1", "near-2"];

/** Rows of an owner whose directions turn away from the incoming vector, the first one the least. */
const fill = (pool, owner, count, currentness = "current") => pool.query(`INSERT INTO memories
  (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, currentness)
  SELECT $1 || '-' || n, $1, 'row', md5($1 || n) || md5($1 || n), 'fact',
    ('[' || CASE WHEN $3 = 'current' THEN 1 ELSE -1 END || ',' || n * 0.0001 || repeat(',0', 1534) || ']')::vector, 'fixture', 'mcp', $3
  FROM generate_series(1, $2::int) AS n`, [owner, count, currentness]);

/** An owner with six rows of its own, `past` historical ones and 300 closer ones of another owner. */
async function fixture(t, past = 0) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1), ('other-owner')", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  await fill(pool, "other-owner", 300);
  for (const [id, y] of [["tie-a", 0.1], ["tie-b", 0.1], ["near-1", 0.2], ["near-2", 0.3], ["far-1", 2], ["far-2", 3]]) {
    await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, updated_at)
      VALUES ($1, $2, $1, md5($1) || md5($1), 'fact', $3, 'fixture', 'mcp', '2025-01-02T00:00:00Z')`, [id, scope.owner, JSON.stringify([...embedding(1, y)])]);
  }
  if (past) await fill(pool, scope.owner, past, "historical");
  const statements = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, query(sql, values) {
        if (sql.includes("AS own FROM")) statements.push("count");
        else if (sql.includes("AS eligible FROM")) statements.push("eligible");
        else if (sql.includes("AS distance FROM memories")) statements.push(sql.includes(") + 0,") ? sql.includes("embedding::text") ? "own rows with vectors" : "own rows" : sql.includes('id COLLATE "C" DESC LIMIT') ? "exact" : "index");
        else if (/SET LOCAL (?:enable_sort|hnsw)/.test(sql)) statements.push("setting");
        return connection.query(sql, values);
      } };
    },
  });
  return { pool, uow, statements, memories: createPostgresMemoryStore() };
}

test("a small owner is compared with its own rows only, in the same order as an exact read", migrationDbTest, async t => {
  const { uow, statements, memories } = await fixture(t);
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const { rows: [sort] } = await query(tx, READ_SORT);
    const exact = await memories.findDuplicates(tx, scope, incoming, match);
    assert.deepEqual(exact[0].map(({ id }) => id), nearOwn);
    statements.length = 0;
    assert.deepEqual(await memories.findDuplicates(tx, scope, incoming, match, { approximateNear: true }), exact);
    assert.deepEqual(statements, ["count", "own rows"]);
    assert.deepEqual((await query(tx, READ_SORT)).rows, [sort]);

    const policy = await memories.readWritePolicy(tx, scope, incoming, sourceRef, "full", "tie-a", { approximateNear: true });
    assert.deepEqual(policy.matches[0].map(({ id }) => id), nearOwn.filter(id => id !== "tie-a"));
  });
});

test("of many equally close rows the newest ones are found, as by an exact read", migrationDbTest, async t => {
  const { pool, uow, statements, memories } = await fixture(t);
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, updated_at)
    SELECT 'same-' || n, $1, 'same', md5('same' || n) || md5('same' || n), 'fact', $2, 'fixture', 'mcp',
      '2025-02-01T00:00:00Z'::timestamptz + (n / 2) * interval '1 second'
    FROM generate_series(1, 200) AS n`, [scope.owner, JSON.stringify([...incoming[0].embedding])]);
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const exact = await memories.findDuplicates(tx, scope, incoming, match);
    // Two rows share each time, and then the later id in byte order comes first.
    assert.deepEqual(exact[0].slice(0, 4).map(({ id }) => id), ["same-200", "same-199", "same-198", "same-197"]);
    assert.equal(exact[0].length, 32);
    statements.length = 0;
    assert.deepEqual(await memories.findDuplicates(tx, scope, incoming, match, { approximateNear: true }), exact);
    assert.deepEqual(statements, ["count", "own rows"]);
  });
});

test("an owner who forgot something gets the same evidence, and rows of another namespace stay out", migrationDbTest, async t => {
  const { pool, uow, statements, memories } = await fixture(t);
  await pool.query("UPDATE memories SET core_namespace = 'team' WHERE id IN ('near-1', 'far-1')");
  // With a forgotten vector the read also returns the vectors of the rows as text, to compare them.
  await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding)
    VALUES ('forgotten', $1, 'text', 'forget', repeat('a', 64), $2)`, [scope.owner, JSON.stringify([...embedding(0, -1)])]);
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const exact = await memories.readWritePolicy(tx, scope, incoming, sourceRef, "full");
    assert.deepEqual(exact.matches[0].map(({ id }) => id), nearOwn.filter(id => id !== "near-1"));
    statements.length = 0;
    assert.deepEqual(await memories.readWritePolicy(tx, scope, incoming, sourceRef, "full", undefined, { approximateNear: true }), exact);
    assert.deepEqual(statements, ["count", "own rows with vectors"]);
  });
});

test("the rows are counted once for several new memories", migrationDbTest, async t => {
  const { uow, statements, memories } = await fixture(t);
  const batch = [...incoming, { textHash: `sha256:${"e".repeat(64)}`, embedding: embedding(0, 1) }, { textHash: `sha256:${"d".repeat(64)}` }];
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const exact = await memories.findDuplicates(tx, scope, batch, match);
    statements.length = 0;
    assert.deepEqual(await memories.findDuplicates(tx, scope, batch, match, { approximateNear: true }), exact);
    assert.deepEqual(statements, ["count", "own rows", "own rows"]);
  });
});

for (const [past, first] of [[1994, "own rows"], [1995, "index"]]) {
  test(`an owner with ${past + 6} rows is compared by ${past === 1994 ? "its own rows" : "the index"}`, migrationDbTest, async t => {
    const { uow, statements, memories } = await fixture(t, past);
    await uow.run(scope.owner, { readOnly: true }, async tx => {
      const exact = await memories.findDuplicates(tx, scope, incoming, match);
      statements.length = 0;
      assert.deepEqual(await memories.findDuplicates(tx, scope, incoming, match, { approximateNear: true }), exact);
      assert.equal(statements[0], "count");
      assert.equal(statements.find(name => name !== "count" && name !== "setting"), first);
      assert.deepEqual(exact[0].map(({ id }) => id), nearOwn);
    });
  });
}
