import { identifier } from "../../core/src/capture/validate.mjs";
import { undoImportInput } from "../../core/src/service/undo-import.mjs";
import { pauseLockedWrite } from "./capture-lock.mjs";
import { personalOwner } from "./document-card-rows.mjs";
import { deleteImportCards } from "./document-cards.mjs";
import { advanceIndex } from "./memory-rows.mjs";
import { FENCES, LINEAGE_SESSION_FACTS } from "./raw-lineage-query.mjs";
import { deleteRawCorrections } from "./raw-corrections.mjs";
import { scrubLedger } from "./raw-purge.mjs";

/** @import { ImportStore, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { Query } from "./memory-rows.mjs" */

const SESSION_CHUNK = 50;
const sessionsMatch = "user_id = $1 AND client = $2 AND session_id = ANY($3::text[])";

/** @param {Query} query @param {string} owner @param {string} client @param {string[]} ids
 * @param {string[]} keptSessions @param {string} prefix */
async function removeImportReceipts(query, owner, client, ids, keptSessions, prefix) {
  // Decide survival using receipts outside the entire import, even when undo spans several chunks.
  const { rows: [result] } = await query(`WITH targets AS MATERIALIZED (
    SELECT r.memory_id, r.session_id, r.message_id FROM core_memory_receipts r
    WHERE ${sessionsMatch} AND r.forgotten_at IS NULL AND NOT EXISTS (SELECT 1 FROM memories m
      WHERE m.user_id = r.user_id AND m.id = r.memory_id AND m.core_namespace IS NOT NULL)
  ), removed AS (
    DELETE FROM core_memory_receipts r USING targets t
    WHERE r.user_id = $1 AND r.client = $2
      AND (r.memory_id, r.session_id, r.message_id) = (t.memory_id, t.session_id, t.message_id)
      AND NOT (
        (r.session_id = ANY($4::text[]) OR EXISTS (
          SELECT 1 FROM core_forgotten_sources denied WHERE denied.core_namespace IS NULL
            AND (denied.user_id, denied.client, denied.session_id, denied.message_id) =
              (r.user_id, r.client, r.session_id, r.message_id)
        )) AND EXISTS (
          SELECT 1 FROM memories m WHERE m.user_id = r.user_id AND m.id = r.memory_id
            AND m.core_namespace IS NULL
            AND ((m.source_client = $2 AND starts_with(m.source_session_id, $5)) IS NOT TRUE OR EXISTS (
              SELECT 1 FROM core_memory_receipts surviving
              WHERE surviving.user_id = r.user_id AND surviving.memory_id = r.memory_id
                AND surviving.forgotten_at IS NULL
                AND NOT (surviving.client = $2 AND starts_with(surviving.session_id, $5))
            ))
        )
      )
    RETURNING 1
  )
  SELECT ARRAY(SELECT DISTINCT memory_id FROM targets) AS affected,
    (SELECT count(*)::int FROM removed) AS deleted`, [owner, client, ids, keptSessions, prefix]);
  return result;
}

/** @param {Query} query @param {string} owner @param {string[]} affected
 * @param {string} client @param {string} prefix */
async function removeImportMemories(query, owner, affected, client, prefix) {
  const { rows: deleted } = await query(`DELETE FROM memories m
    WHERE m.user_id = $1 AND m.core_namespace IS NULL AND m.id = ANY($2::text[])
      AND m.source_client = $3 AND starts_with(m.source_session_id, $4)
      AND NOT EXISTS (SELECT 1 FROM core_memory_receipts r
        WHERE r.user_id = m.user_id AND r.memory_id = m.id AND r.forgotten_at IS NULL)
    RETURNING m.id`, [owner, affected, client, prefix]);
  const { rows: repointed } = await query(`WITH oldest AS (
    SELECT DISTINCT ON (memory_id) memory_id, client, session_id,
      (client = $3 AND starts_with(session_id, $4)) AS from_import
    FROM core_memory_receipts WHERE user_id = $1 AND memory_id = ANY($2::text[]) AND forgotten_at IS NULL
    ORDER BY memory_id, from_import, COALESCE(core_occurred_at_ms, extract(epoch FROM occurred_at) * 1000) NULLS LAST,
      client COLLATE "C", session_id COLLATE "C", message_id COLLATE "C"
  )
  UPDATE memories m SET source_client = oldest.client, source_session_id = oldest.session_id
    FROM oldest WHERE m.user_id = $1 AND m.core_namespace IS NULL AND m.id = oldest.memory_id
      AND (NOT oldest.from_import OR (m.source_client = $3 AND starts_with(m.source_session_id, $4)))
      AND (m.source_client, m.source_session_id) IS DISTINCT FROM (oldest.client, oldest.session_id)
    RETURNING m.id`, [owner, affected, client, prefix]);
  return { deletedMemoryIds: deleted.map(({ id }) => id), memoriesRepointed: repointed.length };
}

/** @param {Query} query @param {string} owner @param {string[]} ids */
async function removeMemoryDependents(query, owner, ids) {
  for (const table of ["memory_topics", "memory_placements", "core_quantity_ledger"]) {
    await query(`DELETE FROM ${table} WHERE user_id = $1 AND memory_id = ANY($2::text[])`, [owner, ids]);
  }
  await query(`UPDATE topic_title_sources SET memory_revision = 0
    WHERE user_id = $1 AND memory_id = ANY($2::text[]) AND memory_revision <> 0`, [owner, ids]);
  await query(`DELETE FROM memory_conflicts WHERE user_id = $1
    AND (left_memory_id = ANY($2::text[]) OR right_memory_id = ANY($2::text[]))`, [owner, ids]);

  const { rows } = await query(`DELETE FROM memory_supersessions WHERE user_id = $1
    AND (previous_memory_id = ANY($2::text[]) OR replacement_memory_id = ANY($2::text[]))
    RETURNING previous_memory_id`, [owner, ids]);
  if (!rows.length) return;
  await query(`UPDATE memories m SET currentness = 'current', revision = revision + 1, updated_at = clock_timestamp()
    WHERE m.user_id = $1 AND m.core_namespace IS NULL AND m.currentness = 'historical' AND m.id = ANY($2::text[])
      AND NOT EXISTS (SELECT 1 FROM memory_supersessions s
        WHERE s.user_id = m.user_id AND s.previous_memory_id = m.id)`,
  [owner, rows.map(({ previous_memory_id }) => previous_memory_id)]);
}

