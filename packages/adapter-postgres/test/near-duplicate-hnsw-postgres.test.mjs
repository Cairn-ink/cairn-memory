import assert from "node:assert/strict";
import { test } from "node:test";
import { createPostgresMemoryStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { DISABLE_SORT, READ_SORT } from "../src/statement-batches.mjs";
import { query } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "near-owner", namespace: null };
const sourceRef = { kind: "mcp", client: null, sessionId: null };
const hash = digit => digit.repeat(64);
const embedding = (x, y) => Float32Array.of(x, y, ...Array(1534).fill(0));
const iterativeSetting = `SELECT setting FROM pg_settings
    WHERE name = 'hnsw.iterative_scan' AND '[1]'::vector IS NOT NULL`;
const approximateOrder = "ORDER BY embedding <=> $3::vector LIMIT $6";
const exactNearSql = `SELECT id, core_namespace, revision, (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint::text AS updated_us,
        embedding <=> $3::vector AS distance FROM memories
        WHERE user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2
          AND ($4::text IS NULL OR id <> $4) AND text_hash <> ALL($5::text[])
          AND currentness IS DISTINCT FROM 'historical'
        ORDER BY embedding <=> $3::vector, updated_at DESC, id COLLATE "C" DESC LIMIT $6`;

// The index is only read for an owner with more than 2,000 rows. Historical ones count, but they are never compared.
const addHistorical = (pool, owner) => pool.query(`INSERT INTO memories
  (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, currentness)
  SELECT 'past-' || n, $1, 'past', md5('past' || n) || md5('past' || n), 'fact',
    ('[-1,' || n || repeat(',0', 1534) || ']')::vector, 'fixture', 'mcp', 'historical'
  FROM generate_series(1, 2000) AS n`, [owner]);

test("Postgres duplicate options preserve exact SQL, filters, hash lookup, and final ranking", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1), ('other-owner')", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const rows = [
    { id: "exact-a", key: "a", vector: embedding(0, 1) },
    { id: "exact-b", key: "b", vector: embedding(0, -1) },
    { id: "zz-old-tie", key: "1", date: "2025-01-02T00:00:00.000000Z" },
    { id: "z", key: "2" },
    { id: "ä", key: "3" },
    { id: "near-positive", key: "4", vector: embedding(1, 0.1) },
    { id: "too-far", key: "5", vector: embedding(1, 0.5) },
    { id: "excluded", key: "6" },
    { id: "historical", key: "7", currentness: "historical" },
    { id: "another-owner", key: "8", owner: "other-owner" },
    { id: "another-namespace", key: "9", namespace: "other" },
  ];
  for (const { id, key, vector = embedding(1, 0), date = "2025-01-02T00:00:00.000001Z", currentness = "current",
    owner = scope.owner, namespace = null } of rows) {
    await pool.query(`INSERT INTO memories
      (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, updated_at, currentness, core_namespace)
      VALUES ($1, $2, $1, $3, 'fact', $4, 'fixture', 'mcp', $5, $6, $7)`,
    [id, owner, hash(key), JSON.stringify([...vector]), date, currentness, namespace]);
  }

  await addHistorical(pool, scope.owner);

  const nearReads = [];
  const settings = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return {
        ...connection,
        async query(sql, values) {
          if (sql.includes("AS distance FROM memories")) {
            nearReads.push({ sql, values });
            if (sql.endsWith(approximateOrder)) {
              const { rows: [iterative] } = await connection.query(iterativeSetting);
              const { rows: [sort] } = await connection.query(READ_SORT);
              settings.push([iterative?.setting, sort.enable_sort]);
            }
          }
          return connection.query(sql, values);
        },
      };
    },
  });
  const memories = createPostgresMemoryStore();
  const batch = [{ textHash: `sha256:${hash("a")}`, legacyHash: `sha256:${hash("b")}`, embedding: embedding(1, 0) }];
  const match = { nearDistance: 0.08, excludeId: "excluded" };
  let originalIterative;

  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const { rows: [setting] } = await query(tx, iterativeSetting);
    originalIterative = setting?.setting;
    const { rows: [originalSort] } = await query(tx, READ_SORT);
    const exact = await memories.findDuplicates(tx, scope, batch, match);
    assert.deepEqual(await memories.findDuplicates(tx, scope, batch, match, { approximateNear: false }), exact);
    const approximate = await memories.findDuplicates(tx, scope, batch, match, { approximateNear: true });
    assert.deepEqual(approximate, exact);
    assert.deepEqual(approximate[0].map(({ id, match }) => [id, match]), [
      ["exact-b", "exact"], ["exact-a", "exact"], ["ä", "near"], ["z", "near"], ["zz-old-tie", "near"], ["near-positive", "near"],
    ]);
    assert.ok(approximate[0].slice(0, 2).every(({ distance }) => distance === 1));
    assert.ok(approximate[0].at(-1).distance > 0 && approximate[0].at(-1).distance < match.nearDistance);
    const inclusive = await memories.findDuplicates(tx, scope, batch, { ...match, nearDistance: 0 }, { approximateNear: true });
    assert.deepEqual(inclusive[0].map(({ id }) => id), ["exact-b", "exact-a", "ä", "z", "zz-old-tie"]);

    const policy = await memories.readWritePolicy(tx, scope, batch, sourceRef, "full", match.excludeId, { approximateNear: true });
    assert.deepEqual(policy, { matches: exact, hiddenIds: [], blockedPositions: [], blockedSession: false });
    assert.deepEqual(await memories.readWritePolicy(tx, scope, batch, sourceRef, "full", match.excludeId), policy);

    const { rows: [after] } = await query(tx, iterativeSetting);
    const { rows: [afterSort] } = await query(tx, READ_SORT);
    assert.equal(after?.setting, setting ? "relaxed_order" : undefined);
    assert.deepEqual(afterSort, originalSort);
    assert.deepEqual(settings, Array(3).fill([setting ? "relaxed_order" : undefined, "off"]));
  });

  const exactParams = [scope.owner, null, JSON.stringify([...batch[0].embedding]), match.excludeId, [hash("a"), hash("b")], 32];
  assert.deepEqual(nearReads.filter(({ sql }) => !sql.endsWith(approximateOrder)),
    Array(3).fill({ sql: exactNearSql, values: exactParams }));
  assert.deepEqual(nearReads.filter(({ sql }) => sql.endsWith(approximateOrder)).map(({ values }) => values),
    Array(3).fill([...exactParams.slice(0, -1), 128]));

  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const { rows: [iterative] } = await query(tx, iterativeSetting);
    assert.equal(iterative?.setting, originalIterative);
    await query(tx, DISABLE_SORT);
    await memories.findDuplicates(tx, scope, batch, match, { approximateNear: true });
    const { rows: [sort] } = await query(tx, READ_SORT);
    assert.equal(sort.enable_sort, "off");
  });
});
