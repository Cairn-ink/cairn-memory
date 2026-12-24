import { CoreError } from "../../core/src/index.mjs";
import { namespaceKey } from "./memory-input.mjs";
import { advanceIndex } from "./memory-rows.mjs";
import { decodeVisibilityFacts, visibilityFactsSql } from "./memory-visibility.mjs";
import { chunksByBytes, denyWithheldRawText, RAW_PURGE_PAGE_BYTES } from "./raw-purge.mjs";
import { createPostgresUnitOfWork, runOperation } from "./uow.mjs";

/** @import { Scope } from "../../core/src/ports/index.d.ts" */
/** @import { StoredFact } from "../../core/src/index.mjs" */
/** @import { Connection, ConnectionSource } from "./driver.mjs" */
/** @import { MessageAddress } from "./raw-purge.mjs" */
/** @typedef {Pick<import("./raw-visibility.mjs").RawReadOptions, "fingerprintKeys" | "wholeDocuments"> & {dryRun?: boolean}} ReconcileOptions */
/** @typedef {{legacy: boolean, fact_id: string, payload_bytes: number}} FactKey */

const OWNER_PAGE = 128;
const FACT_PAGE = 128;
const FORGET_FACTS = visibilityFactsSql({ allowPendingLegacy: "true", forgetOnly: true });

/** @param {ConnectionSource} source @param {string | null} after @returns {Promise<string[]>} */
async function ownersWithForgetFacts(source, after) {
  const connection = await source.connect();
  try {
    const { rows } = await connection.query(`SELECT u.id FROM users u
      LEFT JOIN core_owner_state state ON state.user_id = u.id
      WHERE ($1::text IS NULL OR u.id > $1) AND (
        EXISTS (SELECT 1 FROM core_suppression_facts f WHERE f.user_id = u.id AND f.kind = 'text' AND f.origin = 'forget')
        OR (NOT COALESCE(state.legacy_facts_ready AND state.legacy_writes_reconciled, false) AND
          EXISTS (SELECT 1 FROM suppressions s WHERE s.user_id = u.id AND s.kind = 'text' AND s.origin = 'forget'))
      )
      ORDER BY u.id LIMIT ${OWNER_PAGE}`, [after]);
    return rows.map(({ id }) => id);
  } finally {
    await connection.release();
  }
}

/** @param {Connection["query"]} query @param {Scope} scope @param {Set<string>} counted */
function previewDenials(query, scope, counted) {
  /** @param {readonly MessageAddress[]} sources */
  return async sources => {
    const { rows } = await query(`SELECT p.client, p."sessionId", p."messageId"
      FROM jsonb_to_recordset($2::jsonb) AS p(client text, "sessionId" text, "messageId" text)
      WHERE NOT EXISTS (SELECT 1 FROM public.core_forgotten_sources d
        WHERE d.user_id = $1 AND COALESCE(':' || d.core_namespace, '') = COALESCE(':' || $3::text, '')
          AND (d.client, d.session_id, d.message_id) = (p.client, p."sessionId", p."messageId"))`,
    [scope.owner, JSON.stringify(sources), namespaceKey(scope.namespace, true)]);
    const before = counted.size;
    for (const { client, sessionId, messageId } of rows) {
      counted.add(JSON.stringify([scope.namespace, client, sessionId, messageId]));
    }
    return counted.size - before;
  };
}

/** @param {Connection["query"]} query @param {string} owner @param {ReconcileOptions} options */
async function reconcileOwner(query, owner, options) {
  let factsScanned = 0;
  let denialsAdded = 0;
  /** @type {Set<string>} */
  const counted = new Set();
  /** @type {FactKey | undefined} */
  let after;
  for (;;) {
    const { rows } = /** @type {{rows: FactKey[]}} */ (await query(`SELECT legacy, fact_id, octet_length(body::text) AS payload_bytes
      FROM (${FORGET_FACTS}) f WHERE ($2::boolean IS NULL OR (legacy, fact_id) > ($2, $3::text))
      ORDER BY legacy, fact_id LIMIT ${FACT_PAGE}`, [owner, after?.legacy ?? null, after?.fact_id ?? null]));
    if (!rows.length) return { factsScanned, denialsAdded };
    for (const chunk of chunksByBytes(rows, RAW_PURGE_PAGE_BYTES)) {
      const { rows: payloads } = await query(`SELECT f.* FROM (${FORGET_FACTS}) f
        JOIN unnest($2::boolean[], $3::text[]) AS wanted(legacy, fact_id) USING (legacy, fact_id)`,
      [owner, chunk.map(row => row.legacy), chunk.map(row => row.fact_id)]);
      const facts = decodeVisibilityFacts(payloads, owner, true);
      factsScanned += facts.length;
      /** @type {Map<Scope["namespace"], StoredFact[]>} */
      const byNamespace = new Map();
      for (const stored of facts) {
        const namespace = stored.fact.namespace ?? null;
        const group = byNamespace.get(namespace);
        if (group) group.push(stored);
        else byNamespace.set(namespace, [stored]);
      }
      for (const [namespace, group] of byNamespace) {
        const scope = { owner, namespace };
        denialsAdded += await denyWithheldRawText(query, scope, group, options,
          options.dryRun ? previewDenials(query, scope, counted) : undefined);
      }
    }
    after = rows.at(-1);
  }
}

/** Run after the forgotten-source table is deployed. Each owner is committed independently.
 * @param {ConnectionSource} source @param {ReconcileOptions} [options] */
export async function reconcilePostgresForgottenSources(source, options = {}) {
  const { dryRun = false, fingerprintKeys, wholeDocuments } = options;
  if (typeof dryRun !== "boolean" || (fingerprintKeys !== undefined && typeof fingerprintKeys !== "function")) {
    throw new CoreError("invalid_input");
  }
  const uow = createPostgresUnitOfWork(source);
  const counts = { owners: 0, factsScanned: 0, denialsAdded: 0 };
  /** @type {string | null} */
  let after = null;
  for (;;) {
    const owners = await ownersWithForgetFacts(source, after);
    if (!owners.length) return counts;
    for (const owner of owners) {
      const result = await uow.run(owner, { readOnly: dryRun }, tx => runOperation(tx, async (query, run) => {
        const result = await reconcileOwner(query, owner, { dryRun, fingerprintKeys, wholeDocuments });
        if (!dryRun && result.denialsAdded) await advanceIndex(query, owner, run);
        return result;
      }));
      counts.owners += Number(result.factsScanned > 0);
      counts.factsScanned += result.factsScanned;
      counts.denialsAdded += result.denialsAdded;
    }
    after = owners.at(-1) ?? null;
  }
}
