import { CoreError, missingMaskComparisonEvidence } from "../../core/src/index.mjs";
import { toPostgresError } from "./errors.mjs";
import { buildFactStorage, canonicalDigests, matchesFactSlot } from "./facts.mjs";
import { decodeCoreFact, readCreatedAtMs, readEpoch } from "./memory-visibility.mjs";
import { denyWithheldRawText } from "./raw-purge.mjs";
import { createRawFingerprintMemo, createScannedMessages } from "./raw-text-fingerprints.mjs";
import { createSuppressionReads } from "./suppression-read.mjs";
import { requireLiveRun, runOperation } from "./uow.mjs";

/** @import { SuppressionStore } from "../../core/src/ports/privacy.d.ts" */
/** @import { FactMatchPolicy } from "../../core/src/index.mjs" */
/** @typedef {Pick<FactMatchPolicy, "hashSessionKey" | "vectorSuppression"> &
 * Pick<import("./raw-visibility.mjs").RawReadOptions, "fingerprintKeys"> & {
 *   textMarks?: boolean, sessionRefs?: "plain" | "hashed", allowNonNullNamespace?: boolean, lineageSecret?: string,
 *   explicitSaveGraceMs?: number
 * } & Pick<import("./raw-options.mjs").RawOptions, "keepSiblingMemories" | "wholeDocuments"> &
 *   {scannedMessages?: import("./raw-text-fingerprints.mjs").ScannedMessages}} SuppressionOptions */

const HEX64 = /^[0-9a-f]{64}$/u;
const CREATED_AT_US = "trunc(EXTRACT(EPOCH FROM created_at) * 1000000)::text AS created_at_us";
const SELECT_SLOT = `SELECT fact_id, slot, slot_hash, incarnation, epoch::text, ${CREATED_AT_US},
  action_id, kind, mode, origin, body FROM core_suppression_facts WHERE user_id = $1 AND slot_hash = ANY($2::text[])`;
const ADVANCE_OWNER = `INSERT INTO core_owner_state (user_id, fact_epoch, index_revision) VALUES ($1, 1, 1)
  ON CONFLICT (user_id) DO UPDATE SET fact_epoch = core_owner_state.fact_epoch + 1,
  index_revision = core_owner_state.index_revision + 1 RETURNING fact_epoch::text, index_revision::text`;
const ADVANCE_FACT_EPOCH = `UPDATE core_owner_state SET fact_epoch = fact_epoch + 1
  WHERE user_id = $1 RETURNING fact_epoch::text`;
const insertFact = (/** @type {string} */ body) => `INSERT INTO core_suppression_facts (
    user_id, fact_id, slot, slot_hash, incarnation, action_id, epoch, origin, kind, mode, body, embedding, shingles, key_id
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ${body}, $12, $13, $14) RETURNING ${CREATED_AT_US}`;
const INSERT_FACT = insertFact("$11");
// People ask for the new text first, and then for the old one to be forgotten. The database's clock decides, as for created_at.
const INSERT_FORGET = insertFact(`$11::jsonb || jsonb_build_object('explicitSaveExemptAfterUs',
    (trunc(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000) - 1000 * $15::bigint)::text)`);
const INSERT_DIGESTS = `INSERT INTO core_fact_digests (user_id, fact_id, alg, value, pipeline, redaction_version, key_id, label)
  SELECT $1, $2, * FROM unnest($3::text[], $4::text[], $5::text[], $6::integer[], $7::text[], $8::text[])`;

/** @param {import("./driver.mjs").Connection["query"]} query
 * @param {{indexStart?: bigint}} run @param {string} owner
 */
async function advanceFactEpoch(query, run, owner) {
  const firstAdvance = run.indexStart === undefined;
  const { rows: [state] } = await query(firstAdvance ? ADVANCE_OWNER : ADVANCE_FACT_EPOCH, [owner]);
  if (firstAdvance) run.indexStart = readEpoch(state?.index_revision, 1n) - 1n;
  return readEpoch(state?.fact_epoch, 1n);
}

/** @param {Parameters<SuppressionStore["writeFact"]>[0]} tx
 * @param {Parameters<SuppressionStore["writeFact"]>[1]} fact
 * @param {string} incarnation @param {SuppressionOptions} options @param {string} [forgetText]
 */
async function writeFact(tx, fact, incarnation, options, forgetText) {
  requireLiveRun(tx, true);
  try {
    if (fact?.owner !== tx.owner) throw new CoreError("internal_error");
  } catch {
    throw new CoreError("internal_error");
  }

  if (typeof incarnation !== "string" || !HEX64.test(incarnation)) throw new CoreError("invalid_input");
  const stored = await buildFactStorage(fact).catch((error) => {
    const mapped = toPostgresError(error);
    throw mapped.code === "invalid_window" ? new CoreError("invalid_input") : mapped;
  });
  const { owner } = stored;
  // A proxy can report a different owner when storage snapshots its own fields.
  if (owner !== tx.owner) throw new CoreError("internal_error");
  if (options.sessionRefs === "hashed" && stored.fact.kind === "session" && "sessionId" in stored.fact.session) {
    throw new CoreError("invalid_input");
  }

  return runOperation(tx, (query, run) => {
    run.forgottenText = undefined;
    return storeFact(query, run, stored, incarnation, options, forgetText);
  });
}

