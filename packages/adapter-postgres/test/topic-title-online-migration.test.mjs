import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { applyMigrations } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const insertTopic = "INSERT INTO topics (user_id, id, level, title, title_key) VALUES ('owner', $1, 1, $1, $1)";
const insertCard = `INSERT INTO document_cards (user_id, scope_id, id, content_hash, title, body, origin,
  source_memories, sentences, stale) VALUES ('owner', 'owner', $1, $1, $1, $1, 'import', '[]', '[]', '[]')`;
const rowCap = 512;
const isBackfill = sql => sql.includes("INSERT INTO topic_title_card_provenance");

async function setup(t, through) {
  const database = await migrationDatabase(t, { migrate: false });
  const { pool, source, migrations } = database;
  await applyMigrations(source, migrations.filter(({ id }) => id < through));
  await pool.query("INSERT INTO users (id) VALUES ('owner'), ('card-owner')");
  return database;
}

function observe(source, query) {
  return {
    async connect() {
      const connection = await source.connect();
      return { ...connection, query: (sql, values) => query(connection, sql, values) };
    },
  };
}

for (const [migration, table, write] of [
  ["0031", "topics", insertTopic],
  ["0033", "document_cards", insertCard],
]) {
  test(`${migration} leaves later ${table} writers unqueued`, migrationDbTest, async t => {
    const { pool, source, migrations } = await setup(t, migration);
    const { sql: ddl, id } = migrations.find(({ id }) => id.startsWith(migration));
    const holder = await pool.connect();
    const writer = await pool.connect();
    const started = Promise.withResolvers();
    let attempts = 0;
    let pending;
    let result;
    let elapsed;
    try {
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`);
      await writer.query("SET statement_timeout = '950ms'");
      const watched = observe(source, (connection, sql, values) => {
        const query = connection.query(sql, values);
        if (sql === ddl) {
          attempts++;
          started.resolve();
        }
        return query;
      });
      pending = applyMigrations(watched, migrations.filter(m => m.id <= id));
      await Promise.race([started.promise, pending]);
      // The first DDL request has reached the server. The holder stays open during the write.
      await delay(300);
      const begin = performance.now();
      result = await writer.query(write, ["later-writer"]).catch(error => error.code);
      elapsed = performance.now() - begin;
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      writer.release(true);
      await pending;
    }
    assert.equal(result.rowCount, 1, `later writer completed while the lock was held (result ${result})`);
    assert.ok(elapsed < 1_000, `later writer took ${elapsed} ms`);
    assert.ok(attempts > 1, "the migration retried after releasing its unsuccessful transaction");
    assert.equal((await pool.query("SELECT id FROM core_schema_migrations WHERE id = $1", [id])).rowCount, 1);
    t.diagnostic(JSON.stringify({ migration, attempts, writerMs: elapsed }));
  });
}

async function seedTopics(pool, size) {
  await pool.query(`
    INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT 'owner', lpad(i::text, 12, '0'), 1, i::text, i::text FROM generate_series(1, $1) i`, [size]);
}

test("backfill commits capped keyset batches while five writers can proceed", {
  ...migrationDbTest, timeout: 180_000,
}, async t => {
  const size = Number(process.env.CORE_PG_TOPIC_BACKFILL_ROWS ?? rowCap * 9);
  assert.ok(Number.isSafeInteger(size) && size > rowCap * 2);
  const { pool, source, migrations } = await setup(t, "0031");
  await seedTopics(pool, size);
  await pool.query(insertCard.replaceAll("'owner'", "'card-owner'"), ["delete-card"]);
  await applyMigrations(source, migrations.filter(({ id }) => id < "0032"));
  await pool.query(`
    CREATE TABLE batch_sizes (xid xid8, rows integer);
    CREATE FUNCTION count_batch_proofs() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('application_name') = 'topic title backfill test' THEN
        INSERT INTO batch_sizes SELECT pg_current_xact_id(), count(*) FROM inserted;
      END IF;
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER count_batch_proofs AFTER INSERT ON topic_title_card_provenance
      REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION count_batch_proofs();
  `);
  let started;
  let touched;
  let writes;
  const batches = [];
  const commits = [];
  const writers = await Promise.all(Array.from({ length: 5 }, () => pool.connect()));
  const backfillSource = { async connect() {
    const connection = await source.connect();
    await connection.query("SET application_name = 'topic title backfill test'");
    return connection;
  } };
  try {
    const watched = observe(backfillSource, async (connection, sql, values) => {
      if (sql === "BEGIN") {
        started = performance.now();
        touched = false;
      }
      const result = await connection.query(sql, values);
      if (isBackfill(sql)) {
        touched = true;
        if (!writes) {
          const cases = [
            ["topicInsert", insertTopic, ["concurrent-topic"]],
            ["titleUpdate", "UPDATE topics SET title = 'changed' WHERE user_id = 'owner' AND id = '000000000001'"],
            ["topicDelete", "DELETE FROM topics WHERE user_id = 'owner' AND id = '000000000002'"],
            ["cardInsert", insertCard.replaceAll("'owner'", "'card-owner'"), ["concurrent-card"]],
            ["cardDelete", "DELETE FROM document_cards WHERE scope_id = 'card-owner' AND id = 'delete-card'"],
          ];
          writes = Promise.allSettled(cases.map(async ([name, text, params], i) => {
            const begin = performance.now();
            const { rowCount } = await writers[i].query(text, params);
            const end = performance.now();
            return { name, rowCount, ms: end - begin, end };
          }));
          // Hold the first batch briefly so the independent clients overlap it.
          await delay(75);
        }
      }
      if (sql === "COMMIT" && touched) {
        const committed = performance.now();
        batches.push(committed - started);
        commits.push(committed);
      }
      return result;
    });
    await applyMigrations(watched, migrations);
    const outcomes = await writes;
    const durations = outcomes.map(outcome => {
      assert.equal(outcome.status, "fulfilled", outcome.reason?.message);
      assert.equal(outcome.value.rowCount, 1);
      return outcome.value;
    });
    const { rows: [counts] } = await pool.query(`SELECT count(*)::int AS transactions, max(rows)::int AS max_rows,
      sum(rows)::int AS rows FROM (SELECT sum(rows) AS rows FROM batch_sizes GROUP BY xid) audit`);
    const longestMs = Math.max(...batches);
    t.diagnostic(JSON.stringify({ size, ...counts, longestMs, longestUnpausedMs: Math.max(...batches.slice(1)),
      overlapBatchMs: batches[0], writes: durations.map(({ name, rowCount, ms }) => ({ name, rowCount, ms })) }));
    assert.equal(counts.transactions, batches.length);
    assert.ok(counts.max_rows <= rowCap, `${counts.max_rows} proofs inserted by one transaction`);
    assert.ok(counts.rows >= size - 1, "every seeded topic was visited or concurrently deleted");
    // A writer waits at most for the batch it overlaps; under load its reply may land after the next batch.
    // Comparing durations with the overlap batch raced by under a millisecond, so compare commit order instead:
    // a writer blocked for the whole backfill would finish only after its last batch (at least the third).
    assert.ok(commits.length >= 3, `${commits.length} backfill batches`);
    for (const { name, end } of durations) assert.ok(end <= commits[2], `${name} waited past the third backfill batch`);
  } finally {
    for (const writer of writers) writer.release(true);
  }
});

test("backfill commits its checkpoint before a later failure and resumes without recording early", migrationDbTest, async t => {
  const { pool, source, migrations } = await setup(t, "0031");
  await seedTopics(pool, rowCap + 1);
  await applyMigrations(source, migrations.filter(({ id }) => id < "0032"));
  let batches = 0;
  const interrupted = observe(source, (connection, sql, values) => {
    if (isBackfill(sql) && ++batches === 2) throw new Error("interrupted after a committed batch");
    return connection.query(sql, values);
  });
  await assert.rejects(applyMigrations(interrupted, migrations), {
    migrationId: migrations.find(({ id }) => id.startsWith("0032")).id,
  });
  assert.equal((await pool.query("SELECT id FROM core_schema_migrations WHERE id LIKE '0032%'")).rowCount, 0);
  assert.deepEqual((await pool.query("SELECT user_id, topic_id FROM topic_title_backfill_checkpoint")).rows,
    [{ user_id: "owner", topic_id: "000000000512" }]);
  await applyMigrations(source, migrations);
  assert.equal((await pool.query("SELECT count(*)::int AS total FROM topic_title_card_provenance")).rows[0].total, rowCap + 1);
  assert.equal((await pool.query("SELECT id FROM core_schema_migrations WHERE id LIKE '0032%'")).rowCount, 1);
});
