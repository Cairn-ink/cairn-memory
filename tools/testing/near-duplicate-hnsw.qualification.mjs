import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { NEAR_DUPLICATE_DISTANCE, SUPPRESSION_DISTANCE } from "../../packages/core/src/decisions.mjs";
import { createPostgresMemoryStore, createPostgresUnitOfWork } from "../../packages/adapter-postgres/src/index.mjs";
import { migrationDatabase } from "../../packages/adapter-postgres/test/migration-database.mjs";

// Run explicitly against a disposable Postgres installation with vector and pgroonga.
assert.ok(process.env.CORE_PG_TEST_URL, "Set CORE_PG_TEST_URL to a Postgres instance that permits creating databases.");

const ROWS = Number(process.argv[2] ?? 20_000);
assert.ok(ROWS === 20_000 || ROWS === 44_000, "Choose 20000 or 44000 memories.");
const SAMPLES = 512;
const DIMENSIONS = 1536;
const scope = { owner: "near-duplicate-qualification", namespace: null };
const nearQuery = "embedding <=> $3::vector AS distance FROM memories";

let seed = 0x805a97c1;
function signedVector() {
  return Float32Array.from({ length: DIMENSIONS }, () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed & 1 ? 1 : -1;
  });
}

function incomingVector(base, distance) {
  const noise = signedVector();
  const projection = noise.reduce((dot, value, i) => dot + value * base[i], 0) / DIMENSIONS;
  const cosine = 1 - distance;
  const noiseScale = Math.sqrt((1 - cosine ** 2) / (1 - projection ** 2));
  return base.map((value, i) => cosine * value + noiseScale * (noise[i] - projection * value));
}

async function seedOwner(pool) {
  const client = await pool.connect();
  const samples = [];
  try {
    const { rows: [{ definition }] } = await client.query(
      "SELECT pg_get_indexdef('memories_embedding_idx'::regclass) AS definition");
    await client.query("DROP INDEX memories_embedding_idx");
    await client.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
    await client.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
    for (let offset = 0; offset < ROWS; offset += 200) {
      const ids = [];
      const vectors = [];
      for (let i = offset; i < offset + 200; i += 2) {
        const base = signedVector();
        // Nearby sibling rows exercise set recall as well as recall of the nearest row.
        const sibling = base.map((value, j) => j < 8 ? -value : value);
        ids.push(String(i), String(i + 1));
        vectors.push(JSON.stringify([...base]), JSON.stringify([...sibling]));
        if (samples.length < SAMPLES && (offset < SAMPLES / 2 || i % 34 === 0)) {
          samples.push({ id: String(i), base });
        }
      }
      await client.query(`INSERT INTO memories (id, user_id, text, kind, text_hash, embedding, embedding_model, source_kind)
        SELECT id, $1, 'Synthetic memory ' || id, 'fact', repeat(md5(id), 2), embedding::vector, 'synthetic', 'mcp'
        FROM unnest($2::text[], $3::text[]) AS input(id, embedding)`, [scope.owner, ids, vectors]);
    }
    console.error(`Inserted ${ROWS} rows. Building memories_embedding_idx.`);
    await client.query("SET maintenance_work_mem = '256MB'");
    await client.query(definition);
    await client.query("RESET maintenance_work_mem");
    await client.query("ANALYZE memories");
  } finally {
    client.release();
  }
  assert.equal(samples.length, SAMPLES);
  return samples.map(({ id, base }, i) => ({ id, embedding: incomingVector(base, 0.12 * i / (SAMPLES - 1)) }));
}