/** @param {Query} query @param {string} owner @param {string} client @param {string[]} ids */
async function keptImportSessions(query, owner, client, ids) {
  // Hashed session facts have no address to compare. Legacy lineage may need any event for the client.
  const factFences = `SELECT target.session_id, NULL::text, false FROM targets target
    WHERE EXISTS (SELECT 1 ${LINEAGE_SESSION_FACTS}
      AND (body #>> '{session,sessionId}' = target.session_id OR (body -> 'session') ? 'sessionKeyHash'))`;
  const { rows: retained } = await query(`WITH targets AS (SELECT session_id FROM unnest($3::text[]) AS target(session_id)),
    fences AS (${FENCES(factFences)})
    SELECT target.session_id FROM targets target
    WHERE EXISTS (SELECT 1 FROM fences f WHERE f.session_id = target.session_id)
    OR EXISTS (SELECT 1 FROM core_memory_receipts r
      WHERE r.user_id = $1 AND r.client = $2 AND r.session_id = target.session_id AND r.forgotten_at IS NOT NULL)`,
  [owner, client, ids]);
  return retained.map(({ session_id }) => session_id);
}

/** @param {Query} query @param {Scope} scope @param {string} client @param {string[]} ids @param {string[]} keptSessions */
async function removeImportEvents(query, scope, client, ids, keptSessions) {
  const keep = new Set(keptSessions);
  const { rows: deleted } = await query(`DELETE FROM capture_events
    WHERE ${sessionsMatch} AND core_namespace IS NULL RETURNING 1`,
  [scope.owner, client, ids.filter(id => !keep.has(id))]);
  let eventMessagesBlanked = 0;
  if (keptSessions.length) {
    const result = await scrubLedger(query, scope, keptSessions.map(sessionId => ({ client, sessionId })));
    eventMessagesBlanked = result.ledgerBlanked;
    await query(`UPDATE capture_events SET "window" = NULL, raw_window_messages = NULL
      WHERE ${sessionsMatch} AND core_namespace IS NULL AND ("window" IS NOT NULL OR raw_window_messages IS NOT NULL)`,
    [scope.owner, client, keptSessions]);
  }
  return { eventsDeleted: deleted.length, eventMessagesBlanked };
}

/** @returns {ImportStore} */
export function createPostgresImportStore() {
  return {
    undo(tx, scope, input, after) {
      return pauseLockedWrite(tx, () => {
        const owner = personalOwner(tx, scope, true);
        const { client, importId } = undoImportInput(input);
        const cursor = after === null ? null : identifier(after);
        const prefix = importId + ":";
        return async (query, run) => {
          const { rows } = await query(`SELECT DISTINCT session_id COLLATE "C" AS session_id FROM capture_events
            WHERE user_id = $1 AND client = $2 AND core_namespace IS NULL AND starts_with(session_id, $3)
              AND ($4::text IS NULL OR session_id COLLATE "C" > $4)
            ORDER BY session_id LIMIT $5`, [owner, client, prefix, cursor, SESSION_CHUNK + 1]);
          const ids = rows.slice(0, SESSION_CHUNK).map(({ session_id }) => session_id);
          if (!ids.length) {
            return {
              sessions: 0, rawDeleted: 0, receiptsDeleted: 0, memoriesDeleted: 0, memoriesRepointed: 0,
              cardsDeleted: 0, amendmentsDeleted: 0, eventsDeleted: 0, eventMessagesBlanked: 0,
              next: null, deletedMemoryIds: [],
            };
          }
          const { rows: raw } = await query(`DELETE FROM raw_messages WHERE ${sessionsMatch} RETURNING id`, [owner, client, ids]);
          await deleteRawCorrections(query, owner, raw.map(row => row.id));
          await query(`DELETE FROM core_quantity_ledger WHERE user_id = $1 AND core_namespace IS NULL
            AND source_client = $2 AND source_session_id = ANY($3::text[])`, [owner, client, ids]);
          const keptSessions = await keptImportSessions(query, owner, client, ids);
          const { affected, deleted: receiptsDeleted } = await removeImportReceipts(query, owner, client, ids, keptSessions, prefix);
          const { deletedMemoryIds, memoriesRepointed } = await removeImportMemories(query, owner, affected, client, prefix);
          if (deletedMemoryIds.length) await removeMemoryDependents(query, owner, deletedMemoryIds);
          const cards = await deleteImportCards(query, owner, ids.map(sessionId => ({ client, sessionId })), deletedMemoryIds);
          const events = await removeImportEvents(query, scope, client, ids, keptSessions);
          await advanceIndex(query, owner, run);
          return {
            sessions: ids.length, rawDeleted: raw.length, receiptsDeleted,
            memoriesDeleted: deletedMemoryIds.length, memoriesRepointed, ...cards, ...events,
            next: rows.length > SESSION_CHUNK ? ids.at(-1) : null, deletedMemoryIds,
          };
        };
      });
    },
  };
}
