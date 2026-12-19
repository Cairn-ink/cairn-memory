import { CoreError } from "../../core/src/index.mjs";
import { hostCaptureEffects } from "./host-write-context.mjs";

/** @import { Tx } from "../../core/src/ports/index.d.ts" */
/** @import { Query } from "./memory-rows.mjs" */
/** @import { FinishedCapture } from "./capture-finish.mjs" */

/** @type {WeakMap<Tx, FinishedCapture[]>} */
export const finishedInRun = new WeakMap();

/** @param {Tx} tx @param {Query} query */
export async function refreshFinishRevisions(tx, query) {
  const finishes = finishedInRun.get(tx);
  if (!finishes || hostCaptureEffects.get(tx)) return;
  const revision = await readIndexRevision(query, tx.owner);
  for (const { client, eventId, result } of finishes) {
    await query(`UPDATE capture_events SET core_result = jsonb_set(core_result, '{indexRevision}', to_jsonb($4::bigint))
      WHERE user_id = $1 AND client = $2 AND event_id = $3`, [tx.owner, client, eventId, revision]);
    result.indexRevision = revision;
  }
}

/** @param {Query} query @param {string} owner */
export async function readIndexRevision(query, owner) {
  const { rows: [row] } = await query("SELECT index_revision::text FROM core_owner_state WHERE user_id = $1", [owner]);
  const revision = Number(row?.index_revision ?? 0);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new CoreError("internal_error");
  return revision;
}
