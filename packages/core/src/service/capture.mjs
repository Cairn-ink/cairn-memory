import { createCaptureDeadline } from "../capture/deadline.mjs";
import { emitDiagnostic } from "../capture/model-call.mjs";
import { countTokens, MODEL_INPUT_TOKENS, MODEL_OUTPUT_TOKENS, modelRequestText } from "../capture/request-size.mjs";
import { segmentText } from "../capture/segments.mjs";
import { detach, identifier, isWellFormedText, validateDenseArray, validateObject } from "../capture/validate.mjs";
import { CoreError, isErrorCode } from "../errors.mjs";
import { plainExtractionSpec, validatePlainCandidates } from "../extraction/extraction.mjs";
import { decideWrite } from "../memory-policy/index.mjs";
import { coreFingerprintLabels, fingerprintMemoryPassages, fingerprintSigningKeyProbe,
  sha256Hex, signShingleGrams } from "../privacy/fingerprint.mjs";
import * as legacyPassages from "../privacy/legacy-passages.mjs";
import { forgetPassageMatcher, hasLegacyPassageDigest, legacyPassageMatcher,
  MAX_BOUNDARY_SIGNATURES, prepareMaskedShaRead, sentencesOf } from "../privacy/legacy-passages.mjs";
import { hasMaskEvidence } from "../privacy/mask-evidence.mjs";
import { redactCore } from "../privacy/redact.mjs";
import { cleanContent, exceedsMaskedMemoryLimit,
  normalizeForHash, prepareCoreText, prepareMemoryText, receiptExcerpt } from "../privacy/text.mjs";
import {
  passageWithholding, prepareMaskedPassageWithholding, prepareMaskedTextRead, preparePassageWithholding,
  requiresLegacyMacDomain, withholdsAnyPassage,
} from "../privacy/withholds.mjs";
import { RAW_MESSAGE_MAX_UNITS } from "../routing/card.mjs";
import { classifyDocumentMessage, isExplicitSaveRequest } from "../routing/decision.mjs";
import { captureDocumentSteps } from "./capture-documents.mjs";
import { entry, entryError, scopeOf, isHostWriteHookFailure, writeHookResult } from "./entry.mjs";
import { explicitSaveAlias } from "../routing/index.mjs";
import { pauseResult } from "./pause.mjs";
import { captureLockRetry } from "./write-lock-retry.mjs";
import { prepareMaskedWrite, validWriteEmbedding } from "./writes.mjs";

/** @import {CaptureKey, CaptureMessage, FinishItem, FinishResult, RetainedDigester, Tx} from "../ports/index.d.ts" */
/** @import {CallOptions, Scope} from "../ports/common.d.ts" */
/** @import {ModelPort, ModelRequest} from "../ports/model.d.ts" */
/** @import {SuppressionSnapshot} from "../ports/privacy.d.ts" */
/** @typedef {ReturnType<typeof createCaptureDeadline>} CaptureDeadline */
/** @typedef {Awaited<ReturnType<import("../ports/privacy.d.ts").FingerprintKeyProvider["userKey"]>>} FingerprintKey */
/** @typedef {import("./index.d.mts").MemoryServiceDeps} Deps */
/** @typedef {ReturnType<typeof prepareMessage>} CaptureSource */
/** @typedef {CaptureMessage & {document?: true}} ExtractionMessage */

/** @typedef {(digesters?: readonly RetainedDigester[]) => {
 *   lookups: RetainedDigester[], prepare: (texts: string[]) => Promise<void>
 * }} RetainedMaskEvidence */
// Capture-only helper, outside the public Raw reader declarations.
const { retainedMaskEvidence } = /** @type {typeof legacyPassages & {retainedMaskEvidence: RetainedMaskEvidence}} */ (legacyPassages);

// Engine core/capture.mjs:144 gives a plain capture a 125-second admission lease.
const DEFAULT_LEASE_MS = 125_000;
const DEFAULT_EXTRACT_MS = 30_000;
// Hosted openai.ts:83–91 leaves the output budget at the default model's 32,768 tokens.
// The port requires an explicit budget. The serialized bound also allows JSON escaping
// of 20 candidates with 600 units each, plus fields and source indices.
const HOSTED_EXTRACT_OUTPUT_TOKENS = 32_768;
// The provider budget allows 1,024 tokens for schema and framing above the local count.
const EXTRACT_FRAMING_TOKENS = 1024;
const MAX_EXTRACT_REQUESTS = 12;
// Allow a second change during recovery without letting a busy owner spin until expiry.
const MAX_FINISH_RESCREENS = 2;
// A segment request allows about one memory per this many content tokens.
const SEGMENT_TOKENS_PER_ITEM = 250;
const MAX_EXTRACT_OUTPUT_UNITS = 80_000;
// At the per-input byte limit, 32 inputs stay below the transport's total byte limit.
const EMBED_BATCH_SIZE = 32;
const EMBED_INPUT_BYTES = 8192;
const EMBED_INPUT_OVERHEAD_BYTES = 16;
const encoder = new TextEncoder();
/** @param {FingerprintKey} key */
async function sourceDomain(key) {
  return key && JSON.stringify([key.id, await fingerprintSigningKeyProbe(key.signingKey)]);
}

const rollbackLegacyAdmission = Object.freeze({});
const RAW_FALLBACK_FAILURE_CODES = new Set([
  "model_timeout", "extraction_failed", "provider_error", "invalid_model_output",
  "token_count_unavailable", "context_budget_exceeded", "embedding_failed",
  "qualification_failed", "reconciliation_failed", "classification_failed", "rationale_failed",
]);

/** @param {unknown} raw @returns {CaptureMessage} */
function validateMessage(raw) {
  const { id, role, content, occurredAtMs } = validateObject(raw, ["id", "role", "content", "occurredAtMs"]);
  if (!isWellFormedText(id) || !id || id.length > 200 ||
      (role !== "user" && role !== "assistant") || !isWellFormedText(content) || !content ||
      (occurredAtMs !== null && (typeof occurredAtMs !== "number" || !Number.isSafeInteger(occurredAtMs)))) {
    throw new CoreError("invalid_input");
  }
  return { id, role, content, occurredAtMs };
}

/** @param {string} cleanedContent */
export function prepareMessageContent(cleanedContent) {
  return redactCore(cleanedContent.normalize("NFKC"));
}

/** @param {CaptureMessage} message */
function prepareMessage(message) {
  const originalContent = message.content;
  return { message: { ...message, content: prepareMessageContent(cleanContent(originalContent)) }, originalContent };
}

/** @param {SuppressionSnapshot["passages"]} passages @param {Scope} [scope]
 * @param {{failClosed?: boolean}} [options] */
export function captureTextWithholding(passages, scope, { failClosed = true } = {}) {
  const textFacts = passages.map(({ fact }) => fact);
  if (!scope && textFacts.some(hasLegacyPassageDigest)) throw new CoreError("internal_error");
  const legacyKeyUnavailable = textFacts.some(requiresLegacyMacDomain);
  const legacyWithholds = scope && legacyPassageMatcher(scope, textFacts, { failClosed });
  // Historical aliases are used for suppression only.
  /** @param {string} originalContent @param {string} preparedContent @param {FingerprintKey | null} key */
  const matches = async (originalContent, preparedContent, key) => {
    if (legacyWithholds?.(originalContent)) return true;
    const verdict = passageWithholding(await fingerprintMemoryPassages(originalContent, preparedContent, key), textFacts);
    return verdict === true || (failClosed && verdict === "ineligible");
  };
  return { legacyKeyUnavailable, legacyWithholds, matches: textFacts.length ? matches : null };
}

/**
 * @param {CaptureSource[]} sources
 * @param {FingerprintKey | null} key
 * @param {readonly RetainedDigester[] | undefined} digesters
 */
async function retainedSourceEvidence(sources, key, digesters) {
  if (!digesters?.length) return null;
  return Promise.all(sources.map(({ originalContent, message }) =>
    fingerprintMemoryPassages(originalContent, message.content, key, undefined, digesters)));
}

/** @param {import("../ports/privacy.d.ts").PassageFingerprint[]} current
 * @param {import("../ports/privacy.d.ts").PassageFingerprint[]} retained
 */
function withRetainedSourceEvidence(current, retained) {
  // Spelling order is independent of the key. Reuse retained evidence for each spelling.
  return current.map((passage, position) => {
    const { digests, retainedShingles } = retained[position];
    return { ...passage, digests: [...passage.digests, ...digests.filter(digest => digest.label !== undefined)],
      retainedShingles };
  });
}

/**
 * @param {Scope} scope
 * @param {((key: FingerprintKey) => Promise<Awaited<ReturnType<typeof retainedSourceEvidence>>>) | null} prepared
 * @param {CaptureSource[]} sources
 * @param {number[]} positions
 * @param {SuppressionSnapshot["passages"]} passages
 * @param {FingerprintKey | null} preparedKey
 * @param {Awaited<ReturnType<typeof retainedSourceEvidence>>} preparedEvidence
 * @param {FingerprintKey | null} refreshKey
 */
async function filterScopedCaptureSources(scope, prepared, sources, positions, passages, preparedKey, preparedEvidence, refreshKey) {
  const { legacyKeyUnavailable, legacyWithholds, matches } = captureTextWithholding(passages, scope);
  if (!matches) return positions;
  const facts = passages.map(({ fact }) => fact);
  const key = refreshKey ?? preparedKey;
  if (prepared && !facts.some(requiresLegacyMacDomain)) {
    const evidence = await prepared(key);
    if (evidence) {
      preparedEvidence = evidence;
      refreshKey = null;
    }
  }
  const allowed = await Promise.all(positions.map(async index => {
    const { message, originalContent } = sources[index];
    if (preparedEvidence) {
      if (legacyWithholds?.(originalContent)) return false;
      const retained = preparedEvidence[index];
      const evidence = refreshKey ? withRetainedSourceEvidence(
        await fingerprintMemoryPassages(originalContent, message.content, refreshKey), retained) : retained;
      return !withholdsAnyPassage(evidence, facts);
    }
    return !legacyKeyUnavailable && (!message.content || !await matches(originalContent, message.content, key));
  }));
  return positions.filter((_, index) => allowed[index]);
}

/** @param {Scope} scope @param {CaptureMessage[]} messages @param {number[]} positions
 * @param {SuppressionSnapshot["passages"]} passages @param {FingerprintKey | null} fingerprintKey
 * @param {readonly RetainedDigester[] | undefined} digesters
 */
async function modelSourcePositions(scope, messages, positions, passages, fingerprintKey, digesters) {
  if (!positions.length || !passages.some(({ fact }) => hasMaskEvidence(fact))) return positions;
  const facts = passages.map(({ fact }) => fact);
  const maskedText = await prepareMaskedTextRead(scope, facts, async () => ({ fingerprintKey, digesters }),
    { allOrigins: true, legacyPassages: false });
  const allowed = await Promise.all(positions.map(async position => {
    const texts = [messages[position].content];
    const { outcome, plan } = await maskedText(texts);
    return outcome === "clear" && prepareMaskedShaRead(scope, facts, { fingerprintKey, plan })(texts) === "clear";
  }));
  return positions.filter((_, index) => allowed[index]);
}

