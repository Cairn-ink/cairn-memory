import assert from "node:assert/strict";
import { test } from "node:test";
import { factIncarnationBody, hostedV1Digest } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import {
  createPostgresDocumentCardStore, createPostgresSuppressionStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "regroup-guard-0", namespace: null };
const page = { cursor: null, limit: 50 };
const size = 16_384;
const tables = ["memories", "memory_placements", "memory_topics", "memory_forget_log", "topics", "topic_edges",
  "topic_title_sources", "card_topics", "card_placements", "document_cards", "core_memory_receipts", "raw_messages"];

async function seed(pool) {
  // Autoanalyze can hide the repeated owner-range scan before we get to EXPLAIN.
  // Keep the freshly populated tables without statistics for the entire test.
  await pool.query(tables.map(table => `ALTER TABLE ${table} SET (autovacuum_enabled = false)`).join(";"));
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  await pool.query(`INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT $1, 'topic-' || n, 1, 'Topic ' || n, 'topic ' || n FROM generate_series(0, 255) n
    UNION ALL SELECT $1, 'parent', 2, 'Parent', 'parent'`, [scope.owner]);
  // Keep a realistic row width. Very short bodies can give the original SQL a single bitmap scan.
  await pool.query(`INSERT INTO memories (id, user_id, text, kind, text_hash, embedding, embedding_model, source_kind)
    SELECT $1::text || '-archive-copy-' || n, $1, body, 'fact', encode(sha256(body::bytea), 'hex'),
      array_fill(0::real, ARRAY[1536])::vector, 'fixture', 'mcp'
    FROM (SELECT n, repeat('Topic notes ', 12) || 'Record ' || n AS body FROM generate_series(1, $2::int) n) records`,
  [scope.owner, size]);
  await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status)
    SELECT user_id, id, revision, 'filed' FROM memories`);
  await pool.query(`INSERT INTO memory_topics (user_id, memory_id, topic_id, memory_revision)
    SELECT user_id, id, 'topic-' || (row_number() OVER () % 256), revision FROM memories`);
  const { rows } = await pool.query(`SELECT tablename FROM pg_stats
    WHERE schemaname = 'public' AND tablename = ANY($1)`, [tables]);
  assert.deepEqual(rows, []);
}

// One masked receipt shared by the whole owner exercises the second regroup count at full size.
async function maskAll({ pool, source }) {
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    VALUES ('message', $1, 'fixture', 'workshop', 'log', 'user', 'The kiln contact is fixture@example.net.')`, [scope.owner]);
  await pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role)
    SELECT user_id, id, 'fixture', 'workshop', 'log', 'user' FROM memories`);
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "mask",
    text: { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 } };
  const incarnation = await sha256Hex(factIncarnationBody(fact));
  const suppressions = createPostgresSuppressionStore();
  await createPostgresUnitOfWork(source).run(scope.owner, {}, tx => suppressions.writeFact(tx, fact, incarnation));
}

function secondaryProbes(plan, inner = false, relation) {
  const table = plan["Relation Name"] ?? relation;
  const index = plan["Index Name"];
  const loops = plan["Actual Loops"];
  const probes = inner && table === "memories" && index && index !== "memories_pkey" && loops > 1
    ? [`${index} × ${loops}`] : [];
  // PostgreSQL 17 shape: the member ID array inside a member index lookup that runs once per outer row.
  if (inner && (table === "memories" || table === "memory_topics") && loops > 1 && /= ANY \(/.test(plan["Index Cond"] ?? "")) {
    probes.push(`${index} with ANY × ${loops}`);
  }
  // A bitmap index scan reports the relation on the heap scan above it.
  for (const child of plan.Plans ?? []) {
    const isInner = plan["Node Type"] === "Nested Loop" && child["Parent Relationship"] === "Inner";
    probes.push(...secondaryProbes(child, inner || isInner, table));
  }
  return probes;
}

test("Postgres topic member queries on a freshly filled owner", { ...migrationDbTest, timeout: 300_000 }, async t => {
  const db = await migrationDatabase(t);
  const { pool, source } = db;
  await seed(pool);

  async function check(name, match, read, idArrayIndex) {
    await t.test(name, async t => {
      let statement;
      const uow = createPostgresUnitOfWork({
        async connect() {
          const connection = await source.connect();
          return {
            release: connection.release,
            query(sql, values) {
              if (sql.includes(match)) statement ??= { sql, values };
              return connection.query(sql, values);
            },
          };
        },
      });
      await uow.run(scope.owner, { readOnly: true }, read);
      assert.ok(statement, "missing " + name);
      const { sql, values } = statement;
      if (idArrayIndex !== undefined) assert.equal(values[idArrayIndex].length, size);
      if (!name.startsWith("regroupSnapshot")) assert.equal(sql.includes("member_kind"), name.endsWith("mixed"));
      const { rows } = await pool.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, values);
      const [{ Plan: plan, "Execution Time": ms }] = rows[0]["QUERY PLAN"];
      t.diagnostic(`${name} ${ms} ms`);
      assert.deepEqual(secondaryProbes(plan), [], "repeated per-member index probes");
      // Bound just this statement, excluding fixture setup and the store's visibility paging.
      // The original per-member owner scan took over 3 s. Allow over 20x the fixed execution time.
      assert.ok(ms < 2_400, `${name} took ${ms} ms`);
    });
  }

  const plain = createPostgresTopicStore();
  const mixed = createPostgresTopicStore({ documentCards: createPostgresDocumentCardStore() });
  await check("regroupSnapshot", "sum(count)::text AS count", tx => plain.regroupSnapshot(tx, scope), 1);
  await check("list", "WITH direct AS (", tx => plain.list(tx, scope, page), 4);
  await check("list mixed", "WITH direct AS (", tx => mixed.list(tx, scope, page), 4);

  // Make both members queries collect the entire owner through a single parent.
  await pool.query(`INSERT INTO topic_edges (user_id, parent_id, child_id)
    SELECT user_id, 'parent', id FROM topics WHERE level = 1`);
  await check("members", "current_members AS (", tx => plain.members(tx, scope, "parent", page));
  await check("members mixed", "current_members AS (", tx => mixed.members(tx, scope, "parent", page));

  await maskAll(db);
  await check("regroupSnapshot masked", "AS original_count FROM", tx => plain.regroupSnapshot(tx, scope), 1);
});
