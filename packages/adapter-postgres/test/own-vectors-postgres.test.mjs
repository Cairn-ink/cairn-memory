import assert from "node:assert/strict";
import { test } from "node:test";
import { createPostgresMemoryCandidates, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "own-vectors-owner";
const scope = { owner, namespaces: [null] };
const model = "fixture";
const axis = Float32Array.of(1, ...Array(1535).fill(0));

/** `count` memories that turn away from the first axis, from the slope `from` on, each a bit further than the one before. */
const fill = (pool, user, prefix, count, from) => pool.query(`INSERT INTO memories
  (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind)
  SELECT $2 || lpad(n::text, 4, '0'), $1, 'row', md5($2 || n) || md5($2 || n), 'fact',
    ('[1,' || ($4::float8 + n * 0.0003) || repeat(',0', 1534) || ']')::vector, $5, 'mcp'
  FROM generate_series(1, $3::int) AS n`, [user, prefix, count, from, model]);

test("a person with 3,000 memories finds the closest visible ones behind 1,700 hidden ones, next to a larger account", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1), ('other-owner')", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  await fill(pool, "other-owner", "other-", 3000, 0.1);
  // Slopes up to 0.61 are within the distance of the forgotten one (0.2), slopes from 1.5 on are far outside.
  await fill(pool, owner, "near-", 1700, 0.1);
  await fill(pool, owner, "far-", 1300, 1.5);
  await pool.query("ANALYZE memories");

  const plans = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, async query(sql, values) {
        if (sql.startsWith("WITH candidates")) {
          const { rows } = await connection.query(`EXPLAIN ${sql}`, values);
          plans.push(rows.map(row => row["QUERY PLAN"]).join("\n"));
        }
        return connection.query(sql, values);
      } };
    },
  });
  const find = () => uow.run(owner, { readOnly: true }, tx => createPostgresMemoryCandidates().vector.vector(tx, scope, axis, model, 50));
  const ids = prefix => Array.from({ length: 50 }, (_, i) => prefix + String(i + 1).padStart(4, "0"));

  const before = await find();
  assert.deepEqual(before.rows.map(({ ref }) => ref.id), ids("near-"));
  assert.equal(before.coverage.complete, true);

  await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding)
    VALUES ('forgotten', $1, 'text', 'forget', repeat('a', 64), $2)`, [owner, JSON.stringify([...axis])]);
  const after = await find();
  assert.deepEqual(after.rows.map(({ ref }) => ref.id), ids("far-"));
  assert.equal(after.coverage.complete, true);
  assert.ok(plans.length > 2);
  for (const plan of plans) assert.doesNotMatch(plan, /memories_embedding_idx/u);
});
