import { CoreError } from "../../core/src/index.mjs";
import { filterSources, hasRawFence } from "./capture-source.mjs";
import { namespaceKey } from "./memory-input.mjs";
import { readRawSpanFacts } from "./memory-visibility.mjs";
import { rawSpanFilter } from "./raw-import.mjs";
import { conversationSessions } from "./raw-session.mjs";

/** @import { CaptureMessage } from "../../core/src/ports/capture.d.ts" */
/** @import { Receipt, Scope } from "../../core/src/ports/common.d.ts" */
/** @import { CaptureOptions } from "./capture.d.mts" */
/** @import { Proof, Signer } from "./capture-source.mjs" */
/** @import { VisibilityFactReader } from "./memory-visibility.mjs" */
/** @typedef {import("./driver.mjs").Connection["query"]} Query */
/** @typedef {Parameters<typeof filterSources>[1]} Source */

const address = "user_id = $1 AND client = ANY($2::text[]) AND session_id = $3 AND message_id = $4";

/** @param {Query} query @param {Source} source @param {string} messageId */
async function receiptAddress(query, source, messageId) {
  if (await hasRawFence(query, source)) throw new CoreError("lineage_fenced");
  const { scope, sessionId } = source;
  const sessions = await conversationSessions(query, scope, source);
  /** @type {[string, string[], string, string]} */
  const params = [scope.owner, sessions.map(session => session.client), sessionId, messageId];
  const { rows } = await query(`SELECT 1 FROM core_memory_receipts
    WHERE ${address} AND forgotten_at IS NOT NULL LIMIT 1`, params);
  if (rows.length) throw new CoreError("suppressed");
  return params;
}

/** @param {Query} query @param {Scope} scope @param {Receipt} receipt
 * @param {CaptureOptions["hashSessionKey"]} hashSessionKey @param {VisibilityFactReader} readFact */
export async function storedReceiptAddressVisible(query, scope, receipt, hashSessionKey, readFact) {
  const { client, sessionId, messageId, occurredAtMs } = receipt;
  if (!client || !sessionId || !messageId || (occurredAtMs !== null && !Number.isFinite(occurredAtMs))) return false;
  const source = { scope, client, sessionId };
  try {
    const params = await receiptAddress(query, source, messageId);
    const { rows } = await query(`SELECT 1 FROM public.core_forgotten_sources
      WHERE ${address} AND COALESCE(':' || core_namespace, '') = COALESCE(':' || $5::text, '') LIMIT 1`,
    [...params, namespaceKey(scope.namespace, true)]);
    if (rows.length || (await readRawSpanFacts(query, scope, messageId)).length) return false;
    // A stored receipt proves its address. Without the source message we cannot
    // prove its time against a window or resolve lineage that needs new proofs.
    await filterSources(query, source, [undefined], [], "assert", undefined, hashSessionKey, false, undefined, readFact);
    return true;
  } catch (error) {
    if (error instanceof CoreError &&
        (error.code === "suppressed" || error.code === "lineage_fenced" || error.code === "raw_lineage_unavailable")) return false;
    throw error;
  }
}

/**
 * @param {Query} query @param {Scope} scope @param {Receipt} receipt
 * @param {Signer | undefined} signer @param {CaptureOptions["hashSessionKey"]} hashSessionKey
 * @param {readonly CaptureMessage[]} [admitted]
 * @param {{times: (number | null)[], proofs: Proof[]}} [lease]
 * @param {VisibilityFactReader} [readFact]
 */
export async function assertReceiptSource(query, scope, receipt, signer, hashSessionKey, admitted = [], lease, readFact) {
  const { client, sessionId, messageId, role } = receipt;
  const source = { scope, client, sessionId };
  const params = await receiptAddress(query, source, messageId);
  const messages = admitted.filter(message => message.id === messageId && message.role === role && message.content !== "");
  if (scope.namespace === null) {
    const { rows } = await query(`SELECT client, role, content, floor(EXTRACT(EPOCH FROM occurred_at) * 1000)::text AS occurred_at_ms
      FROM raw_messages WHERE ${address}`, params);
    const facts = rows.length ? await readRawSpanFacts(query, scope, messageId) : [];
    for (const row of rows) {
      const occurredAtMs = row.occurred_at_ms === null ? null : Number(row.occurred_at_ms);
      if (row.role !== role || !row.content || (occurredAtMs !== null && !Number.isSafeInteger(occurredAtMs))) {
        throw new CoreError("suppressed");
      }
      const message = { id: messageId, role, occurredAtMs, content: row.content };
      const spanBlocked = rawSpanFilter(facts, { ...source, client: row.client }, hashSessionKey);
      // The receipt cites the stored message regardless of the excerpt it carries.
      if (spanBlocked(message, row.content.length)) throw new CoreError("suppressed");
      messages.push(message);
    }
  }
  const times = [...messages.map(message => message.occurredAtMs), ...(lease?.times ?? [])];
  if (!times.length) throw new CoreError("suppressed");
  const proofs = signer ? await signer(source, messages) : [];
  await filterSources(query, source, times, proofs && [...proofs, ...(lease?.proofs ?? [])],
    "assert", signer, hashSessionKey, false, messages, readFact);
}
