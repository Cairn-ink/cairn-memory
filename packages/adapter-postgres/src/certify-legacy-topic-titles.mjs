/** @import { Connection, ConnectionSource } from "./driver.mjs" */
/** @typedef {{ user_id: string, id: string }} Cursor */

const BATCH_SIZE = 512;
const BATCH_ATTEMPTS = 4;

/** @param {Connection} connection */
async function assertCertificationAllowed(connection) {
  let evidence;
  try {
    const { rows } = await connection.query(`
      SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM public.core_schema_migrations
          WHERE id = '0032_backfill_topic_title_card_provenance.sql') THEN 'migration 0032 is not recorded as applied'
        WHEN EXISTS (SELECT 1 FROM public.topic_title_card_provenance
          WHERE retired OR (jsonb_typeof(card_sources) = 'array' AND card_sources <> '[]'::jsonb))
          THEN 'found a card-derived or retired title proof'
        ELSE '' END AS evidence`);
    evidence = rows[0]?.evidence;
    if (typeof evidence !== "string") throw new Error("certification guard returned no result");
  } catch (cause) {
    throw new Error("Hosted legacy title certification stopped: could not verify migration 0032 and title provenance", { cause });
  }
  if (evidence) throw new Error(`Hosted legacy title certification stopped: ${evidence}`);
}

/** @param {Connection} connection @param {Cursor | null} cursor @param {boolean} dryRun */
async function certifyBatch(connection, cursor, dryRun) {
  await assertCertificationAllowed(connection);

  // Key share keeps the topic alive without locking its title against rewrites.
  // Title writers commit their proof alongside the title. The unique key and
  // conflict clause preserve that proof, including the legacy trigger's NULL.
  const { rows: [batch] } = await connection.query(`
    WITH titles AS MATERIALIZED (
      SELECT user_id, id, title FROM public.topics
      ${cursor ? "WHERE (user_id, id) > ($1, $2)" : ""}
      ORDER BY user_id, id LIMIT ${BATCH_SIZE} ${dryRun ? "" : "FOR KEY SHARE"}
    ), candidates AS (
      SELECT t.user_id, t.id FROM titles t
      WHERE t.title IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.topic_title_card_provenance p WHERE (p.user_id, p.topic_id) = (t.user_id, t.id)
      )
    ), proofs AS (
      ${dryRun ? "SELECT 1 FROM candidates" : `
        INSERT INTO public.topic_title_card_provenance (user_id, topic_id, card_sources)
        SELECT user_id, id, '[]'::jsonb FROM candidates
        ON CONFLICT (user_id, topic_id) DO NOTHING
        RETURNING 1`}
    ), last_title AS (
      SELECT user_id, id FROM titles ORDER BY user_id DESC, id DESC LIMIT 1
    )
    SELECT (SELECT count(*)::int FROM titles) AS examined,
           (SELECT count(*)::int FROM titles WHERE title IS NULL) AS untitled,
           (SELECT count(*)::int FROM proofs) AS certified, last_title.user_id, last_title.id
    FROM (VALUES (1)) AS singleton(n) LEFT JOIN last_title ON true`,
  cursor ? [cursor.user_id, cursor.id] : []);
  return batch;
}

/** @param {unknown} error */
function retryableBatchError(error) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "55P03" || code === "40P01";
}

/**
 * Run on hosted production only, after migration 0032 and before the new
 * engine's first card placement. The acknowledgement attests that the legacy
 * titles came from memory. Use a role that can see the entire ledger and title map.
 * A retry scans from the first key and preserves previously committed proofs.
 * With dryRun, certified counts the candidates seen by the read-only batches.
 * The batches count includes each committed batch that examined topics.
 * @param {ConnectionSource} source
 * @param {{ acknowledgeHostedProductionBeforeCardPlacement: true, dryRun?: boolean }} options
 */
export async function certifyPostgresLegacyTopicTitles(source, options) {
  if (options?.acknowledgeHostedProductionBeforeCardPlacement !== true) {
    throw new Error("Hosted legacy title certification requires acknowledgeHostedProductionBeforeCardPlacement: true");
  }

  const dryRun = options.dryRun === true;
  const counts = { examined: 0, certified: 0, skipped: { existingProof: 0, noTitle: 0 }, batches: 0 };
  const connection = await source.connect();
  /** @type {Cursor | null} */
  let cursor = null;
  let destroy = false;
  let attempts = 0;
  try {
    for (;;) {
      attempts++;
      try {
        await connection.query(`BEGIN ISOLATION LEVEL READ COMMITTED READ ${dryRun ? "ONLY" : "WRITE"}`);
        await connection.query("SET LOCAL search_path = pg_catalog, pg_temp");
        await connection.query("SET LOCAL row_security = off");
        await connection.query("SET LOCAL lock_timeout = '150ms'");
        await connection.query("SET LOCAL statement_timeout = '2s'");
        await connection.query("SET LOCAL idle_in_transaction_session_timeout = '3s'");
        const { examined, certified, untitled, user_id, id } = await certifyBatch(connection, cursor, dryRun);
        await connection.query("COMMIT");
        counts.examined += examined;
        counts.certified += certified;
        counts.skipped.existingProof += examined - untitled - certified;
        counts.skipped.noTitle += untitled;
        counts.batches += Number(examined > 0);
        if (examined < BATCH_SIZE) return counts;
        cursor = { user_id, id };
        attempts = 0;
      } catch (error) {
        try {
          await connection.query("ROLLBACK");
        } catch {
          destroy = true;
        }
        if (destroy || attempts >= BATCH_ATTEMPTS || !retryableBatchError(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * attempts));
      }
    }
  } finally {
    await connection.release(destroy);
  }
}
