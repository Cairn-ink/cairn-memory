/** @import { Connection, ConnectionSource } from "./driver.mjs" */

const BATCH_SIZE = 512;

/** @param {Connection} connection */
async function assertBeforeCardPlacement(connection) {
  let evidence;
  try {
    // Fence writers through COMMIT. NOWAIT also rejects in-flight placement,
    // and READ COMMITTED sees any placement that committed before these locks.
    await connection.query(`LOCK TABLE public.card_placements, public.card_topics IN SHARE MODE NOWAIT`);
    await connection.query(`LOCK TABLE public.topic_title_card_provenance IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    const { rows } = await connection.query(`
      SELECT CASE
        WHEN EXISTS (SELECT 1 FROM public.card_placements) THEN 'card placement record'
        WHEN EXISTS (SELECT 1 FROM public.card_topics) THEN 'card topic membership'
        WHEN EXISTS (SELECT 1 FROM public.topic_title_card_provenance
          WHERE card_sources <> '[]'::jsonb OR retired) THEN 'card-derived or retired title proof'
        ELSE '' END AS evidence`);
    evidence = rows[0]?.evidence;
    if (typeof evidence !== "string") throw new Error("placement guard returned no result");
  } catch (cause) {
    throw new Error("Hosted legacy title certification stopped: could not verify absence of card placement", { cause });
  }
  if (evidence) throw new Error(`Hosted legacy title certification stopped: found ${evidence}`);
}

/** @param {Connection} connection @param {boolean} initialize */
async function certifyBatch(connection, initialize) {
  await assertBeforeCardPlacement(connection);
  if (initialize) {
    // Only this hosted operation owns this checkpoint. Keep the completion
    // record so even a retry after the last COMMIT cannot re-certify a rename.
    await connection.query(`CREATE TABLE IF NOT EXISTS public.hosted_legacy_topic_title_certification (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      user_id text,
      topic_id text,
      completed boolean NOT NULL
    )`);
  }
  const { rows: [checkpoint] } = await connection.query(`
    SELECT user_id, topic_id, completed FROM public.hosted_legacy_topic_title_certification WHERE singleton`);
  if (checkpoint?.completed) return { examined: 0, certified: 0, done: true };

  // Use a separate query shape for the first batch so the continuation can
  // seek on the composite primary key. A legacy rename waits on the topic row
  // and subsequently overwrites this proof with NULL in its own transaction.
  const { rows: [batch] } = await connection.query(`
    WITH titles AS MATERIALIZED (
      SELECT user_id, id, title FROM public.topics
      ${checkpoint ? "WHERE (user_id, id) > ($1, $2)" : ""}
      ORDER BY user_id, id LIMIT ${BATCH_SIZE} FOR NO KEY UPDATE NOWAIT
    ), proofs AS (
      INSERT INTO public.topic_title_card_provenance AS prior (user_id, topic_id, card_sources)
      SELECT user_id, id, '[]'::jsonb FROM titles WHERE title IS NOT NULL
      ON CONFLICT (user_id, topic_id) DO UPDATE SET card_sources = EXCLUDED.card_sources
        WHERE prior.card_sources IS NULL AND NOT prior.retired
      RETURNING 1
    ), last_title AS (
      SELECT user_id, id FROM titles ORDER BY user_id DESC, id DESC LIMIT 1
    )
    SELECT (SELECT count(*)::int FROM titles) AS examined,
           (SELECT count(*)::int FROM proofs) AS certified, last_title.user_id, last_title.id
    FROM (VALUES (1)) AS singleton(n) LEFT JOIN last_title ON true`,
  checkpoint ? [checkpoint.user_id, checkpoint.topic_id] : []);
  const done = batch.examined < BATCH_SIZE;
  await connection.query(`
    INSERT INTO public.hosted_legacy_topic_title_certification (user_id, topic_id, completed)
    VALUES ($1, $2, $3)
    ON CONFLICT (singleton) DO UPDATE
      SET user_id = EXCLUDED.user_id, topic_id = EXCLUDED.topic_id, completed = EXCLUDED.completed`,
  [batch.user_id ?? checkpoint?.user_id ?? null, batch.id ?? checkpoint?.topic_id ?? null, done]);
  return { examined: batch.examined, certified: batch.certified, done };
}

/**
 * Run on hosted production only, after the provenance migration and before
 * enabling any card placement. The acknowledgement attests to that cutover
 * state because current database records cannot prove placement never ran.
 * Use a database role with access to all placement rows and permission to
 * create the operation's checkpoint table.
 * Retry with the same option to resume from the last committed batch. Counts
 * cover this invocation, and batches counts committed nonempty batches.
 * @param {ConnectionSource} source
 * @param {{ acknowledgeHostedProductionBeforeCardPlacement: true }} options
 */
export async function certifyPostgresLegacyTopicTitles(source, options) {
  if (options?.acknowledgeHostedProductionBeforeCardPlacement !== true) {
    throw new Error("Hosted legacy title certification requires acknowledgeHostedProductionBeforeCardPlacement: true");
  }

  const counts = { examined: 0, certified: 0, skipped: { alreadyCertified: 0 }, batches: 0 };
  const connection = await source.connect();
  let destroy = false;
  try {
    for (let initialize = true;; initialize = false) {
      try {
        await connection.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
        await connection.query("SET LOCAL search_path = pg_catalog, pg_temp");
        await connection.query("SET LOCAL row_security = off");
        await connection.query("SET LOCAL lock_timeout = '150ms'");
        await connection.query("SET LOCAL statement_timeout = '2s'");
        await connection.query("SET LOCAL idle_in_transaction_session_timeout = '3s'");
        const { examined, certified, done } = await certifyBatch(connection, initialize);
        await connection.query("COMMIT");
        counts.examined += examined;
        counts.certified += certified;
        counts.skipped.alreadyCertified += examined - certified;
        counts.batches += Number(examined > 0);
        if (done) return counts;
      } catch (error) {
        try {
          await connection.query("ROLLBACK");
        } catch {
          destroy = true;
        }
        throw error;
      }
    }
  } finally {
    await connection.release(destroy);
  }
}
