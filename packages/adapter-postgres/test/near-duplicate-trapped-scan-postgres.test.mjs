import assert from "node:assert/strict";
import { test } from "node:test";
import { NEAR_DUPLICATE_DISTANCE } from "../../core/src/decisions.mjs";
import { createPostgresMemoryStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "trapped-owner", namespace: null };
const sourceRef = { kind: "mcp", client: null, sessionId: null };
const vector = (x, y) => [x, y, ...Array(1534).fill(0)];
const incoming = [{ textHash: `sha256:${"f".repeat(64)}`, embedding: Float32Array.from(vector(1, 0)) }];
const match = { nearDistance: NEAR_DUPLICATE_DISTANCE };

async function insert(pool, owner, rows) {
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind)
    SELECT id, $1, id, md5(id) || md5(id), 'fact', embedding::vector, 'fixture', 'mcp'
    FROM unnest($2::text[], $3::text[]) AS input(id, embedding)`,
  [owner, rows.map(([id]) => id), rows.map(([, embedding]) => JSON.stringify(embedding))]);
}

// The index is only read for an owner with more than 2,000 rows. Historical ones count, but they are never compared.
const addHistorical = (pool, owner) => pool.query(`INSERT INTO memories
  (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, currentness)
  SELECT 'past-' || n, $1, 'past', md5('past' || n) || md5('past' || n), 'fact',
    ('[-1,' || n || repeat(',0', 1534) || ']')::vector, 'fixture', 'mcp', 'historical'
  FROM generate_series(1, 2000) AS n`, [owner]);

function recordingUnitOfWork(source) {
  const reads = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return {
        ...connection,
        async query(sql, values) {
          const result = await connection.query(sql, values);
          if (sql.includes("AS distance FROM memories")) {
            const read = sql.includes(") + 0,") ? "unindexed" : sql.includes('id COLLATE "C" DESC LIMIT') ? "exact" : "approximate";
            reads.push(`${read}:${result.rows.length}`);
          } else if (sql.includes("AS eligible FROM")) {
            reads.push(`eligible:${result.rows[0].eligible}`);
          }
          return result;
        },
      };
    },
  });
  return { uow, reads };
}

test("approximate duplicate reads fall back to exact when the index scan stops short of the owner's rows", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  // Other users' rows with the incoming vector itself. Past about 320 identical entries, the HNSW graph
  // usually holds them in a cluster with no edges out, so a scan that starts at this vector reaches nothing
  // else. Whether an edge out survives depends on how the graph was built, so this trap is not certain.
  await pool.query("INSERT INTO users (id) SELECT 'other-' || n FROM generate_series(1, 400) AS n");
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind)
    SELECT 'copy-' || n, 'other-' || n, 'copy', md5('copy' || n) || md5('copy' || n), 'fact',
      ('[1' || repeat(',0', 1535) || ']')::vector, 'fixture', 'mcp'
    FROM generate_series(1, 400) AS n`);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  // Cosine distance 1 - 1/sqrt(1.04) ≈ 0.019 from the incoming vector, inside the near-duplicate distance.
  // A cosine HNSW index leaves out zero-norm vectors, so no index scan can return "owner-zero". The owner
  // therefore always has more eligible rows than the scan returns, whatever shape the graph took.
  await insert(pool, scope.owner, [["owner-near", vector(1, 0.2)], ["owner-far", vector(0, 1)], ["owner-zero", vector(0, 0)]]);

  await addHistorical(pool, scope.owner);

  const { uow, reads } = recordingUnitOfWork(source);
  const memories = createPostgresMemoryStore();
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const exact = await memories.findDuplicates(tx, scope, incoming, match);
    assert.deepEqual(exact[0].map(({ id, match }) => [id, match]), [["owner-near", "near"]]);
    assert.ok(exact[0][0].distance > 0.019 && exact[0][0].distance < 0.02);
    reads.length = 0;

    assert.deepEqual(await memories.findDuplicates(tx, scope, incoming, match, { approximateNear: true }), exact);
    // The index scan returns fewer rows than the owner has, so an exact read that cannot use the index runs.
    // The scan returns neither owner row when the trap holds, and both indexed rows when an edge leads out.
    assert.equal(reads.length, 3);
    assert.match(reads[0], /^approximate:[012]$/);
    assert.deepEqual(reads.slice(1), ["eligible:3", "unindexed:3"]);

    const policy = await memories.readWritePolicy(tx, scope, incoming, sourceRef, "full", undefined, { approximateNear: true });
    assert.deepEqual(policy.matches, exact);
  });
});

test("approximate duplicate reads with enough rows skip the eligibility count and the exact read", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  await insert(pool, scope.owner, Array.from({ length: 200 }, (_, n) => {
    const angle = (n + 1) * Math.PI / 400;
    return [`owner-${String(n).padStart(3, "0")}`, vector(Math.cos(angle), Math.sin(angle))];
  }));

  await addHistorical(pool, scope.owner);

  const { uow, reads } = recordingUnitOfWork(source);
  const memories = createPostgresMemoryStore();
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const exact = await memories.findDuplicates(tx, scope, incoming, match);
    assert.ok(exact[0].length > 0);
    reads.length = 0;
    assert.deepEqual(await memories.findDuplicates(tx, scope, incoming, match, { approximateNear: true }), exact);
    assert.deepEqual(reads, ["approximate:128"]);
  });
});
