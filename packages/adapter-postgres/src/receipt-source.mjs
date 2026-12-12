import { CoreError } from "../../core/src/index.mjs";
import { cleanContent, receiptExcerpt } from "../../core/src/privacy/text.mjs";
import { filterSources, hasRawFence } from "./capture-source.mjs";
import { FORGOTTEN_RECEIPT } from "./memory-rows.mjs";
import { readRawSpanFacts, readVisibilityFacts } from "./memory-visibility.mjs";
import { rawSpanFilter } from "./raw-import.mjs";
import { visiblePostgresRawCorrections } from "./raw-read.mjs";
import { conversationSessions } from "./raw-session.mjs";
import { createRetainedReceiptVerdict } from "./raw-visibility.mjs";

/** @import { CaptureMessage } from "../../core/src/ports/capture.d.ts" */
/** @import { Receipt, Scope } from "../../core/src/ports/common.d.ts" */
/** @import { CaptureOptions } from "./capture.d.mts" */
/** @import { Proof, Signer } from "./capture-source.mjs" */
/** @import { VisibilityFactReader } from "./memory-visibility.mjs" */
/** @typedef {import("./driver.mjs").Connection["query"]} Query */

/**
 * @param {Query} query @param {Scope} scope @param {Receipt} receipt
 * @param {Signer | undefined} signer @param {CaptureOptions["hashSessionKey"]} hashSessionKey
 * @param {readonly CaptureMessage[]} [admitted]
 * @param {{times: (number | null)[], proofs: Proof[]}} [lease]
 * @param {VisibilityFactReader} [readFact]
 * @param {boolean} [retained] The address already passed the stored receipt delivery check.
 * @param {import("./raw-visibility.mjs").RawReadOptions["fingerprintKeys"]} [fingerprintKeys]
 */
export async function assertReceiptSource(query, scope, receipt, signer, hashSessionKey, admitted = [], lease, readFact, retained = false,
  fingerprintKeys) {
  const { client, sessionId, messageId, role } = receipt;
  const source = { scope, client, sessionId };
  if (await hasRawFence(query, source)) throw new CoreError("lineage_fenced");
  const messages = admitted.filter(message => message.id === messageId && message.role === role && message.content !== "");
  const sessions = await conversationSessions(query, scope, source);
  const params = [scope.owner, sessions.map(session => session.client), sessionId, messageId];
  const address = "user_id = $1 AND client = ANY($2::text[]) AND session_id = $3 AND message_id = $4";
  const { rows: tombstones } = await query(FORGOTTEN_RECEIPT, [...params, client]);
  if (tombstones.length) throw new CoreError("suppressed");
  if (scope.namespace === null) {
    const { rows } = await query(`SELECT ${retained ? "id, " : ""}client, role, content,
      floor(EXTRACT(EPOCH FROM occurred_at) * 1000)::text AS occurred_at_ms
      FROM raw_messages WHERE ${address}`, params);
    const facts = rows.length ? await readRawSpanFacts(query, scope, messageId) : [];
    const excerptFacts = retained
      ? (await readVisibilityFacts(query, scope.owner, { textOnly: true })).filter(({ fact }) => fact.namespace == null)
      : [];
    const excerptVerdict = excerptFacts.length ? createRetainedReceiptVerdict(scope, excerptFacts,
      { hashSessionKey, fingerprintKeys }) : undefined;
    // An address with no archived turn has no text to compare against marked facts.
    if (!rows.length && excerptVerdict?.hasMaskedFacts) throw new CoreError("suppressed");
    /** @type {ReturnType<typeof createRetainedReceiptVerdict> | undefined} */
    let rawVerdict;
    for (const row of rows) {
      const occurredAtMs = row.occurred_at_ms === null ? null : Number(row.occurred_at_ms);
      if (row.role !== role || !row.content || (occurredAtMs !== null && !Number.isSafeInteger(occurredAtMs))) {
        throw new CoreError("suppressed");
      }
      const message = { id: messageId, role, occurredAtMs, content: row.content };
      const spanBlocked = rawSpanFilter(facts, { ...source, client: row.client }, hashSessionKey);
      // The receipt cites the stored message regardless of the excerpt it carries.
      if (spanBlocked(message, row.content.length)) throw new CoreError("suppressed");
      if (excerptVerdict && !await excerptVerdict.visible({ ...source, client: row.client, messageId, occurredAtMs,
        content: receiptExcerpt(cleanContent(row.content)) })) throw new CoreError("suppressed");
      if (retained) {
        const original = { client: row.client, sessionId, messageId, role, occurredAtMs, content: row.content,
          ref: { type: /** @type {const} */ ("raw"), id: row.id, namespace: null } };
        if (excerptVerdict?.hasMaskedFacts && !await excerptVerdict.visible(original)) throw new CoreError("suppressed");
        /** @type {boolean | undefined} */
        let originalVisible;
        const checked = await visiblePostgresRawCorrections(query, scope.owner, [original], {
          // Called only for correction versions. Raw delivery also checks the original.
          async visible(candidate) {
            if (!rawVerdict) {
              const rawFacts = (await readVisibilityFacts(query, scope.owner, { rawSpans: true }))
                .filter(({ fact }) => fact.namespace == null);
              rawVerdict = createRetainedReceiptVerdict(scope, rawFacts, { hashSessionKey, fingerprintKeys });
            }
            originalVisible ??= await rawVerdict.visible(original);
            return originalVisible && await rawVerdict.visible(candidate);
          },
        });
        if (!checked.length) throw new CoreError("suppressed");
      }
      messages.push(message);
    }
  }
  const times = [...messages.map(message => message.occurredAtMs), ...(lease?.times ?? [])];
  if (!times.length && retained) times.push(receipt.occurredAtMs);
  if (!times.length) throw new CoreError("suppressed");
  const proofs = signer ? await signer(source, messages) : [];
  await filterSources(query, source, times, proofs && [...proofs, ...(lease?.proofs ?? [])],
    "assert", signer, hashSessionKey, false, messages, readFact);
}

/** @param {Query} query @param {Scope} scope @param {Receipt} receipt @param {Signer | undefined} signer
 * @param {CaptureOptions["hashSessionKey"]} hashSessionKey @param {VisibilityFactReader} readFact
 * @param {import("./raw-visibility.mjs").RawReadOptions["fingerprintKeys"]} [fingerprintKeys] */
export async function retainedReceiptVisible(query, scope, receipt, signer, hashSessionKey, readFact, fingerprintKeys) {
  try {
    await assertReceiptSource(query, scope, receipt, signer, hashSessionKey, undefined, undefined, readFact, true, fingerprintKeys);
    return true;
  } catch (error) {
    if (error instanceof CoreError && ["suppressed", "lineage_fenced", "raw_lineage_unavailable"].includes(error.code)) return false;
    throw error;
  }
}
