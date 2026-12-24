import { CoreError } from "../../core/src/index.mjs";

/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @typedef {import("./driver.mjs").Connection["query"]} Query */
/** @typedef {{client: string, sessionId: string}} Session */

/** A text that somebody asked to save has a session of its own. If its original is stored, it is a document.
 * @param {string} sessionId */
export const isSavedDocument = sessionId => sessionId.startsWith("mcp-save:");

/** The same for a row that can be without an original. @param {string} user @param {string} client @param {string} session */
export const savedDocumentSql = (user, client, session) => `(starts_with(${session}, 'mcp-save:') AND EXISTS (
  SELECT 1 FROM raw_messages r WHERE r.user_id = ${user} AND r.client IN ('mcp', ${client}) AND r.session_id = ${session}))`;

/** @param {Query} query @param {Scope} scope @param {Session} ref */
export async function rawSession(query, scope, ref) {
  if (scope.namespace !== null || ref.client === "mcp" || !ref.sessionId.startsWith("mcp-save:")) return ref;
  const { rows } = await query(`SELECT DISTINCT source_kind = 'mcp' AS explicit_save FROM memories
    WHERE user_id = $1 AND core_namespace IS NULL AND source_client = $2 AND source_session_id = $3`,
  [scope.owner, ref.client, ref.sessionId]);
  if (rows.length > 1) throw new CoreError("raw_lineage_unavailable");
  return rows[0]?.explicit_save ? { ...ref, client: "mcp" } : ref;
}

/** @param {Query} query @param {Scope} scope @param {Session} ref @returns {Promise<Session[]>} */
export async function conversationSessions(query, scope, ref) {
  const physical = await rawSession(query, scope, ref);
  if (scope.namespace !== null || physical.client !== "mcp" || !physical.sessionId.startsWith("mcp-save:")) return [ref];
  // Reverse the same explicit-save provenance check when starting from the physical address.
  const { rows } = await query(`SELECT source_client FROM memories
    WHERE user_id = $1 AND core_namespace IS NULL AND source_session_id = $2
      AND source_client IS NOT NULL AND source_client <> 'mcp'
    GROUP BY source_client HAVING bool_and(source_kind = 'mcp')`, [scope.owner, physical.sessionId]);
  const clients = new Set([ref.client, physical.client, ...rows.map(row => row.source_client)]);
  return [...clients].map(client => ({ client, sessionId: ref.sessionId }));
}

/** Resolve only the explicit-save aliases in one query for the read batch.
 * @param {Query} query @param {Scope} scope @param {readonly Session[]} refs
 */
export async function conversationSessionBatch(query, scope, refs) {
  const ids = new Set(refs.filter(ref => scope.namespace === null && ref.sessionId.startsWith("mcp-save:"))
    .map(({ sessionId }) => sessionId));
  /** @type {Map<string, Map<string, { explicit: boolean, mixed: boolean }>>} */
  const provenance = new Map();
  if (ids.size) {
    const { rows } = await query(`SELECT source_client, source_session_id,
      bool_and(source_kind = 'mcp') AS explicit, bool_or(source_kind = 'mcp') AS has_explicit
      FROM memories WHERE user_id = $1 AND core_namespace IS NULL
        AND source_session_id = ANY($2::text[]) AND source_client IS NOT NULL AND source_client <> 'mcp'
      GROUP BY source_session_id, source_client`, [scope.owner, [...ids]]);
    for (const { source_client, source_session_id, explicit, has_explicit } of rows) {
      const clients = provenance.get(source_session_id) ?? new Map();
      clients.set(source_client, { explicit, mixed: !explicit && has_explicit });
      provenance.set(source_session_id, clients);
    }
  }
  return refs.map(({ client, sessionId }) => {
    if (!ids.has(sessionId)) return { physical: client, clients: [client] };
    const known = provenance.get(sessionId);
    const logical = known?.get(client);
    if (logical?.mixed) return null;
    if (client !== "mcp" && !logical?.explicit) return { physical: client, clients: [client] };
    const aliases = [...(known ?? [])].flatMap(([alias, status]) => status.explicit ? [alias] : []);
    return { physical: "mcp", clients: [...new Set([client, "mcp", ...aliases])] };
  });
}
