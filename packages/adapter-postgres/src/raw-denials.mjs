import { CoreError } from "../../core/src/index.mjs";
import { namespaceKey } from "./memory-input.mjs";
import { createRawFactVerdict } from "./raw-fact-verdict.mjs";
import { conversationSessions } from "./raw-session.mjs";

/** @import { StoredFact } from "../../core/src/index.mjs" */
/** @import { Scope, RawCorrectionAddress as MessageAddress } from "../../core/src/ports/index.d.ts" */
/** @import { Query } from "./memory-rows.mjs" */
/** @import { RawOptions } from "./raw-options.d.mts" */
/** @import { RawFactVerdictOptions } from "./raw-fact-verdict.mjs" */
/** @typedef {Pick<RawFactVerdictOptions, "fingerprintKeys" | "throwOnKeyFailure">} ReadKeys */
/** @typedef {Omit<MessageAddress, "messageId"> & {messageId?: string}} SourceAddress */

/** @param {Query} query @param {Scope} scope @param {readonly SourceAddress[]} addresses
 * @returns {Promise<{client: string | null, sessionId: string, messageId?: string}[]>} */
export async function resolvePurgeAddresses(query, scope, addresses) {
  /** @type {Map<string, {client: string | null, sessionId: string}[]>} */
  const sessions = new Map();
  const targets = [];
  for (const { client, sessionId, messageId } of addresses) {
    const key = JSON.stringify([client, sessionId]);
    let resolved = sessions.get(key);
    if (!resolved) {
      try {
        // The reverse lookup can omit clients with mixed save provenance.
        resolved = client === "mcp" && sessionId.startsWith("mcp-save:")
          ? [{ client: null, sessionId }]
          : await conversationSessions(query, scope, { client, sessionId });
      } catch (error) {
        if (!(error instanceof CoreError) || error.code !== "raw_lineage_unavailable" ||
            !sessionId.startsWith("mcp-save:")) throw error;
        // Ambiguous MCP save provenance requires erasing bindings across clients.
        resolved = [{ client: null, sessionId }];
      }
      sessions.set(key, resolved);
    }
    for (const address of resolved) targets.push({ ...address, messageId });
  }
  return targets;
}

/** @param {Query} query @param {Scope} scope @param {readonly SourceAddress[]} addresses */
export async function dropSourceQuantities(query, scope, addresses) {
  if (!addresses.length) return false;
  const targets = (await resolvePurgeAddresses(query, scope, addresses)).map(({ client, sessionId, messageId }) =>
    ({ client, session_id: sessionId, message_id: messageId }));
  const { rows: [result] } = await query(`WITH removed AS (
    DELETE FROM core_quantity_ledger l
    USING jsonb_to_recordset($2::jsonb) AS target(client text, session_id text, message_id text)
    WHERE l.user_id = $1 AND l.core_namespace IS NULL
      AND l.source_session_id = target.session_id
      AND (target.client IS NULL OR l.source_client = target.client)
      AND (target.message_id IS NULL OR l.source_message_id = target.message_id)
    RETURNING 1
  ) SELECT EXISTS (SELECT 1 FROM removed) AS changed`, [scope.owner, JSON.stringify(targets)]);
  return result.changed;
}

/** @param {Query} query @param {Scope} scope @param {readonly MessageAddress[]} sources */
export async function denyForgottenSources(query, scope, sources) {
  if (!sources.length) return 0;
  const { rows } = await query(`INSERT INTO public.core_forgotten_sources
      (user_id, core_namespace, client, session_id, message_id)
    SELECT $1, $3, p.client, p."sessionId", p."messageId"
    FROM jsonb_to_recordset($2::jsonb) AS p(client text, "sessionId" text, "messageId" text)
    ON CONFLICT DO NOTHING RETURNING 1`, [scope.owner, JSON.stringify(sources), namespaceKey(scope.namespace, true)]);
  return rows.length;
}

/** @param {RawOptions["fingerprintKeys"]} fingerprintKeys @returns {ReadKeys} */
export function archiveDenialKeys(fingerprintKeys) {
  return {
    throwOnKeyFailure: true,
    fingerprintKeys: async owner => (await fingerprintKeys?.(owner) ?? []).map(({ key }) => key),
  };
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawFactVerdictOptions} keys */
export function forgottenSourceFilter(scope, facts, keys) {
  const forget = forgetTextFacts(scope, facts);
  if (!forget.length) return undefined;
  const verdict = createRawFactVerdict(scope, forget, keys);
  /** @param {Parameters<typeof verdict>[0]} source @param {boolean} [positiveOnly] */
  const denies = async (source, positiveOnly = false) => {
    const result = await verdict(source, positiveOnly);
    return positiveOnly ? result === "withheld" : result !== "visible";
  };
  return denies;
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts */
export function forgetTextFacts(scope, facts) {
  return facts.filter(({ fact }) =>
    fact.kind === "text" && fact.origin === "forget" && (fact.namespace ?? null) === scope.namespace);
}