/** @param {AbortSignal | undefined} signal @param {CaptureDeadline} [deadline] */
function checkCaptureAbort(signal, deadline) {
  deadline?.check();
  if (signal?.aborted) throw new CoreError("model_cancelled");
}

/** @param {AbortSignal | undefined} caller @param {CaptureDeadline} deadline */
function captureTransport(caller, deadline) {
  checkCaptureAbort(caller, deadline);
  const timeout = deadline.transportTimeout();
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  function check() {
    if (timeout.aborted && signal.reason === timeout.reason) throw new CoreError("model_timeout");
    checkCaptureAbort(caller, deadline);
  }
  return { signal, check };
}

/** @param {unknown} signal */
function deriveCaptureSignal(signal) {
  // Follow the original cancellation capability without reading properties from the caller's object.
  try { return signal === undefined ? undefined : AbortSignal.any([/** @type {AbortSignal} */ (signal)]); }
  catch { throw new CoreError("invalid_input"); }
}

// The local runtime's capability audit has no DOMException global. Take the intrinsic name
// getter from a reason the runtime creates itself. It throws for anything but a DOMException.
const abortReasonName = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(AbortSignal.abort().reason), "name")?.get;

/**
 * A host time limit (the reason `AbortSignal.timeout` sets) leaves the capture open for another run.
 * Any other abort reason, or a reason with its own `name`, closes it.
 * @param {AbortSignal | undefined} signal
 */
function reachedTimeLimit(signal) {
  try {
    const reason = signal?.reason;
    return typeof reason === "object" && reason !== null && abortReasonName !== undefined &&
      Reflect.apply(abortReasonName, reason, []) === "TimeoutError" && !Object.hasOwn(reason, "name");
  } catch {
    return false;
  }
}

