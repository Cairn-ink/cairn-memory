import assert from "node:assert/strict";
import test from "node:test";
import * as postgres from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("hosted certification commits 100,000 topics in capped transactions", {
  ...migrationDbTest, timeout: 120_000,
}, async t => {
  const { pool, source, migrations } = await migrationDatabase(t, { migrate: false });
  await postgres.applyMigrations(source, migrations.filter(({ id }) => id < "0029"));
  await pool.query(`
    INSERT INTO users (id) VALUES ('owner-a'), ('owner-b');
    INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT owner, id, 1, id, id
    FROM (VALUES ('owner-a'), ('owner-b')) AS owners(owner)
    CROSS JOIN generate_series(1, 50000) AS i
    CROSS JOIN LATERAL lpad(i::text, 5, '0') AS id;
    INSERT INTO card_placements (user_id, card_id, content_hash, status)
    VALUES ('owner-a', 'legacy-card-a', 'hash-a', 'unfiled'), ('owner-b', 'legacy-card-b', 'hash-b', 'unfiled');
  `);
  await postgres.applyMigrations(source, migrations);
  await pool.query(`
    CREATE TABLE certification_batches (xid xid8 NOT NULL, count integer NOT NULL);
    CREATE FUNCTION count_certifications() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO public.certification_batches
        SELECT pg_current_xact_id(), count(*) FROM certified WHERE card_sources = '[]';
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER count_certifications AFTER INSERT ON topic_title_card_provenance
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
    SELECT count(*)::int AS transactions, max(batch_size)::int AS "maxBatch", sum(batch_size)::int AS certified
    FROM (SELECT sum(count) AS batch_size FROM public.certification_batches GROUP BY xid) batches`);
  assert.deepEqual(counts, { examined: 100000, certified: 100000, skipped: { existingProof: 0, noTitle: 0 }, batches: 196 });
  assert.deepEqual(writes, { transactions: 196, maxBatch: 512, certified: 100000 });
  assert.equal(times.length, writes.transactions);
  t.diagnostic(JSON.stringify({ ...writes, longestTransactionMs: Math.max(...times) }));
});
