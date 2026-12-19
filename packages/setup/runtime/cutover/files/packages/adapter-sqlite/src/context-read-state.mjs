import { readCardGeneration } from "./document-card-rows.mjs";
import { RAW_INSPECT_EPOCH_KEY } from "./schema/inspect.mjs";
import { ownerKey, scopeKey } from "./storage-values.mjs";

/** @import { CallOptions, ContextReadSet } from "@cairn-ink/core/ports" */
/** @import { Connection } from "./storage-values.mjs" */

const inspectEpoch = "SELECT epoch FROM cairn_inspect_epochs WHERE owner_id = ? AND namespace_key = ?";

/** @param {Connection} db @param {ContextReadSet} readSet */
export function namespaceEpochs(db, { owner, namespaces }) {
  const epoch = db.prepare(inspectEpoch);
  return namespaces.map(namespace => Number(epoch.get(...scopeKey({ owner, namespace }))?.epoch ?? 1));
}

/** @param {Connection} db @param {ContextReadSet} readSet */
export function namespaceCardGenerations(db, { owner, namespaces }) {
  return namespaces.map(namespace => readCardGeneration(db, { owner, namespace }));
}

/** @param {Connection} db @param {ContextReadSet} readSet */
export function contextEpochs(db, readSet) {
  const { owner } = readSet;
  const raw = Number(db.prepare(inspectEpoch).get(ownerKey(owner), RAW_INSPECT_EPOCH_KEY)?.epoch ?? 0);
  const row = db.prepare(`SELECT (SELECT epoch FROM cairn_suppression_epochs WHERE owner_id = ?) AS epoch,
    EXISTS (SELECT 1 FROM cairn_suppression_facts WHERE owner_id = ? AND json_extract(body, '$.kind') = 'text'
      AND json_type(body, '$.text.maskedSpans') = 'integer' AND json_extract(body, '$.text.maskedSpans') > 0) AS marked`)
    .get(owner, owner);
  return { canonical: namespaceEpochs(db, readSet), suppression: String(row?.epoch ?? "0"), raw, marked: row?.marked === 1 };
}

/** @param {CallOptions} options @param {() => number} monotonicMs */
export function contextDeadline({ signal, deadlineAtMs = Infinity }, monotonicMs) {
  return () => Boolean(signal?.aborted) || monotonicMs() >= deadlineAtMs;
}