/** @template T @param {AbortSignal} signal @param {Promise<T>} pending */
async function untilAborted(signal, pending) {
  let onAbort = () => {};
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([pending, aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

/** @typedef {{request: ModelRequest, sourceIndices: number[], policy: {sourceCount: number, itemLimit: number}}} ExtractionRequest */
/**
 * @param {ExtractionMessage[]} messages
 * @param {ModelPort} model
 * @param {(messages: ExtractionMessage[]) => ReturnType<typeof plainExtractionSpec>} spec
 */
function planExtraction(messages, model, spec) {
  /** @param {ReturnType<typeof spec>} specification */
  const measure = ({ system, input }) => countTokens(model, modelRequestText(system, input, HOSTED_EXTRACT_OUTPUT_TOKENS));
  /** @param {ReturnType<typeof spec>} specification @param {number} inputTokens
   * @param {number} start @param {number} end @param {number} [segmentTokens]
   * @returns {ExtractionRequest} */
  function buildRequest({ system, input, schema }, inputTokens, start, end, segmentTokens) {
    const maxOutputTokens = Math.min(HOSTED_EXTRACT_OUTPUT_TOKENS,
      model.contextWindow - inputTokens - EXTRACT_FRAMING_TOKENS);
    if (maxOutputTokens < MODEL_OUTPUT_TOKENS) {
      throw new CoreError("context_budget_exceeded");
    }
    const { properties: { items } } = /** @type {{properties: {items: {maxItems: number}}}} */ (schema);
    if (segmentTokens !== undefined) {
      items.maxItems = Math.min(20, Math.max(5, Math.ceil(segmentTokens / SEGMENT_TOKENS_PER_ITEM)));
    }
    const sourceCount = end - start;
    return { request: { system, input, schema, schemaName: "extract_memories", maxOutputTokens },
      sourceIndices: Array.from({ length: sourceCount }, (_, index) => start + index),
      policy: { sourceCount, itemLimit: items.maxItems } };
  }

  const whole = spec(messages);
  const wholeTokens = measure(whole);
  if (wholeTokens > MODEL_INPUT_TOKENS) {
    try {
      return segmented();
    } catch (error) {
      if (!(error instanceof CoreError) || error.code !== "context_budget_exceeded") throw error;
      // A plan that cannot fit falls back to the single request.
    }
  }
  return [buildRequest(whole, wholeTokens, 0, messages.length)];

  function segmented() {
    const inputLimit = Math.min(MODEL_INPUT_TOKENS - EXTRACT_FRAMING_TOKENS,
      model.contextWindow - EXTRACT_FRAMING_TOKENS - MODEL_OUTPUT_TOKENS);
    /** @type {ExtractionRequest[]} */
    const requests = [];
    /** @param {ReturnType<typeof spec>} specification @param {number} start @param {number} end
     * @param {number} [emptyTokens] */
    function fit(specification, start, end, emptyTokens) {
      const tokens = measure(specification);
      if (tokens > inputLimit) return null;
      const segmentTokens = emptyTokens === undefined ? undefined : Math.max(0, tokens - emptyTokens);
      const planned = buildRequest(specification, tokens, start, end, segmentTokens);
      if (!model.fits) return planned;
      let accepted;
      // The port contract counts a throw as a rejection.
      try { accepted = model.fits("extract", planned.request); } catch { accepted = false; }
      return accepted === false ? null : planned;
    }

    for (let start = 0; start < messages.length;) {
      if (requests.length === MAX_EXTRACT_REQUESTS) throw new CoreError("context_budget_exceeded");
      const message = messages[start];
      let end = start + 1;
      let batch = fit(spec([message]), start, end);
      if (!batch) {
        // Count a segment's own tokens as its request minus the same request with empty content.
        const emptyTokens = measure(spec([{ ...message, content: "" }]));
        /** @param {string} content */
        const fitSegment = content => fit(spec([{ ...message, content }]), start, end, emptyTokens);
        const segments = segmentText(message.content, content => fitSegment(content) !== null);
        if (!segments.length || requests.length + segments.length > MAX_EXTRACT_REQUESTS) {
          throw new CoreError("context_budget_exceeded");
        }
        for (const { start: from, end: to } of segments) {
          const planned = fitSegment(message.content.slice(from, to));
          if (!planned) throw new CoreError("context_budget_exceeded");
          requests.push(planned);
        }
      } else {
        while (end < messages.length) {
          const extended = fit(spec(messages.slice(start, end + 1)), start, end + 1);
          if (!extended) break;
          batch = extended;
          end++;
        }
        requests.push(batch);
      }
      start = end;
    }
    return requests;
  }
}

/**
 * @param {unknown} raw
 * @param {{sourceCount: number, itemLimit: number}} policy
 * @param {CallOptions["onDiagnostic"]} diagnostics
 * @param {NonNullable<ReturnType<typeof captureDocumentSteps>>["validateExtraction"]} [validate]
 */
function hostedCandidates(raw, policy, diagnostics, validate) {
  let output;
  try {
    output = structuredClone(raw);
    const serialized = JSON.stringify(output);
    if (typeof serialized !== "string" || serialized.length > MAX_EXTRACT_OUTPUT_UNITS) {
      throw new CoreError("invalid_model_output");
    }
  } catch {
    emitDiagnostic(diagnostics, "extract", "core_call", "output_bounds");
    throw new CoreError("invalid_model_output");
  }
  try {
    // Hosted openai.ts:101–109 checks distinct, non-empty, in-range indices.
    // Hosted ingest.ts:122–125 and index.ts:37 apply the inclusive confidence floor.
    const validated = (validate ?? validatePlainCandidates)(output, policy);
    const { items } = /** @type {{items: Array<{content: string}>}} */ (output);
    if (items.length > policy.itemLimit) {
      emitDiagnostic(diagnostics, "extract", "core_validation", "extraction_items_over_limit");
    }
    return validated
      .map((candidate, index) => ({ ...candidate, rawContent: items[index].content }))
      .filter(candidate => candidate.confidence >= 0.5);
  } catch (error) {
    const { code } = /** @type {{code: string}} */ (error);
    emitDiagnostic(diagnostics, "extract", "core_validation", code);
    throw new CoreError("invalid_model_output");
  }
}

/**
 * @param {unknown[]} outputs
 * @param {ExtractionRequest[]} requests
 * @param {CallOptions["onDiagnostic"]} diagnostics
 * @param {NonNullable<ReturnType<typeof captureDocumentSteps>>["validateExtraction"]} validate
 * @param {ExtractionMessage[]} [documentMessages] Messages in the extraction plan's index space.
 */
export function mergeExtraction(outputs, requests, diagnostics, validate, documentMessages) {
  /** @param {number} index */
  function candidatesFor(index) {
    const { policy, sourceIndices } = requests[index];
    const candidates = hostedCandidates(outputs[index], policy, diagnostics, validate);
    return candidates.map(candidate => {
      const indices = candidate.sourceIndices.map(source => sourceIndices[source]);
      let { kind } = candidate;
      if (documentMessages && (kind === "instruction" || kind === "preference") &&
          indices.every(source => documentMessages[source].document === true)) {
        emitDiagnostic(diagnostics, "extract", "core_validation", "document_instruction_as_context");
        kind = "context";
      }
      return { ...candidate, kind, sourceIndices: indices, producers: new Set([index]) };
    });
  }

  if (requests.length === 1) return candidatesFor(0);
  /** @type {Map<string, ReturnType<typeof candidatesFor>[number]>} */
  const merged = new Map();
  for (const index of requests.keys()) {
    for (const candidate of candidatesFor(index)) {
      const key = JSON.stringify([normalizeForHash(prepareCoreText(candidate.rawContent)), [...candidate.sourceIndices].sort((a, b) => a - b)]);
      const previous = merged.get(key);
      if (previous) previous.producers.add(index);
      else merged.set(key, candidate);
    }
  }
  return [...merged.values()];
}

/** Prepare all contiguous Core runs before taking the capture locks. Only
 * complete domains can prove a miss. Never reuse a verdict about earlier facts.
 * @param {string[]} spellings @param {FingerprintKey} key
 * @param {readonly RetainedDigester[]} [digesters]
 */
async function prepareSentenceEvidence(spellings, key, digesters = []) {
  /** @type {Map<string, Set<string>>} */
  const evidence = new Map();
  const retained = digesters.filter(d => d.alg === "hmac" && d.label === "core" && d.keyId !== key?.id);
  if (!key && !retained.length) return evidence;
  /** @type {Set<string>} */
  const runs = new Set();
  for (const spelling of spellings) {
    const parts = sentencesOf(redactCore(cleanContent(spelling).normalize("NFKC")));
    if (!parts) return evidence;
    for (let start = 0; start < parts.length; start++) {
      let text = "";
      for (let end = start; end < parts.length; end++) {
        const part = parts[end];
        if (text && part.spaceBefore) text += " ";
        text += part.text;
        runs.add(text);
        if (runs.size > MAX_BOUNDARY_SIGNATURES) return evidence;
      }
    }
  }
  const texts = [...runs];
  let remaining = MAX_BOUNDARY_SIGNATURES;
  if (key) {
    remaining -= texts.length;
    try {
      evidence.set(key.id, new Set(await signShingleGrams(texts, key, coreFingerprintLabels)));
    } catch {
      // A live exact fact for this key will withhold the candidate.
    }
  }
  for (const signer of retained) {
    if (remaining < texts.length) break;
    remaining -= texts.length;
    /** @type {Set<string>} */
    const values = new Set();
    try {
      for (let i = 0; i < texts.length; i += 64) {
        const batch = await Promise.all(texts.slice(i, i + 64).map(async text => signer.mac(text)));
        for (const value of batch) {
          if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) throw new CoreError("fingerprint_unavailable");
          values.add(value);
        }
      }
      evidence.set(signer.keyId, values);
    } catch {
      // Discard partial evidence, including failures on just one sentence.
    }
  }
  return evidence;
}

/**
 * @param {ReturnType<typeof hostedCandidates>} candidates
 * @param {readonly CaptureMessage[]} messages
 * @param {CaptureKey} key
 * @param {FingerprintKey} fingerprintKey
 * @param {Deps["clock"]} clock
 * @param {readonly RetainedDigester[] | undefined} digesters
 */
function prepareCaptureCandidates(candidates, messages, { client, sessionId }, fingerprintKey, clock, digesters) {
  return Promise.all(candidates.map(async candidate => {
    const { rawContent: raw, kind, confidence } = candidate;
    const content = prepareMemoryText(candidate.content);
    const historical = prepareCoreText(raw);
    if (!content || historical === "[REDACTED]" || historical.length > 600) throw new CoreError("invalid_model_output");
    if (exceedsMaskedMemoryLimit(raw)) return null;
    const { query, passages, before, earlier, originalPassages } =
      await prepareMaskedWrite(raw, content, fingerprintKey, text => clock.sha256Hex(text), digesters);
    const spellings = [...new Set([raw, historical, ...[content, ...earlier.map(({ text }) => text)].flatMap(text =>
      [text, normalizeForHash(text)])])];
    // The spelling before the mask, and what earlier mask versions stored. Something forgotten can be known by one of them only.
    const otherQueries = [...(before ? [before] : []), ...earlier.map(({ query }) => query)];
    const sentenceEvidence = await prepareSentenceEvidence(spellings, fingerprintKey, digesters);
    const { textHash, digests } = query;
    const receipts = candidate.sourceIndices.map(index => {
      const { id: messageId, role, occurredAtMs } = messages[index];
      return { client, sessionId, messageId, role, occurredAtMs };
    });
    const times = receipts.map(receipt => receipt.occurredAtMs).filter(time => time !== null);
    const sourceTime = times.length ? { createdAtMs: Math.min(Math.max(0, ...times), clock.nowMs()) } : {};
    return { item: { content, kind, confidence, textHash, ...(digests && { digests }), receipts, ...sourceTime },
      raw, spellings, sentenceEvidence, passages, before, otherQueries, originalPassages };
  }));
}

/** @typedef {{status: "withdrawn", withdrawn: Set<number>, live: Set<number>}} Withdrawal */
/** @typedef {NonNullable<Awaited<ReturnType<typeof prepareCaptureCandidates>>[number]>} PreparedCandidate */
/** @typedef {{status: "failed", code: "fingerprint_key_mismatch"}} CaptureKeyMismatch */
/**
 * @template {PreparedCandidate} T
 * @param {T[]} candidates
 * @param {SuppressionSnapshot} snapshot
 * @param {CaptureKey["scope"]} scope
 * @param {Set<string>} excludedSources
 */
function filterCaptureCandidates(candidates, snapshot, scope, excludedSources) {
  if (snapshot.blockedSession !== false || snapshot.blockedMessages.length) throw new CoreError("suppressed");
  const facts = snapshot.passages.map(({ fact }) => fact);
  if (facts.some(fact => fact?.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace)) {
    throw new CoreError("internal_error");
  }
  const legacyWithholds = legacyPassageMatcher(scope, facts);
  return candidates.filter(candidate => {
    const original = legacyWithholds?.(candidate.raw) ||
      (!candidate.before && legacyWithholds?.(candidate.item.content)) ||
      withholdsAnyPassage(candidate.originalPassages, facts);
    if (original) {
      for (const { messageId } of candidate.item.receipts) excludedSources.add(messageId);
      return false;
    }
    return true;
  });
}

/**
 * @param {PreparedCandidate[]} prepared
 * @param {CaptureKey["scope"]["owner"]} owner
 * @param {Deps} deps
 * @param {CaptureDeadline} deadline
 * @param {AbortSignal | undefined} caller
 * @param {(batch: PreparedCandidate[]) => Promise<{survivors: PreparedCandidate[]} |
 *   CaptureKeyMismatch | Withdrawal | null>} refresh
 * @returns {Promise<(PreparedCandidate & {item: FinishItem})[] | CaptureKeyMismatch | Withdrawal | {status: "paused"}>}
 */
async function embedCaptureCandidates(prepared, owner, { storage, gate, embedder }, deadline, caller, refresh) {
  if (prepared.length === 0) return [];
  if (embedder === null) throw new CoreError("capability_unavailable");
  const { model, dimensions } = embedder;
  const { signal, check } = captureTransport(caller, deadline);
  const embedded = [];
  for (let start = 0; start < prepared.length; start += EMBED_BATCH_SIZE) {
    const batch = prepared.slice(start, start + EMBED_BATCH_SIZE);
    // Every batch is its own send, so each one passes the dispatch gate.
    await gate.assertOpen(owner, "dispatch");
    check();
    let current;
    try { current = await refresh(batch); }
    catch (error) {
      // An abort while the refresh waited for its lock keeps the lock retry's answer.
      if (entryError(error).code !== "model_cancelled") check();
      throw error;
    }
    check();
    if (current === null) return /** @type {const} */ ({ status: "paused" });
    if ("status" in current) return current;
    if (!current.survivors.length) continue;
    const texts = current.survivors.map(({ item }) => normalizeForHash(item.content));
    if (texts.some(text => encoder.encode(text).byteLength + EMBED_INPUT_OVERHEAD_BYTES > EMBED_INPUT_BYTES)) {
      throw new CoreError("context_item_too_large");
    }
    let vectors;
    try {
      vectors = await untilAborted(signal, embedder.embed(texts, { signal }));
    } finally {
      check();
    }
    for (let index = 0; index < current.survivors.length; index++) {
      const { item, ...candidate } = current.survivors[index];
      const vector = Array.isArray(vectors) && vectors.length <= current.survivors.length ? vectors[index] : undefined;
      const embedding = validWriteEmbedding(vector, dimensions) ? { model, vector } : null;
      if (storage.capabilities.embeddingRequiredOnInsert && embedding === null) throw new CoreError("embedding_failed");
      embedded.push({ ...candidate, item: { ...item, embedding } });
    }
  }
  return embedded;
}

/**
 * @param {import("./entry.mjs").HookedDeps} deps
 * @returns {Pick<import("../ports/host.d.ts").MemoryService, "enqueueCapture" | "captureStatus"> & import("./index.d.mts").CaptureRunner}
 */
export function captureMethods(deps) {
  const { storage, clock, model, gate, config, diagnostics, embedder, hooks } = deps;
  const maxUnits = deps.captureMessageMaxUnits ?? RAW_MESSAGE_MAX_UNITS;
  const { uow, pause, suppressions, capture, sessionLineage, raw, keys, capabilities } = storage;
  const documents = captureDocumentSteps(deps, untilAborted, captureTransport, checkCaptureAbort);
  const rawOnly = model === null && config.rawCapture?.enabled === true && documents === undefined;
  const captureUnavailable = rawOnly
    ? capabilities.rawArchive !== true || typeof raw?.archive !== "function" || typeof capture?.admit !== "function"
    : documents?.captureUnavailable ?? (model === null || embedder === null);
  /** @param {Tx} tx @param {SuppressionSnapshot["passages"]} passages */
  const sourceWriteKey = (tx, passages) =>
    capabilities.fingerprintKey && passages.length && keys.userKeyForWrite ? keys.userKeyForWrite(tx) : null;
  // Receipt evidence also fails for a conflicting copy of an existing Raw
  // turn. Only consult it for forgotten memories, and keep model-only denials separate
  // from archive eligibility (a hidden copy can still belong in Raw).
  /** @param {Tx} tx @param {CaptureKey} key @param {CaptureMessage[]} messages
   * @param {number[]} positions @param {SuppressionSnapshot["passages"]} passages */
  async function availableReceipts(tx, key, messages, positions, passages) {
    if (!suppressions.receiptWithheld || !passages.some(({ fact }) => fact.origin === "forget" && fact.sourceMemory)) return positions;
    const { scope, client, sessionId } = key;
    const available = [];
    for (const position of positions) {
      const message = messages[position];
      const { id: messageId, role, occurredAtMs, content } = message;
      const receipt = { client, sessionId, messageId, role, occurredAtMs, excerpt: receiptExcerpt(content) };
      if (await suppressions.receiptWithheld(tx, scope, receipt, message) === false) available.push(position);
    }
    return available;
  }

  /** @param {CaptureSource[]} sources @param {FingerprintKey | undefined} initial */
  async function prepareSources(sources, initial) {
    const signer = initial ?? null;
    const domain = await sourceDomain(signer);
    const evidence = await Promise.all(sources.map(({ originalContent, message }) =>
      fingerprintMemoryPassages(originalContent, message.content, signer)));
    const bodies = sources.map(({ message, originalContent }) => [message.content, originalContent]);
    return async (/** @type {FingerprintKey} */ current) => {
      if (sources.some(({ message, originalContent }, i) =>
        message.content !== bodies[i][0] || originalContent !== bodies[i][1])) return null;
      return domain === await sourceDomain(current) ? evidence : null;
    };
  }

  return {
    enqueueCapture: entry(async (inputScope, input, options) => {
      const scope = scopeOf(inputScope);
      const signal = options?.signal;
      checkCaptureAbort(signal);
      const admit = capture?.admit;
      if (captureUnavailable || typeof admit !== "function") throw new CoreError("capability_unavailable");
      const { client: inputClient, sessionId: inputSession, eventId: inputEvent, messages } =
        validateObject(input, ["client", "sessionId", "eventId", "messages"]);
      const client = identifier(inputClient);
      const sessionId = identifier(inputSession);
      const eventId = identifier(inputEvent);
      const batch = validateDenseArray(messages, 1, 24).map(validateMessage);
      if (new Set(batch.map(message => message.id)).size !== batch.length) throw new CoreError("invalid_input");

      // All downstream positions are relative to the stored admission, including eligibility and host hooks.
      const incoming = batch.filter(message => message.content.length <= maxUnits).map(prepareMessage);
      if (!incoming.length) throw new CoreError("invalid_input");
      const prepared = incoming.map(({ message }) => message);
      // Bind omitted slots to the event without passing their text or IDs to any port.
      // Only metadata belongs in the digest. Omitted content has not been redacted.
      const omitted = [];
      for (const [position, { id, role, content, occurredAtMs }] of batch.entries()) {
        if (content.length > maxUnits) {
          omitted.push([position, await sha256Hex(JSON.stringify([id, role, occurredAtMs]))]);
        }
      }
      const payloadDigest = await clock.sha256Hex(JSON.stringify(["cairn.capture.admission.v2", client, sessionId, eventId,
        prepared.map(({ id, role, content, occurredAtMs }) => [id, role, content, occurredAtMs]),
        ...(omitted.length ? [omitted] : [])]));
      const selection = { scope, client, sessionId, eventId };
      const preparedKey = capabilities.fingerprintKey && !keys.userKeyForWrite ? await keys.userKey(scope.owner) : null;
      const digesters = await keys?.retainedDigesters?.(scope.owner);
      const preparedEvidence = await retainedSourceEvidence(incoming, preparedKey, digesters);
      const run = captureLockRetry(uow, scope.owner, clock, signal);
      const preparation = capture.prepareSourceDenials && await uow.run(scope.owner, { readOnly: true },
        async tx => capture.prepareSourceDenials?.(tx, { ...selection, payloadDigest }, prepared));
      // The expensive part is deriving the evidence, independent of the facts.
      // Match only against the locked snapshot, rebuilding evidence on key change.
      const sourcePreparation = preparation && !digesters?.length && await prepareSources(incoming,
        capabilities.fingerprintKey && keys.userKeyForWrite ? await keys.userKey(scope.owner) : preparedKey);

      /** @type {(digest: string) => ReturnType<import("../ports/host.d.ts").MemoryService["enqueueCapture"]>} */
      const runAdmission = digest => run({ pauseLock: true }, async tx => {
        if (pauseResult(await pause.get(tx, scope.owner)).paused) return { status: "paused" };
        const session = { client, sessionId };
        const { blockedSession, passages } = await suppressions.snapshot(tx, scope, session);
        if (blockedSession === true) return { status: "blocked" };
        if (blockedSession !== false) throw new CoreError("internal_error");
        if (capabilities.sessionLineage) {
          if (typeof sessionLineage?.isFenced !== "function") throw new CoreError("capability_unavailable");
          const { fenced } = await sessionLineage.isFenced(tx, scope, session);
          if (fenced === true) return { status: "blocked" };
          if (fenced !== false) throw new CoreError("internal_error");
        }
        const key = { ...selection, payloadDigest: digest };
        const positions = await capture.eligible(tx, key, prepared);
        if (!Array.isArray(positions) ||
            positions.some(position => !Number.isInteger(position) || position < 0 || position >= prepared.length)) {
          throw new CoreError("internal_error");
        }
        const fresh = await sourceWriteKey(tx, passages);
        const eligible = [...new Set(positions)];
        const textAllowed = await filterScopedCaptureSources(scope, sourcePreparation || null,
          incoming, eligible, passages, preparedKey, preparedEvidence, fresh);
        const allowed = new Set(await availableReceipts(tx, key, prepared, textAllowed, passages));
        if (allowed.size < textAllowed.length && capture.deniedModelPositions && !explicitSaveAlias(key)) {
          // The adapter already denies these copies to the model. Preserve
          // the independent Raw policy for ordinary archived text.
          const denied = await capture.deniedModelPositions(tx, key, prepared, preparation);
          for (const index of textAllowed) if (denied.includes(index)) allowed.add(index);
        }
        const withheld = eligible.filter(index => !allowed.has(index));
        // A scrub can also be caused by an edit or unavailable evidence. The
        // adapter still evaluates only forget facts on the bound originals.
        if (withheld.length && passages.some(({ fact }) => fact.origin === "forget")) {
          const mark = capture.bindSourceCopies?.(tx, key, prepared, eligible);
          if (storage.durableSourceDenials && !mark) throw new CoreError("capability_unavailable");
          mark?.(withheld);
        }
        // A three-argument capture wrapper can recover preparation by batch
        // identity. A scrubbed copy must still be classified on its own.
        const admitted = allowed.size === prepared.length ? prepared : prepared.map((message, index) => allowed.has(index) ? message : { ...message, content: "" });
        checkCaptureAbort(signal);
        const { status } = await admit.call(capture, tx, key, admitted, preparation);
        switch (status) {
          case "duplicate": case "processing": case "rawReplay":
            return { status: "duplicate" };
          case "admitted":
            if (digest !== payloadDigest) throw rollbackLegacyAdmission;
            if (capabilities.rawArchive) {
              if (typeof raw?.recordLineage !== "function") throw new CoreError("capability_unavailable");
              await raw.recordLineage(tx, key, admitted);
            }
            return { status: "accepted" };
          default:
            throw new CoreError("internal_error");
        }
      });
      try {
        const result = await runAdmission(payloadDigest);
        if (result.status === "accepted") {
          for (const _ of omitted) emitDiagnostic(diagnostics, "capture", "core_validation", "capture_message_oversize");
        }
        return result;
      } catch (error) {
        // Legacy admissions never omitted a message. Matching just the survivors would hide a conflict.
        if (omitted.length || !(error instanceof CoreError) || error.code !== "event_payload_conflict") throw error;
        const legacyDigest = await clock.sha256Hex(JSON.stringify([client, sessionId, eventId,
          prepared.map(({ id, role, content, occurredAtMs }) => [id, role, content.replace(/\s+/gu, " ").trim(), occurredAtMs])]));
        if (legacyDigest === payloadDigest) throw error;
        // A failed admission poisons its transaction. Legacy digests may only replay.
        try {
          return await runAdmission(legacyDigest);
        } catch (retryError) {
          if (retryError === rollbackLegacyAdmission) throw error;
          throw retryError;
        }
      }
    }, undefined, ([scope, payload, options]) => {
      const input = detach(/** @type {const} */ ([scope, payload]), "invalid_input");
      const fields = options === undefined ? undefined : validateObject(options, ["signal"]);
      const signal = fields && Object.hasOwn(fields, "signal") ? fields.signal : undefined;
      return [...input, fields && { signal: deriveCaptureSignal(signal) }];
    }),
    captureStatus: entry(async (inputScope, inputEvent, options) => {
      const scope = scopeOf(inputScope);
      const readStatus = capture?.status;
      if (typeof readStatus !== "function") throw new CoreError("capability_unavailable");
      const eventId = identifier(inputEvent);
      const { client } = options === undefined ? {} : validateObject(options, ["client"]);
      const selectedClient = client === undefined ? undefined : identifier(client);
      return uow.run(scope.owner, { readOnly: true }, async tx => {
        const result = await readStatus.call(capture, tx, scope, eventId, selectedClient);
        if (result == null) return { status: "unknown" };
        const { status } = result;
        switch (status) {
          case "pending": case "done": case "unknown":
            return { status };
          case "failed": {
            const code = result.code;
            return code === undefined ? { status } : { status, code: isErrorCode(code) ? code : "internal_error" };
          }
          default:
            throw new CoreError("internal_error");
        }
      });
    }),
    runCapture: entry(async (inputScope, input, options) => {
      const scope = scopeOf(inputScope);
      const signal = options?.signal;
      checkCaptureAbort(signal);
      const document = options?.document === true;
      const { owner } = scope;
      const { client: inputClient, sessionId: inputSession, eventId: inputEvent } =
        validateObject(input, ["client", "sessionId", "eventId"]);
      const client = identifier(inputClient);
      const sessionId = identifier(inputSession);
      const eventId = identifier(inputEvent);
      const load = capture?.load;
      const readStatus = capture?.status;
      const archive = capabilities.rawArchive ? raw : undefined;
      if ((storage.durableSourceDenials === true && typeof capture?.deniedModelPositions !== "function") ||
          captureUnavailable || (document && !documents?.documentCardsAvailable) ||
          typeof load !== "function" || typeof readStatus !== "function" ||
          [capture.claim, capture.beginDispatch, capture.finish, capture.abandon, capture.eligible, capture.assertEligible,
            suppressions?.snapshot, storage.keys?.userKey].some(method => typeof method !== "function") ||
          (capabilities.rawArchive && (typeof archive?.archiveAllowed !== "function" || typeof archive.archive !== "function"))) {
        throw new CoreError("capability_unavailable");
      }
      const readLedgerStatus = readStatus.bind(capture);
      const lock = { pauseLock: true };
      const run = captureLockRetry(uow, owner, clock, signal);
      /** @param {Tx} tx */
      const readAdmission = tx => load.call(capture, tx, { scope, client, sessionId, eventId });
      const paused = new WeakSet();
      let ownerMarked = false;
      /** @type {readonly RetainedDigester[] | undefined} */
      let preparedSignatures;
      /** @param {Tx} tx */
      const readPause = async tx => {
        const state = await pause.get(tx, owner, true);
        paused.add(tx);
        if (state.ownerMarked === true) ownerMarked = true;
        return { ...pauseResult(state), explicitOnly: state.explicitOnly === true &&
          explicitSaveAlias({ client, sessionId }) === undefined };
      };
      const explicitFailure = /** @type {const} */ ({ status: "failed", code: "capture_explicit_only" });
      const archiveIds = options?.archiveMessageIds && new Set(options.archiveMessageIds);
      /** @param {CaptureMessage} message */
      const inWindow = message => !archiveIds || archiveIds.has(message.id);

      // Only the response is projected. Finish, linking, quantities and hooks
      // require the original item positions and the private ledger result.
      /** @param {Tx} tx @param {FinishResult} result @returns {Promise<FinishResult>} */
      async function project(tx, result) {
        const { namespace } = scope;
        const refs = [...new Set(result.memories.map(memory => memory.id))]
          .map(id => ({ type: /** @type {const} */ ("memory"), namespace, id }));
        const visible = refs.length ? await storage.fence.assertVisible(tx, { owner, namespaces: [namespace] }, refs, "read", preparedSignatures) : [];
        const revisions = new Map();
        for (const ref of visible) {
          if (ref.type !== "memory" || ref.namespace !== namespace) continue;
          const row = await storage.memories.readRevision?.(tx, scope, ref.id);
          if (row) revisions.set(ref.id, row.revision);
        }
        const memories = result.memories.filter(({ id, revision }) => revisions.get(id) === revision);
        const cards = [];
        for (const card of result.cards ?? []) {
          if (await documents?.visibleWithEvidence(tx, scope, { type: "card", namespace, id: card.id })) cards.push(card);
        }
        return { ...result, memories, ...(result.cards && { cards }),
          suppressedCount: result.suppressedCount + result.memories.length - memories.length,
          duplicateCount: memories.filter(memory => memory.outcome !== "inserted").length };
      }
      /** @param {Tx} tx @param {CaptureKey} key @param {readonly CaptureMessage[]} messages */
      const readEligible = async (tx, key, messages) => {
        const eligible = await capture.eligible(tx, key, messages);
        const positions = /** @type {number[]} */ (validateDenseArray(eligible, 0, messages.length));
        if (new Set(positions).size !== positions.length ||
            positions.some(position => !Number.isSafeInteger(position) || position < 0 || position >= messages.length)) {
          throw new CoreError("internal_error");
        }
        return positions;
      };
      const preflight = await run(lock, readPause);
      if (preflight.paused) return { status: "paused" };
      // A replay projects inside the claim transaction. Prepare the constant
      // mask grams outside it, then require the live ring on each read.
      if (ownerMarked && keys.captureDigesters) {
        try {
          preparedSignatures = await keys.captureDigesters(owner);
          if (preparedSignatures.length) await retainedMaskEvidence(preparedSignatures).prepare([]);
        } catch {
          // Ordinary delivery handles a missing provider as unavailable.
          preparedSignatures = undefined;
        }
      }

      // Status has no FinishResult. A later invocation can obtain it by rawReplay.
      async function resolveUnknownCommit() {
        let failureCode = "commit_outcome_unknown";
        try {
          const result = await uow.run(owner, { readOnly: true }, tx => readLedgerStatus(tx, scope, eventId, client));
          if (result?.status === "failed" && isErrorCode(result.code)) failureCode = result.code;
        } catch { /* Keep the ambiguous outcome when the ledger cannot be read. */ }
        return /** @type {const} */ ({ status: "failed", code: failureCode });
      }

      let claimed;
      try {
        const preparation = capture.prepareAtClaim && capture.prepareSourceDenials && await uow.run(owner, { readOnly: true }, async tx => {
          const admission = await readAdmission(tx);
          if (admission) return capture.prepareSourceDenials?.(tx, admission.key, admission.messages);
        });
        claimed = await run(lock, async tx => {
          const state = await readPause(tx);
          if (state.paused) return /** @type {const} */ ({ status: "paused" });
          const admission = await readAdmission(tx);
          if (admission === null) return /** @type {const} */ ({ status: "failed", code: "not_found" });
          const { key, messages } = admission;
          if (archiveIds && [...archiveIds].some(id => !messages.some(message => message.id === id))) {
            throw new CoreError("invalid_input");
          }
          if (admission.terminalCode === explicitFailure.code) return explicitFailure;
          if (key?.scope?.owner !== owner || key.scope.namespace !== scope.namespace ||
              key.client !== client || key.sessionId !== sessionId || key.eventId !== eventId) {
            return /** @type {const} */ ({ status: "failed", code: "internal_error" });
          }
          checkCaptureAbort(signal);
          const claim = await capture.claim(tx, key, messages, { leaseMs: config.leaseMs ?? DEFAULT_LEASE_MS, ...(preparation && { preparation }) });
          switch (claim.status) {
            case "rawReplay":
              if (document) return /** @type {const} */ ({ status: "duplicate" });
              return /** @type {const} */ ({ status: "done",
                result: ownerMarked ? await project(tx, claim.result) : claim.result });
            case "duplicate": case "processing": return { status: claim.status };
            case "claimed": {
              if (state.explicitOnly) {
                await capture.abandon(tx, claim.token, { code: explicitFailure.code, retryable: false });
                return explicitFailure;
              }
              const positions = await readEligible(tx, key, messages);
              return { ...claim, key, positions: positions.filter(position => messages[position].content !== ""),
                admittedMessages: messages, marked: ownerMarked };
            }
            default: throw new CoreError("internal_error");
          }
        });
      } catch (error) {
        const failure = entryError(error);
        if (failure.code === "commit_outcome_unknown") return resolveUnknownCommit();
        throw failure;
      }
      if (claimed.status !== "claimed") return claimed;
      const { key, admittedMessages } = claimed;
      let { token } = claimed;
      let archivePositions = claimed.positions;
      let modelPositions = archivePositions;
      let documentPositions = archivePositions;
      /** @type {Map<string, NonNullable<FinishResult["cards"]>[number]> | undefined} */
      const writtenCards = document ? new Map() : undefined;

      // Augment the response after commit so adapter and hook results stay unchanged.
      /** @param {FinishResult} result @param {typeof writtenCards} [committedCards] */
      async function completedResult(result, committedCards) {
        if (document) {
          const cards = [];
          for (const { id } of admittedMessages) {
            const card = committedCards?.get(id);
            if (card) cards.push(card);
          }
          result = { ...result, cards };
        }
        if (!(markedFinish || ownerMarked) || (!result.memories.length && !result.cards?.length)) return result;
        // Recheck after optional post-commit work. Never retry a committed
        // capture because its public projection could not be loaded.
        try {
          return await uow.run(owner, { readOnly: true }, tx => project(tx, result));
        } catch {
          return { ...result, memories: [], ...(result.cards && { cards: [] }),
            suppressedCount: result.suppressedCount + result.memories.length, duplicateCount: 0 };
        }
      }

      /** @param {Tx} tx */
      async function readCurrentMessages(tx) {
        const current = await readAdmission(tx);
        return current?.key.payloadDigest === key.payloadDigest ? current.messages : [];
      }

      /** @param {CaptureMessage[]} current @param {number} position */
      function sourceUnchanged(current, position) {
        const content = current[position]?.content;
        // Erasure preserves the slot and blanks its content. Compare the stored text verbatim.
        const original = admittedMessages[position];
        return !!content && content === original.content && current[position].id === original.id &&
          current[position].role === original.role;
      }

      /** @param {Tx} tx @param {number[]} positions */
      async function unchangedPositions(tx, positions) {
        const current = await readCurrentMessages(tx);
        return positions.filter(position => sourceUnchanged(current, position));
      }

      // Latch a refusal across rollback and cleanup, even if the setting changes again.
      let explicitOnly = false;
      /** @param {Tx} tx */
      async function pauseChanged(tx) {
        const state = await readPause(tx);
        if (state.explicitOnly) {
          explicitOnly = true;
          throw new CoreError(explicitFailure.code);
        }
        return state.paused || state.generation !== preflight.generation;
      }

      /** @param {CaptureDeadline} [deadline] */
      async function assertSendGeneration(deadline) {
        // Releasing the pause lock before the transport gate leaves a window for a pause
        // and resume between this committed read and the gate's open check.
        if (await run(lock, pauseChanged, { deadline })) throw new CoreError("capture_paused");
      }

      /** @template T @param {(tx: Tx) => Promise<T>} work @param {CaptureDeadline} [deadline]
       * @param {boolean} [abandonOnPause] */
      function runAtGeneration(work, deadline, abandonOnPause = true) {
        return run(lock, async tx => {
          if (!await pauseChanged(tx)) return work(tx);
          checkCaptureAbort(signal);
          if (abandonOnPause) await capture.abandon(tx, token, { code: "capture_paused", retryable: false });
          return null;
        }, { deadline });
      }

      /** @param {Tx} tx */
      async function abandonKeyMismatch(tx) {
        // A new run would start without the sources this run withheld; see the abandon after a failure.
        await capture.abandon(tx, token, { code: "fingerprint_key_mismatch", retryable: excludedSources.size === 0 });
        return /** @type {const} */ ({ status: "failed", code: "fingerprint_key_mismatch" });
      }

      /** @param {Tx} tx */
      const selectWriteKey = tx => keys.userKeyForWrite ? keys.userKeyForWrite(tx) : keys.userKey(owner);

      /** @type {Set<string>} */
      const excludedSources = new Set();
      let markedFinish = false;
      /** @type {WeakMap<import("../ports/index.d.ts").FinishResult, readonly import("../ports/index.d.ts").HostCaptureWrite[]> | undefined} */
      const hookWrites = hooks ? new WeakMap() : undefined;
      /** @param {Tx} tx @param {readonly FinishItem[]} items */
      async function finish(tx, items) {
        markedFinish = ownerMarked;
        // Snapshot the message IDs that identify admitted source positions before handing items to the adapter.
        const itemSourceIds = items.map(({ receipts }) => receipts.map(({ messageId }) => messageId));
        if (hooks) await hooks.port.beginCapture(tx, key);
        const result = items.length
          ? await capture.finish(tx, token, items, { approximateNear: true })
          : await capture.finish(tx, token, items);
        const { suppressedItems } = result;
        if (suppressedItems !== undefined) {
          if (!Array.isArray(suppressedItems) || suppressedItems.length > itemSourceIds.length) {
            throw new CoreError("internal_error");
          }
          const seen = new Set();
          for (let index = 0; index < suppressedItems.length; index++) {
            const position = suppressedItems[index];
            if (!Object.hasOwn(suppressedItems, index) || !Number.isInteger(position) ||
                position < 0 || position >= itemSourceIds.length || seen.has(position)) {
              throw new CoreError("internal_error");
            }
            seen.add(position);
          }
          for (const position of seen) {
            for (const messageId of itemSourceIds[position]) excludedSources.add(messageId);
          }
        } else if (result.suppressedCount > 0 && result.suppressedCount === itemSourceIds.length) {
          // A count-only finish identifies every suppressed item when none survived.
          for (const sourceIds of itemSourceIds) {
            for (const messageId of sourceIds) excludedSources.add(messageId);
          }
        }
        if (hooks && hookWrites) hookWrites.set(result, await hooks.port.captureWrites(tx, key, result));
        return result;
      }

      /** @param {Tx} tx @param {import("../ports/index.d.ts").FinishResult} result
       * @param {readonly number[]} positions */
      async function finishHook(tx, result, positions) {
        if (!hooks || !hookWrites) return;
        const writes = hookWrites.get(result);
        if (!writes) throw new CoreError("internal_error");
        /** @type {Map<string, number>} */
        const revisions = new Map();
        for (const { memory: { id } } of writes) {
          if (revisions.has(id)) continue;
          const row = await storage.memories.readRevision?.(tx, scope, id);
          if (!row) throw new CoreError("internal_error");
          revisions.set(id, row.revision);
        }
        const sources = positions.flatMap(position => {
          const { id, role, occurredAtMs } = admittedMessages[position];
          return excludedSources.has(id) ? [] : [{ position, client, sessionId, messageId: id, role, occurredAtMs }];
        });
        const verified = archive && sources.length ? await hooks.port.captureSources(tx, key, sources, admittedMessages) : sources;
        await hooks.invoke("onCaptureFinish", tx, { scope, client, sessionId, eventId, sources: verified,
          writes: writes.map(write => ({
            ...write, memory: { id: write.memory.id, revision: revisions.get(write.memory.id) ?? write.memory.revision },
          })),
        }, writeHookResult);
        const indexRevision = await storage.memories.committedIndexRevision?.(tx);
        if (indexRevision === undefined) throw new CoreError("internal_error");
        await hooks.port.finalizeCapture(tx, key, result, indexRevision);
      }

      let retryableExtraction = false;
      let replacingReply = false;
      let rescreenPending = false;
      /** @type {((positions: number[], checkDeadline: boolean) => Promise<
       * {status: "done", result: Awaited<ReturnType<typeof finish>>} |
       * Awaited<ReturnType<typeof abandonKeyMismatch>> | null>) | undefined} */
      let finishRaw;
      try {
        if (archivePositions.length === 0) {
          const result = await runAtGeneration(async tx => {
            checkCaptureAbort(signal);
            const finished = await finish(tx, []);
            if (hooks) await finishHook(tx, finished, []);
            return finished;
          });
          return result === null ? { status: "paused" } : { status: "done", result: await completedResult(result) };
        }

        // The outbox retains only the prepared text. Use it to derive the available historical spellings.
        const sources = admittedMessages.map(message => ({ message, originalContent: message.content }));
        // Retained signers omit the current Core key. Bind their evidence to that key's generation.
        const sourceKey = capabilities.fingerprintKey ? await keys.userKey(owner) : undefined;
        const digesters = claimed.marked && keys.captureDigesters
          ? await keys.captureDigesters(owner) : await keys.retainedDigesters?.(owner);
        if (claimed.marked) preparedSignatures = digesters;
        const sourceEvidence = await retainedSourceEvidence(sources, null, digesters);
        const masks = retainedMaskEvidence(digesters);
        if (digesters?.length) await masks.prepare(admittedMessages.map(message => message.content));
        // Separate from admission. The same snapshot may serve repeated sends,
        // but each send checks the live facts, signing ring and address denials.
        let dispatchPreparation = capture.prepareSourceDenials && await uow.run(owner, { readOnly: true },
          async tx => capture.prepareSourceDenials?.(tx, key, admittedMessages));
        const sourcePreparation = dispatchPreparation && !digesters?.length && await prepareSources(sources, sourceKey);
        const filterCaptureSources = filterScopedCaptureSources.bind(null, scope, sourcePreparation || null);
        /** @param {Tx} tx @param {number[]} selected */
        const readSourceSnapshot = (tx, selected) => suppressions.snapshot(tx, scope, {
          client, sessionId, occurredAtMs: selected.map(position => admittedMessages[position].occurredAtMs),
        });
        /** @param {Tx} tx @param {number[]} selected */
        const readSourcePassages = async (tx, selected) => {
          const { blockedSession, blockedMessages, passages } = await readSourceSnapshot(tx, selected);
          if (blockedSession !== false || blockedMessages.length) throw new CoreError("suppressed");
          return passages;
        };
        /** @param {Tx} tx @param {number[]} allowed */
        async function finishArchiveOnly(tx, allowed) {
          const result = await finish(tx, []);
          const rawMessages = allowed.map(position => admittedMessages[position])
            .filter(message => !excludedSources.has(message.id) && inWindow(message));
          if (archive && rawMessages.length && await archive.archiveAllowed(tx, key) === true) {
            await archive.archive(tx, key, rawMessages, dispatchPreparation);
          }
          return result;
        }
        finishRaw = (positions, checkDeadline) => {
          if (!archive) throw new CoreError("capability_unavailable");
          const deadline = checkDeadline ? createCaptureDeadline(config.deadlines?.extract ?? DEFAULT_EXTRACT_MS, clock)
            : undefined;
          return runAtGeneration(async tx => {
            checkCaptureAbort(signal, deadline);
            const stillCurrent = await unchangedPositions(tx, positions);
            await capture.assertEligible(tx, key, stillCurrent);
            const sourcePassages = await readSourcePassages(tx, stillCurrent);
            let currentSourceKey = null;
            if (capabilities.fingerprintKey && sourcePassages.length) {
              currentSourceKey = await selectWriteKey(tx);
              if (sourceKey !== undefined && currentSourceKey?.id !== sourceKey?.id) {
                if (checkDeadline) return abandonKeyMismatch(tx);
                throw new CoreError("fingerprint_key_mismatch");
              }
            }
            const allowedPositions = await filterCaptureSources(sources, stillCurrent, sourcePassages, null, sourceEvidence, currentSourceKey);
            checkCaptureAbort(signal);
            const result = await finishArchiveOnly(tx, allowedPositions);
            // The fallback after a failed extraction rolls back when the host aborts while it archives.
            if (!checkDeadline) checkCaptureAbort(signal);
            if (hooks) await finishHook(tx, result, allowedPositions);
            return { status: "done", result };
          }, deadline, checkDeadline);
        };
        /** @param {Tx | undefined} dispatchTx @param {number[]} positions @param {SuppressionSnapshot["passages"]} passages
         * @param {FingerprintKey | null} writeKey @param {readonly number[]} [requestedModelPositions] */
        async function screenSourceText(dispatchTx, positions, passages, writeKey, requestedModelPositions = positions) {
          const allowed = await filterCaptureSources(sources, positions, passages, null, sourceEvidence, writeKey);
          const modelSet = new Set(requestedModelPositions);
          const forModel = await modelSourcePositions(scope, admittedMessages, allowed.filter(position => modelSet.has(position)),
            passages, writeKey, masks.lookups);
          // Finish rechecks passage eligibility on the previously screened subset.
          // It does not dispatch another copy or require a capture signing ring.
          if (!dispatchTx) return { allowed, forModel, forDocuments: forModel };
          const screened = await modelGate(dispatchTx, allowed, forModel);
          const checked = explicitSaveAlias(key) ? allowed : screened.forDocuments;
          const available = await availableReceipts(dispatchTx, key, admittedMessages, checked, passages);
          if (available.length === checked.length) return screened;
          const withdrawn = new Set(checked.filter(i => !available.includes(i)));
          return { allowed: allowed.filter(i => !withdrawn.has(i)),
            forDocuments: screened.forDocuments.filter(i => !withdrawn.has(i)),
            forModel: screened.forModel.filter(i => !withdrawn.has(i)) };
        }
        /** @param {Tx} dispatchTx @param {number[]} allowed @param {number[]} forModel */
        async function modelGate(dispatchTx, allowed, forModel) {
          if (!paused.has(dispatchTx)) throw new CoreError("internal_error");
          if (!forModel.length) return { allowed, forModel, forDocuments: forModel };
          // Delivery can veto a send without changing the card's original
          // admission. Preserve its position for the private router.
          /** @param {number[]} forDocuments */
          async function delivery(forDocuments) {
            if (ownerMarked && forDocuments.length) {
              const addresses = forDocuments.map(i => ({ client, sessionId, messageId: admittedMessages[i].id }));
              const visible = await storage.fence.visibleSources?.(dispatchTx, scope, addresses, preparedSignatures);
              return { allowed, forDocuments, forModel: forDocuments.filter((_, i) => visible?.[i] === true) };
            }
            return { allowed, forDocuments, forModel: forDocuments };
          }
          if (typeof capture.deniedModelPositions !== "function") {
            if (storage.durableSourceDenials === true) throw new CoreError("capability_unavailable");
            return delivery(forModel);
          }
          // Check the current transaction even when there are no passage facts.
          // A different event may have denied an otherwise safe queued copy.
          const denied = await capture.deniedModelPositions(dispatchTx, key, forModel.map(i => admittedMessages[i]), dispatchPreparation);
          const veto = new Set(validateDenseArray(denied, 0, forModel.length));
          for (const index of veto) {
            if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= forModel.length) {
              throw new CoreError("internal_error");
            }
          }
          return delivery(forModel.filter((_, index) => !veto.has(index)));
        }
        /** @param {Tx} tx @param {number[]} requestedPositions @param {readonly number[]} [requestedModelPositions] */
        async function screenSourcePositions(tx, requestedPositions, requestedModelPositions) {
          const positions = await unchangedPositions(tx, requestedPositions);
          if (!positions.length) return { allowed: positions, forModel: positions, forDocuments: positions, passages: [] };
          const passages = await readSourcePassages(tx, positions);
          const writeKey = capabilities.fingerprintKey && passages.length ? await selectWriteKey(tx) : null;
          if (passages.length && sourceKey !== undefined && writeKey?.id !== sourceKey?.id) return null;
          const screened = await screenSourceText(tx, positions, passages, writeKey, requestedModelPositions);
          await capture.assertEligible(tx, key, screened.allowed);
          return { ...screened, passages };
        }
        const supplemental = documents?.forCapture({ key, inWindow, dispatchPreparation, messages: admittedMessages, excludedSources, sourceKey,
          readSourcePassages, selectWriteKey, unchangedPositions,
          filterSources: screenSourceText, readPause,
          abandonKeyMismatch, readEligible, runAtGeneration, finish, finishHook: hooks ? finishHook : undefined, assertSendGeneration,
          generation: preflight.generation, signal, writtenCards, run });
        /** @type {{requests: ExtractionRequest[], messages: ExtractionMessage[], positions: number[]} | undefined} */
        let extraction;
        const extractionSpec = documents?.extractionSpec ?? plainExtractionSpec;
        for (;;) {
          const dispatch = await runAtGeneration(async tx => {
            const screened = await screenSourcePositions(tx, archivePositions,
              rawOnly ? [] : documentPositions);
            if (screened === null) return abandonKeyMismatch(tx);
            const { allowed, forDocuments } = screened;
            const previous = new Set(modelPositions);
            const forModel = screened.forModel.filter(position => previous.has(position));
            if (!allowed.length || (!forModel.length && !rawOnly && !documents?.skipExtraction &&
                !(documents?.documentCardsAvailable && forDocuments.length))) {
              checkCaptureAbort(signal);
              const result = await finishArchiveOnly(tx, allowed);
              if (hooks) await finishHook(tx, result, allowed);
              return { result };
            }
            if (extraction && forModel.length && forModel.length === modelPositions.length) {
              checkCaptureAbort(signal);
              return { ...await capture.beginDispatch(tx, token), allowed };
            }
            return { ...screened, forModel };
          });
          if (dispatch === null) return { status: "paused" };
          if ("status" in dispatch) return dispatch;
          if ("result" in dispatch) return { status: "done", result: dispatch.result && await completedResult(dispatch.result) };
          archivePositions = dispatch.allowed;
          if ("token" in dispatch) {
            token = dispatch.token;
            break;
          }

          // Size only screened text, outside the lock. The next check can only shrink the batch.
          modelPositions = dispatch.forModel;
          documentPositions = dispatch.forDocuments;
          if (supplemental && (documents?.skipExtraction || (!rawOnly && !modelPositions.length))) {
            const completed = await supplemental.finishWithoutExtraction(archivePositions, documentPositions,
              createCaptureDeadline(config.deadlines?.extract ?? DEFAULT_EXTRACT_MS, clock), dispatch.passages.length > 0);
            return completed.status === "done" ? { status: "done", result: await completedResult(completed.result, writtenCards) }
              : completed;
          }
          if (rawOnly) {
            const completed = await finishRaw(archivePositions, true);
            return completed === null ? { status: "paused" } : completed;
          }
          if (model === null) throw new CoreError("capability_unavailable");
          const messages = modelPositions.map(position => {
            const message = admittedMessages[position];
            if (document) return { ...message, document: /** @type {const} */ (true) };
            if (message.role !== "user") return message;
            const { reason } = classifyDocumentMessage(message);
            if ((reason === "long_any" || reason?.startsWith("structured:")) && !isExplicitSaveRequest(message)) {
              return { ...message, document: /** @type {const} */ (true) };
            }
            return message;
          });
          extraction = { messages, positions: modelPositions, requests: planExtraction(messages, model, extractionSpec) };
        }
        if (!extraction || model === null) throw new CoreError("internal_error");
        const { requests, messages, positions: plannedPositions } = extraction;
        const deadline = createCaptureDeadline(config.deadlines?.extract ?? DEFAULT_EXTRACT_MS, clock);
        await gate.assertOpen(owner, "pre-send");
        const transport = captureTransport(signal, deadline);
        /** @type {CallOptions} */
        const portOptions = {
          signal: transport.signal,
          onDiagnostic: diagnostics && (event => emitDiagnostic(diagnostics, event.stage, event.layer, event.reason)),
        };
        // A batch may screen only a subset. Keep unscreened Raw-only positions,
        // but never restore a position removed by a signed screen.
        /** @param {number[]} checked @param {number[]} allowed */
        function restrictArchive(checked, allowed) {
          if (checked.length === allowed.length) return;
          const removed = new Set(checked);
          for (const position of allowed) removed.delete(position);
          archivePositions = archivePositions.filter(position => !removed.has(position));
        }
        async function refreshExtraction() {
          transport.check();
          try {
            modelPositions = await run(lock, async tx => {
              if (await pauseChanged(tx)) throw new CoreError("capture_paused");
              // Preserve the original pre-dispatch failure for a changed
              // admission. Once dispatched, shrink later sends in this run.
              const screened = await screenSourcePositions(tx, modelPositions);
              if (screened) restrictArchive(modelPositions, screened.allowed);
              if (!screened || (!sends && screened.allowed.length !== modelPositions.length)) throw new CoreError("ingest_inputs_changed");
              return screened.forModel;
            }, { deadline });
          } catch (error) {
            const failure = entryError(error);
            // An abort while the refresh waited for its lock keeps the lock retry's answer.
            if (failure.code !== "model_cancelled") transport.check();
            if (failure.code === "suppressed") throw new CoreError("ingest_inputs_changed");
            throw failure;
          }
          // The refresh no longer races the transport. A timer or host abort that arrived while it
          // waited or ran ends the send here; an untouched transport needs no clock read.
          if (transport.signal.aborted) transport.check();
        }
        const provider = model;
        /** @param {ModelRequest} request */
        async function sendExtraction(request) {
          transport.check();
          return provider.call("extract", request, portOptions);
        }
        /** @type {ExtractionRequest[]} */
        let sentRequests = [];
        /** @type {unknown[]} */
        let outputs = [];
        let sends = 0;
        /** @param {number[]} remaining */
        function replan(remaining) {
          if (!remaining.length) return [];
          const revised = planExtraction(remaining.map(index => messages[index]), provider, extractionSpec);
          return revised.map(next => ({ ...next, sourceIndices: next.sourceIndices.map(index => remaining[index]) }));
        }
        /** @param {ExtractionRequest[]} unsent */
        async function dispatchRequests(unsent) {
          if (replacingReply) await gate.assertOpen(owner, "pre-send");
          await assertSendGeneration(deadline);
          await refreshExtraction();
          await gate.assertOpen(owner, "dispatch");
          /** @type {Promise<unknown>[]} */
          const pending = [];
          try {
            while (unsent.length) {
              const planned = /** @type {ExtractionRequest} */ (unsent.shift());
              await refreshExtraction();
              // No gate, storage read or await between this check and the provider.
              const allowed = new Set(modelPositions);
              const remaining = planned.sourceIndices.filter(index => allowed.has(plannedPositions[index]));
              if (remaining.length !== planned.sourceIndices.length) {
                // Rebuild only the affected unsent request and keep its indices in the original message list.
                unsent.unshift(...replan(remaining));
                continue;
              }
              if (sends >= MAX_EXTRACT_REQUESTS) throw new CoreError("ingest_inputs_changed");
              sends++;
              const response = sendExtraction(planned.request);
              // Earlier segments can settle while the next segment's sources are checked.
              response.catch(() => {});
              pending.push(response);
              sentRequests.push(planned);
            }
            try {
              outputs.push(...await untilAborted(transport.signal, Promise.all(pending)));
            } catch (error) {
              transport.check();
              const failure = entryError(error);
              if (failure.code === "model_timeout" || failure.code === "model_cancelled" ||
                  failure.code === "context_budget_exceeded" || failure.code === "token_count_unavailable" ||
                  failure.code === "invalid_model_output") throw failure;
              retryableExtraction = failure.kind === "retryable";
              emitDiagnostic(diagnostics, "extract", "core_call", "provider_failure");
              throw new CoreError("extraction_failed");
            }
          } finally {
            if (pending.length) await gate.assertOpen(owner, "post-send");
          }
        }

        // Never use a reply's own citations to decide which inputs could have
        // influenced it. Re-merge only intact replies, including every surviving
        // producer of a duplicate, before preparing any replacement writes.
        /** @param {number[]} forModel */
        function withdrawal(forModel) {
          const live = new Set(forModel);
          const withdrawn = new Set(sentRequests.flatMap(({ sourceIndices }, index) =>
            sourceIndices.every(i => live.has(plannedPositions[i])) ? [] : [index]));
          if (withdrawn.size) return /** @type {const} */ ({ status: "withdrawn", withdrawn, live });
        }

        let finishRescreens = 0;
        let unsent = requests.slice();
        for (;;) {
          if (unsent.length) await dispatchRequests(unsent);
          transport.check();
          const result = await processReplies();
          if (result.status !== "withdrawn") return result;
          replacingReply = true;
          modelPositions = modelPositions.filter(position => result.live.has(position));
          unsent = [];
          for (const index of result.withdrawn) {
            const remaining = sentRequests[index].sourceIndices.filter(i => result.live.has(plannedPositions[i]));
            unsent.push(...replan(remaining));
          }
          sentRequests = sentRequests.filter((_, index) => !result.withdrawn.has(index));
          outputs = outputs.filter((_, index) => !result.withdrawn.has(index));
        }

        async function processReplies() {
          const candidates = mergeExtraction(outputs, sentRequests, diagnostics, documents?.validateExtraction,
            document ? messages : undefined);
          const fingerprintKey = candidates.length ? await keys.userKey(owner) : null;
          const preparedByPosition = await prepareCaptureCandidates(candidates, messages, key, fingerprintKey, clock, digesters);
          const prepared = preparedByPosition.filter(candidate => candidate !== null);
          if (digesters?.length) await masks.prepare(prepared.filter(candidate => candidate.otherQueries.length).map(candidate => candidate.raw));
          const droppedForLength = candidates.length - prepared.length;
          // This projection is only for the existing whole-passage and source exclusion policy.
          /** @param {Tx} tx @param {PreparedCandidate[]} batch */
          const readFacts = (tx, batch) => suppressions.snapshot(tx, scope, {
            client, sessionId, passages: batch.flatMap(candidate => candidate.passages),
          });
          /** @template {PreparedCandidate} T @param {Tx} tx @param {T[]} batch @param {SuppressionSnapshot} snapshot */
          async function screenWritePolicy(tx, batch, snapshot) {
            const original = filterCaptureCandidates(batch, snapshot, scope, excludedSources);
            const source = /** @type {const} */ ({ kind: "capture", client, sessionId });
            const preimages = original.flatMap(candidate => candidate.otherQueries.map(query => ({ candidate, query })));
            if (!preimages.length) return original;
            // A forgotten stored memory can match the old spelling without a text fact.
            const oldPolicy = await storage.memories.readWritePolicy(tx, scope, preimages.map(({ query }) => query), source, "full");
            if (oldPolicy.blockedSession) throw new CoreError("suppressed");
            const denied = new Set();
            for (const [position, { candidate, query }] of preimages.entries()) {
              if (decideWrite(oldPolicy, position).status !== "suppressed") continue;
              denied.add(candidate);
              // A masked spelling fits other values too, so it does not tell which original to leave out.
              if (query !== candidate.before) continue;
              for (const { messageId } of candidate.item.receipts) excludedSources.add(messageId);
            }
            return original.filter(candidate => !denied.has(candidate));
          }
          /** @template {PreparedCandidate} T @param {T[]} batch @param {SuppressionSnapshot["passages"]} passages */
          async function screenCandidates(batch, passages) {
            if (!batch.length || !passages.length) return batch;
            // Only the unprojected source snapshot can rule out a sentence within a longer answer.
            // A generated-only hit supplies no evidence against the admitted Raw address.
            const facts = passages.map(({ fact }) => fact);
            if (facts.some(fact => fact?.owner !== scope.owner || (fact.namespace ?? null) !== scope.namespace)) {
              throw new CoreError("internal_error");
            }
            const forgotten = forgetPassageMatcher(scope, facts);
            const live = facts.filter(fact => fact.origin === "forget");
            const exact = live.flatMap(fact => fact.mode === "exact" ? fact.text.digests.filter(d =>
              d.alg === "hmac" && d.pipeline === "core" && (d.label === undefined || d.label === "core")) : []);
            const compare = preparePassageWithholding(live.filter(fact => !hasMaskEvidence(fact)));
            // Compare the stored spelling too, discounting shared mask interiors in marked facts.
            const compareMasked = await prepareMaskedPassageWithholding(live, fingerprintKey, masks.lookups);
            const readMasked = batch.some(({ otherQueries }) => otherQueries.length) && facts.some(hasMaskEvidence)
              ? await prepareMaskedTextRead(scope, facts, async () => ({ fingerprintKey, digesters: masks.lookups }), { allOrigins: true })
              : undefined;
            const survivors = [];
            for (const candidate of batch) {
              const { raw, spellings, sentenceEvidence } = candidate;
              if (forgotten && spellings.some(forgotten)) continue;
              if (exact.some(({ keyId, value }) => !keyId || sentenceEvidence.get(keyId)?.has(value) !== false)) continue;
              if (compare(candidate.passages) !== false || compareMasked(candidate.passages) !== false) continue;
              if (candidate.otherQueries.length && readMasked && (await readMasked([raw], undefined, false)).outcome !== "clear") continue;
              survivors.push(candidate);
            }
            return survivors;
          }
          // Only the unprojected source snapshot is complete. Each successful
          // dispatch screen supersedes the previous one, even between batches.
          /** @type {Set<string>} */
          let screenedFacts = new Set();
          /** @param {Tx} tx @param {PreparedCandidate[]} batch @param {number[]} sourcePositions */
          async function screenEmbedding(tx, batch, sourcePositions) {
            const eligible = new Set(await readEligible(tx, key, admittedMessages));
            if (prepared.length && (keys.userKeyForWrite || capabilities.fingerprintKey) &&
                (await selectWriteKey(tx))?.id !== fingerprintKey?.id) {
              return abandonKeyMismatch(tx);
            }
            const allowedByPassage = batch.length
              ? await screenWritePolicy(tx, batch, await readFacts(tx, batch)) : batch;
            const screened = await screenSourcePositions(tx, sourcePositions.filter(position => eligible.has(position)), documentPositions);
            if (screened === null) return abandonKeyMismatch(tx);
            restrictArchive(sourcePositions, screened.allowed);
            screenedFacts = new Set(screened.passages.flatMap(({ factId, fact }) =>
              fact.origin === "forget" && fact.sourceMemory ? [factId] : []));
            const changed = withdrawal(screened.forModel);
            if (changed) return changed;
            const survivors = await screenCandidates(allowedByPassage, screened.passages);
            return { ...screened, survivors };
          }
          const preEmbed = await runAtGeneration(tx => screenEmbedding(tx, prepared, archivePositions), deadline);
          if (preEmbed === null) return /** @type {const} */ ({ status: "paused" });
          if ("status" in preEmbed) return preEmbed;
          const embedded = await embedCaptureCandidates(preEmbed.survivors, owner, deps, deadline, signal, batch =>
            runAtGeneration(tx => screenEmbedding(tx, batch, preEmbed.forModel), deadline));
          if ("status" in embedded) return embedded;
          if (supplemental) {
            const embeddingStopped = await supplemental.embed(deadline, preEmbed.forDocuments);
            if (embeddingStopped) return embeddingStopped;
          }

          // Reuse paid results until a signed screen actually withdraws a
          // request. A changed answer goes back through dispatch and embedding.
          let current = preEmbed;
          for (;;) {
            let eligibilityRefused = false;
            let rescreen = false;
            const completed = await runAtGeneration(async tx => {
              checkCaptureAbort(signal, deadline);
              const stillCurrent = await unchangedPositions(tx, current.allowed);
              try {
                await capture.assertEligible(tx, key, stillCurrent);
              } catch (error) {
                eligibilityRefused = entryError(error).code === "suppressed";
                throw error;
              }
              const missing = withdrawal(stillCurrent);
              if (missing) return missing;
              let writeKey;
              if (prepared.length && keys.userKeyForWrite) writeKey = await keys.userKeyForWrite(tx);
              const snapshot = await readFacts(tx, embedded);
              if (prepared.length && !keys.userKeyForWrite) writeKey = await keys.userKey(owner);
              const keyChanged = prepared.length > 0 && writeKey?.id !== fingerprintKey?.id;
              const allowedCandidates = keyChanged ? [] : await screenWritePolicy(tx, embedded, snapshot);

              // Source checks need the same unprojected text facts as admission.
              const { blockedSession, blockedMessages, passages: sourcePassages } = await readSourceSnapshot(tx, stillCurrent);
              if (blockedSession !== false) throw new CoreError("suppressed");
              if (blockedMessages.length) {
                // Window positions refer to the submitted time array, not the
                // original outbox. Keep a refused source out of later archives.
                const blocked = new Set(blockedMessages.map(i => stillCurrent[i]));
                const changed = withdrawal(stillCurrent.filter(i => !blocked.has(i)));
                if (!changed || blockedMessages.some(i => !Number.isSafeInteger(i) || i < 0 || i >= stillCurrent.length)) throw new CoreError("suppressed");
                archivePositions = archivePositions.filter(i => !blocked.has(i));
                return changed;
              }
              // Receipt checks may need a dispatch signer. Roll back before
              // resolving even an apparently unrelated new address withdrawal.
              // An empty source set has no dispatch screen or remaining reply.
              if (stillCurrent.length && sourcePassages.some(({ factId, fact }) =>
                fact.origin === "forget" && fact.sourceMemory && !screenedFacts.has(factId))) {
                rescreen = true;
                throw new CoreError("ingest_inputs_changed");
              }
              if (keyChanged) return abandonKeyMismatch(tx);
              let currentSourceKey = null;
              if (capabilities.fingerprintKey && sourcePassages.length) {
                currentSourceKey = writeKey === undefined ? await selectWriteKey(tx) : writeKey;
                if (sourceKey !== undefined && currentSourceKey?.id !== sourceKey?.id) return abandonKeyMismatch(tx);
              }
              const { allowed: allowedPositions, forModel, forDocuments } = await screenSourceText(undefined, stillCurrent, sourcePassages,
                currentSourceKey, current.forDocuments);
              // Every allowed position passed sourceUnchanged, so its admitted copy equals the stored content.
              const allowedMessages = allowedPositions.map(position => admittedMessages[position]);
              const documentIds = new Set(forDocuments.map(position => admittedMessages[position].id));
              const changed = withdrawal(forModel);
              if (changed) return changed;
              const survivors = await screenCandidates(allowedCandidates, sourcePassages);
              const items = survivors.map(({ item }) => item);
              supplemental?.trackQuantities(candidates, preparedByPosition, items);
              checkCaptureAbort(signal, deadline);
              const result = await finish(tx, items);
              const eligible = allowedMessages.filter(({ id }) => !excludedSources.has(id));
              const rawMessages = eligible.filter(inWindow);
              const documentMessages = eligible.filter(({ id }) => documentIds.has(id));
              if (archive && eligible.length && await archive.archiveAllowed(tx, key) === true) {
                if (rawMessages.length) await archive.archive(tx, key, rawMessages, dispatchPreparation);
                if (supplemental) await supplemental.finishDocuments(tx, documentMessages, items, result);
              } else if (!archive && supplemental) await supplemental.finishDocuments(tx, documentMessages, items, result);
              if (hooks) await finishHook(tx, result, allowedPositions);
              return /** @type {const} */ ({ status: "done", result, withheld: prepared.length - items.length });
            }, deadline).catch(async error => {
              if (rescreen && entryError(error).code === "ingest_inputs_changed") {
                return /** @type {const} */ ({ status: "rescreen" });
              }
              if (!eligibilityRefused || entryError(error).code !== "suppressed") throw error;
              // The assertion identifies no positions. Let the failed transaction
              // roll back before taking a fresh eligibility read for redispatch.
              return runAtGeneration(async tx => {
                const eligible = new Set(await readEligible(tx, key, admittedMessages));
                const unchanged = await unchangedPositions(tx, current.allowed);
                const changed = withdrawal(unchanged.filter(position => eligible.has(position)));
                if (!changed) throw error;
                return changed;
              }, deadline);
            });
            if (completed?.status === "rescreen") {
              rescreenPending = true;
              if (finishRescreens >= MAX_FINISH_RESCREENS) throw new CoreError("ingest_inputs_changed");
              finishRescreens++;
              replacingReply = true;
              const refreshed = await runAtGeneration(async tx => {
                // The earlier preparation is bound to the old fact set. Refresh
                // the hint for both dispatch and archive. Only sources need a
                // signed screen here. Finish checks the paid candidates again.
                dispatchPreparation = await capture.prepareSourceDenials?.(tx, key, admittedMessages);
                return screenEmbedding(tx, [], archivePositions);
              }, deadline);
              rescreenPending = false;
              if (refreshed === null) return /** @type {const} */ ({ status: "paused" });
              if ("status" in refreshed) return refreshed;
              current = refreshed;
              continue;
            }
            if (completed === null) return /** @type {const} */ ({ status: "paused" });
            if (completed.status !== "done") return completed;
            for (let i = 0; i < completed.withheld; i++) emitDiagnostic(diagnostics, "extract", "core_finish", "candidate_withheld");
            if (supplemental) await supplemental.afterCommit();
            const result = await completedResult(completed.result, writtenCards);
            return { status: /** @type {const} */ ("done"), result: droppedForLength === 0 ? result : {
              ...result, counters: { ...result.counters, masked_memory_too_long: droppedForLength },
            } };
          }
        }
      } catch (error) {
        let failure = entryError(error);
        if (replacingReply && failure.code === "model_timeout") failure = new CoreError("ingest_inputs_changed");
        let hookFailure = isHostWriteHookFailure(error);
        if (failure.code === "commit_outcome_unknown") return resolveUnknownCommit();
        // A Raw fallback skipped or stopped by the host's time limit, or failed by a transient error,
        // leaves the capture open for another run. The capture still reports its original failure.
        let fallbackRetryable = false;
        let fallbackTerminal = false;
        // Without a Raw archive the fallback cannot run, so the original failure stands.
        if (config.rawCapture?.onModelFailure === true && archive !== undefined && RAW_FALLBACK_FAILURE_CODES.has(failure.code)) {
          if (signal?.aborted) fallbackRetryable = reachedTimeLimit(signal);
          else {
            try {
              const completed = await finishRaw?.(archivePositions, false);
              if (completed?.status === "done") return { ...completed, result: await completedResult(completed.result), code: failure.code };
            } catch (fallbackError) {
              const fallback = entryError(fallbackError);
              if (fallback.code === "commit_outcome_unknown") return resolveUnknownCommit();
              if (isHostWriteHookFailure(fallbackError)) {
                failure = fallback;
                hookFailure = true;
              } else {
                fallbackRetryable = fallback.kind === "retryable" ||
                  (fallback.code === "model_cancelled" && reachedTimeLimit(signal));
                // A fallback refused by an error that will not pass closes the capture even when the
                // original failure was transient.
                fallbackTerminal = !fallbackRetryable;
              }
              // Other fallback failures abandon with the original capture failure.
            }
          }
        }
        let paused = failure.kind === "paused";
        // A new run starts without the sources this run withheld because a candidate matched forgotten text,
        // and its Raw fallback could archive them. A capture that withheld such a source closes instead.
        // A finish interrupted by churn or unavailable signing evidence must
        // leave its claim pending even if the discarded pass filtered an item.
        const retryScreen = rescreenPending &&
          (failure.code === "ingest_inputs_changed" || failure.code === "fingerprint_unavailable");
        const retryable = retryScreen || (excludedSources.size === 0 && !fallbackTerminal && (failure.kind === "retryable" ||
          (failure.code === "model_timeout" && options?.retryableTimeout === true) ||
          failure.code === "fingerprint_unavailable" ||
          (failure.code === "extraction_failed" && retryableExtraction) ||
          (failure.code === "model_cancelled" && reachedTimeLimit(signal)) || fallbackRetryable));
        try {
          await run(lock, async tx => {
            if (!hookFailure && !explicitOnly) {
              const state = await readPause(tx);
              explicitOnly = state.explicitOnly;
              paused ||= state.paused || state.generation !== preflight.generation;
            }
            if (explicitOnly) return capture.abandon(tx, token, { code: explicitFailure.code, retryable: false });
            await capture.abandon(tx, token, paused ? { code: "capture_paused", retryable: false }
              : { code: failure.code, retryable });
          }, { cleanup: true });
        } catch (cleanupError) {
          if (!hookFailure && !signal?.aborted && entryError(cleanupError).code === "commit_outcome_unknown") return resolveUnknownCommit();
          // A stale or failed cleanup must not replace the original outcome or release a successor.
        }
        if (explicitOnly) return explicitFailure;
        return paused ? { status: "paused" } : { status: "failed", code: failure.code };
      }
    }, undefined, ([scope, selection, options]) => {
      // AbortSignal is a live cancellation capability. Snapshot the input data once and
      // derive a signal that follows it without relying on properties on the caller's object.
      const input = detach(/** @type {const} */ ([scope, selection]), "invalid_input");
      if (options === undefined) return [...input, undefined];
      const fields = validateObject(options, ["signal", "document", "archiveMessageIds", "retryableTimeout"]);
      const signal = Object.hasOwn(fields, "signal") ? fields.signal : undefined;
      const document = Object.hasOwn(fields, "document") ? fields.document : undefined;
      if (document !== undefined && typeof document !== "boolean") throw new CoreError("invalid_input");
      const retryableTimeout = Object.hasOwn(fields, "retryableTimeout") ? fields.retryableTimeout : false;
      if (typeof retryableTimeout !== "boolean") throw new CoreError("invalid_input");
      const archiveMessageIds = Object.hasOwn(fields, "archiveMessageIds")
        ? validateDenseArray(detach(fields.archiveMessageIds, "invalid_input"), 0, 24) : undefined;
      if (archiveMessageIds && (archiveMessageIds.some(id => typeof id !== "string") ||
          new Set(archiveMessageIds).size !== archiveMessageIds.length)) throw new CoreError("invalid_input");
      return [...input, { signal: deriveCaptureSignal(signal), document, retryableTimeout,
        archiveMessageIds: /** @type {string[] | undefined} */ (archiveMessageIds) }];
    }),
  };
}
