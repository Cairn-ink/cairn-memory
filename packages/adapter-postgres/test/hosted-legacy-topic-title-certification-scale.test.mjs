import assert from "node:assert/strict";
import test from "node:test";
import * as postgres from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("hosted certification commits 100,000 topics in capped transactions", {
  ...migrationDbTest, timeout: 120_000,
}, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query(`
    INSERT INTO users (id) VALUES ('owner-a'), ('owner-b');
    INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT owner, id, 1, id, id
    FROM (VALUES ('owner-a'), ('owner-b')) AS owners(owner)
    CROSS JOIN generate_series(1, 50000) AS i
    CROSS JOIN LATERAL lpad(i::text, 5, '0') AS id;
    CREATE TABLE certification_batches (xid xid8 NOT NULL, count integer NOT NULL);
    CREATE FUNCTION count_certifications() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO public.certification_batches
        SELECT pg_current_xact_id(), count(*) FROM certified WHERE card_sources = '[]';
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER count_certifications AFTER UPDATE ON topic_title_card_provenance
      REFERENCING NEW TABLE AS certified FOR EACH STATEMENT EXECUTE FUNCTION count_certifications();
  `);
  const times = [];
  const watched = { async connect() {
    const connection = await source.connect();
    let start;
    return { ...connection, async query(sql, values) {
      if (sql.startsWith("BEGIN")) start = performance.now();
      const result = await connection.query(sql, values);
      if (sql === "COMMIT") times.push(performance.now() - start);
      return result;
    } };
  } };
  const counts = await postgres.certifyPostgresLegacyTopicTitles(watched, {
    acknowledgeHostedProductionBeforeCardPlacement: true,
  });
  const { rows: [writes] } = await pool.query(`
    SELECT count(DISTINCT xid)::int AS transactions, max(count) AS "maxBatch", sum(count)::int AS certified
    FROM public.certification_batches`);
  assert.deepEqual(counts, { examined: 100000, certified: 100000, skipped: { alreadyCertified: 0 }, batches: 196 });
  assert.deepEqual(writes, { transactions: 196, maxBatch: 512, certified: 100000 });
  assert.equal(times.length, writes.transactions);
  t.diagnostic(JSON.stringify({ ...writes, longestTransactionMs: Math.max(...times) }));
});