function median(values) {
  const ordered = [...values].sort((a, b) => a - b);
  return (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2;
}
const cleanup = [];
try {
  const { pool, source } = await migrationDatabase({ after: fn => cleanup.push(fn) });
  const samples = await seedOwner(pool);
  const memories = createPostgresMemoryStore();
  let explain = false;
  let measurement;
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return {
        ...connection,
        async query(sql, values) {
          if (!sql.includes(nearQuery)) return connection.query(sql, values);
          if (explain) {
            const { rows } = await connection.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, values);
            measurement.plan = rows.map(row => row["QUERY PLAN"].replace(/'\[[^']+\]'::vector/g, "'[vector omitted]'::vector")).join("\n");
          }
          const start = performance.now();
          const result = await connection.query(sql, values);
          measurement.queryMs = performance.now() - start;
          measurement.nearest = result.rows[0]?.distance;
          return result;
        },
      };
    },
  });

  async function read(sample, approximateNear) {
    measurement = {};
    const start = performance.now();
    const [matches] = await uow.run(scope.owner, { readOnly: true }, tx => memories.findDuplicates(tx, scope,
      [{ textHash: "sha256:" + "f".repeat(64), embedding: sample.embedding }],
      { nearDistance: SUPPRESSION_DISTANCE }, { approximateNear }));
    return { ...measurement, readMs: performance.now() - start, matches };
  }

  const first = {};
  for (const [label, approximate] of [["exact", false], ["approximate", true]]) {
    const { queryMs, readMs, nearest } = await read(samples[0], approximate);
    first[label] = { queryMs, readMs, nearest };
  }
  explain = true;
  const { plan: exactPlan } = await read(samples[0], false);
  const { plan: approximatePlan } = await read(samples[0], true);
  explain = false;
  if (!/Index Scan using memories_embedding_idx/.test(approximatePlan)) {
    console.error(JSON.stringify({ ownerRows: ROWS, exactPlan, approximatePlan }, null, 2));
    assert.fail("The approximate plan did not use memories_embedding_idx.");
  }

  for (const sample of samples.slice(0, 16)) {
    await read(sample, false);
    await read(sample, true);
  }

  const missing = [];
  const extra = [];
  const distances = [];
  let exactNearPairs = 0;
  let exactSuppressionPairs = 0;
  const warm = { exact: [], approximate: [] };
  for (const [i, sample] of samples.entries()) {
    const approximateFirst = i % 2 === 1;
    const firstRead = await read(sample, approximateFirst);
    const secondRead = await read(sample, !approximateFirst);
    const [exact, approximate] = approximateFirst ? [secondRead, firstRead] : [firstRead, secondRead];
    warm.exact.push(exact);
    warm.approximate.push(approximate);
    distances.push(exact.nearest);
    exactNearPairs += exact.matches.filter(match => match.distance <= NEAR_DUPLICATE_DISTANCE).length;
    exactSuppressionPairs += exact.matches.length;
    for (const [from, to, differences] of [[exact, approximate, missing], [approximate, exact, extra]]) {
      const otherIds = new Set(to.matches.map(match => match.id));
      for (const { id, distance } of from.matches) {
        if (!otherIds.has(id)) differences.push({ incoming: i, seed: sample.id, id, distance });
      }
    }
    if ((i + 1) % 64 === 0) console.error(`Compared ${i + 1}/${SAMPLES} incoming vectors.`);
  }

  const result = {
    ownerRows: ROWS, incoming: SAMPLES,
    nearest: {
      min: Math.min(...distances), max: Math.max(...distances),
      atOrBelowNearThreshold: distances.filter(distance => distance <= NEAR_DUPLICATE_DISTANCE).length,
      bins: [0, 0.02, 0.04, 0.06, 0.08, 0.1].map((lower, bin) => ({
        lower, count: distances.filter(distance => Math.min(5, Math.floor(distance / 0.02)) === bin).length,
      })),
    },
    exactNearPairs, exactSuppressionPairs, missing, extra, first,
    warmP50: Object.fromEntries(Object.entries(warm).map(([name, reads]) => [name, {
      queryMs: median(reads.map(result => result.queryMs)), readMs: median(reads.map(result => result.readMs)),
    }])),
    exactPlan, approximatePlan,
  };
  console.log(JSON.stringify(result, null, 2));
  assert.ok(result.nearest.atOrBelowNearThreshold >= 200);
  // The wider forget-count window is measured too. The near-duplicate gate uses its own threshold.
  assert.equal(missing.filter(pair => pair.distance <= NEAR_DUPLICATE_DISTANCE).length, 0, "Missing old near pairs");
  assert.equal(extra.length, 0, "Extra pairs");
} finally {
  for (const close of cleanup.reverse()) await close();
}