/** Store a prepared fact inside the caller's operation.
 * @param {import("./driver.mjs").Connection["query"]} query @param {import("./uow.mjs").Run} run
 * @param {Awaited<ReturnType<typeof buildFactStorage>>} stored
 * @param {string} incarnation @param {SuppressionOptions} [options] @param {string} [forgetText] */
export async function storeFact(query, run, stored, incarnation, options = {}, forgetText) {
  const { owner, slot, slotHash, historicalSlot, historicalSlotHash } = stored;
  const hashes = historicalSlotHash === null ? [slotHash] : [slotHash, historicalSlotHash];
  const { rows } = await query(SELECT_SLOT, [owner, hashes]);
  const existing = rows.find(row => row.slot_hash === slotHash) ?? rows.find(row => {
    if (row.slot !== historicalSlot) throw new CoreError("internal_error");
    // The historical hash can select an unrelated digest domain. Check its body first.
    return matchesFactSlot(decodeCoreFact(row, owner).fact, slot);
  });
  if (existing) {
    const { fact_id: factId, slot: existingSlot, incarnation: existingIncarnation, epoch, created_at_us } = existing;
    if (existingSlot !== (existing.slot_hash === slotHash ? slot : historicalSlot) || typeof factId !== "string" || !factId ||
      typeof existingIncarnation !== "string" || !HEX64.test(existingIncarnation)) throw new CoreError("internal_error");
    if (existingIncarnation !== incarnation) throw new CoreError("fact_conflict");
    if (stored.fact.kind === "text" && stored.fact.text.maskedSpans !== undefined) {
      const prior = decodeCoreFact(existing, owner).fact;
      const evidence = missingMaskComparisonEvidence(prior, stored.fact);
      if (evidence) {
        await query(`UPDATE core_suppression_facts
          SET body = jsonb_set(body, '{text}', $3::jsonb || (body -> 'text'))
          WHERE user_id = $1 AND fact_id = $2`, [owner, factId, JSON.stringify(evidence)]);
        await advanceFactEpoch(query, run, owner);
      }
    }
    return { factId, epoch: readEpoch(epoch, 1n), createdAtMs: readCreatedAtMs(created_at_us), created: false };
  }

  // A new fact always gets its own epoch. Its index advance is shared with ordinary writes.
  const epoch = await advanceFactEpoch(query, run, owner);
  const factId = crypto.randomUUID();
  const { fact } = stored, { explicitSaveGraceMs = 0 } = options;
  const early = explicitSaveGraceMs > 0 && fact.kind === "text" && fact.origin === "forget" && fact.mode === "full" &&
    fact.explicitSaveExemptAfterUs === undefined;
  const { rows: [inserted] } = await query(early ? INSERT_FORGET : INSERT_FACT, [
    owner, factId, slot, slotHash, incarnation, stored.actionId, epoch.toString(), stored.origin,
    stored.kind, stored.mode, stored.body, stored.embedding, stored.shingles, stored.keyId, ...(early ? [explicitSaveGraceMs] : []),
  ]);
  const createdAtMs = readCreatedAtMs(inserted?.created_at_us);
  if (stored.kind === "text") {
    const digests = canonicalDigests(stored.digests);
    await query(INSERT_DIGESTS, [owner, factId, digests.map((d) => d.alg), digests.map((d) => d.value),
      digests.map((d) => d.pipeline), digests.map((d) => d.redactionVersion), digests.map((d) => d.keyId),
      digests.map((d) => d.label ?? d.pipeline)]);
  }
  if (stored.fact.kind === "text" && stored.fact.origin === "forget") {
    const forgetTexts = forgetText === undefined ? undefined : new Map([[factId, forgetText]]);
    // Purge reads current rows after fencing, so only content-derived evidence is reusable.
    const fingerprints = run.forgetFingerprints = createRawFingerprintMemo();
    const scanned = run.scannedMessages = forgetText === undefined || options.scannedMessages?.has(forgetText) ? options.scannedMessages
      : createScannedMessages([forgetText]);
    // The live keyed forget can be retried by its caller when the owner's signer is unavailable.
    await denyWithheldRawText(query, { owner, namespace: stored.fact.namespace ?? null },
      [{ fact: stored.fact, factId, incarnation, epoch, createdAtMs }],
      { ...options, throwOnKeyFailure: forgetTexts ? "forget" : undefined }, undefined, forgetTexts, fingerprints, scanned);
  }
  return { factId, epoch, createdAtMs, created: true };
}

/** @type {SuppressionStore["epoch"]} */
async function epoch(tx, owner) {
  requireLiveRun(tx);
  if (owner !== tx.owner) throw new CoreError("internal_error");
  return runOperation(tx, async (query) => {
    const { rows } = await query("SELECT fact_epoch::text FROM core_owner_state WHERE user_id = $1", [owner]);
    if (!rows.length) return null;
    const value = readEpoch(rows[0].fact_epoch, 0n);
    return value === 0n ? null : value;
  });
}

/** @param {SuppressionOptions} [options] @returns {SuppressionStore} */
export function createPostgresSuppressionStore(options = {}) {
  return {
    acceptsForgetText: true,
    writeFact: (tx, fact, incarnation, { forgetText } = {}) => writeFact(tx, fact, incarnation, options, forgetText),
    epoch,
    ...createSuppressionReads(options),
  };
}
