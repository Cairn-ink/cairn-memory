import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { createCapturePreparation } from "../../core/src/privacy/capture-denials.mjs";
import { allDigests, cleanContent, compareUtf8, CoreError, coreDigest, factHidesRow, tokenizeT1, RAW_FIND_DEPTH,
  legacyExactMac, PRIVACY_REDACTION_VERSIONS } from "@cairn-ink/core";
import { fingerprintMemoryPassages, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, keyedForgetPassages, readTimeMaskedPassageWithholding } from "../../core/src/privacy/legacy-passages.mjs";
import { deliveryMaskFacts, hasMaskEvidence } from "../../core/src/privacy/mask-evidence.mjs";
import { passageWithholding, readTimeMaskedTextWithholding, requiresLegacyMacDomain } from "../../core/src/privacy/withholds.mjs";
import { redactDocumentText } from "../../core/src/routing/redaction.mjs";
import { correctionDenials, correctionUnavailable, requireCorrectionKeys } from "../../core/src/raw-corrections/storage.mjs";
import { appliedTextAtVersion } from "../../core/src/raw-corrections/applied.mjs";
import { prepareMessageContent } from "../../core/src/service/capture.mjs";
import { originalRaw, visibleRawCorrection, visibleRawCorrectionBatch } from "../../core/src/service/raw-correction-verdict.mjs";
import { decodePayload, encodePayload } from "./cursor.mjs";
import { cardSourcesForgotten, createCardEmbeddingEraser, purgeDeletedDocumentSources } from "./document-cards.mjs";
import { addKeyedDigest, deliveryDigesters, validateFact } from "./privacy.mjs";
import { deleteRawCorrections, readMemoryCorrectionHistory } from "./raw-corrections.mjs";
import { invalidateRationaleSources } from "./rationale.mjs";
import { denyForgottenSource, hasForgottenSource, receiptAddressKey, sourceDenied } from "./receipt-read-safety.mjs";
import { withinWindow } from "./retrieval-window.mjs";
import { rankLexical, stateToken, validateToken } from "./retrieval.mjs";
import { advanceInspectEpoch, advanceRawInspectEpoch, assertCaptureRaw, captureEventKey, recordCardWrite } from "./unit-of-work.mjs";
import { admissionScope, copyCaptureMessages, copyReadScope, guardCaptureScope, isPlaceholderReceipt, snapshotArray, validateLimit,
  writeNamespace } from "./validation.mjs";

/** @import { FactMatchPolicy, FactMatchRow, StoredFact, TextDigest, TextFact } from "@cairn-ink/core" */
/** @import { CaptureKey, CaptureMessage, DocumentCardSourceMessage, FingerprintKeyProvider, ItemRef, Namespace, RawAppliedRef,
 * RawSegment, RawSourceTuple, RetrievalScope, Scope, StorageAdapter, Tx, VisibleRawCorrection } from "@cairn-ink/core/ports" */
/** @import { IssuedRun, State } from "./unit-of-work.mjs" */
/** @typedef {Omit<RawSegment, "score">} RawEntry */
/** @typedef {Pick<RawEntry, "client" | "sessionId">} Session */
/** @typedef {Pick<RawEntry, "client" | "sessionId" | "messageId" | "occurredAtMs" | "content">} RawEvidence */
/** @typedef {import("../../core/src/privacy/withholds.mjs").MaskedReadOutcome} MaskedReadOutcome */
/** @typedef {() => MaskedReadOutcome | Promise<MaskedReadOutcome>} SourceMaskCheck */
/** @typedef {(check: SourceMaskCheck) => void} QueueMaskCheck */
/** @typedef {ReturnType<ReturnType<typeof createRawPorts>["createRawReadRequest"]>} RawReadRequest */
/** @typedef {{ maskedRead?: boolean, queueMaskCheck?: QueueMaskCheck, request?: RawReadRequest }} RawReadOptions */
/** @typedef {RawReadOptions & { cardRootWithheld?: (state: State, scope: Scope, row: RawEntry) => boolean }} RawLineageOptions */
/** @typedef {Pick<RawEntry, "occurredAtMs"> & {ref: {id: string}}} PageKey */
/** @typedef {{id: string, digest: string | null}} CaptureProof */
/** @typedef {{namespace: Namespace, sessionId: string, messages: Map<string, Set<CaptureProof["digest"]>>}} AnchorSession */

const encoder = new TextEncoder();

/** @param {Namespace} namespace @param {Session} session */
function sessionSlot(namespace, { client, sessionId }) {
  return JSON.stringify([namespace, client, sessionId]);
}

/** @param {State} state @param {Scope} scope @param {Session} session */
function hasRawFence(state, scope, session) {
  return state.rawFences.has(sessionSlot(scope.namespace, session));
}

/** @param {Scope} scope @param {Session} session @param {string} id */
export function rawId({ owner, namespace }, { client, sessionId }, id) {
  return JSON.stringify([owner, namespace, client, sessionId, id]);
}

/** @param {Scope} scope @param {Session} session @param {CaptureMessage} message @returns {RawEntry} */
function rawEntry(scope, session, { id, role, content, occurredAtMs }) {
  const { client, sessionId } = session;
  return {
    ref: { type: "raw", namespace: scope.namespace, id: rawId(scope, session, id) },
    client, sessionId, messageId: id, role, content, occurredAtMs,
  };
}

/** @param {State} state @param {Namespace} namespace
 * @param {(key: CaptureKey, message: CaptureMessage) => boolean | Promise<boolean>} matches
 * @param {(source: DocumentCardSourceMessage, content: string) => void} [onBlank]
 */
async function blankCaptureMessages(state, namespace, matches, onBlank) {
  let blanked = 0;
  for (const { key, messages } of state.claims.values()) {
    if (key.scope.namespace !== namespace || !messages) continue;
    for (const message of messages) {
      if (message.content !== "" && await matches(key, message)) {
        onBlank?.({ client: key.client, sessionId: key.sessionId, messageId: message.id }, message.content);
        message.content = "";
        blanked++;
      }
    }
  }
  return blanked;
}

/** @param {readonly CaptureMessage[]} messages */
function copyRawMessages(messages) {
  const copied = copyCaptureMessages(messages);
  if (copied.some(({ id }) => id.length === 0)) throw new CoreError("invalid_input");
  return copied;
}

/** @param {unknown} options @param {number} length @param {boolean} forgetOnly */
function copyImportPositions(options, length, forgetOnly = false) {
  if (!forgetOnly && options === undefined) return { withheld: new Set(), forgotten: new Set(), originals: undefined };
  try {
    if (options === null || typeof options !== "object") throw new CoreError("invalid_input");
    const prototype = Object.getPrototypeOf(options);
    const keys = Reflect.ownKeys(options);
    if ((prototype !== Object.prototype && prototype !== null) ||
        keys.some(key => key !== "forgotten" && key !== (forgetOnly ? "originals" : "withheld")) ||
        (forgetOnly && !keys.includes("forgotten"))) {
      throw new CoreError("invalid_input");
    }
    const withheld = forgetOnly ? new Set() : readPositions(options, keys, "withheld");
    const forgotten = readPositions(options, keys, "forgotten");
    if (!forgetOnly) for (const position of forgotten) if (!withheld.has(position)) throw new CoreError("invalid_input");
    const originals = forgetOnly ? readArray(options, keys, "originals") : undefined;
    if (originals && (originals.length !== length || originals.some(value => typeof value !== "string"))) {
      throw new CoreError("invalid_input");
    }
    return { withheld, forgotten, originals: /** @type {string[] | undefined} */ (originals) };
  } catch {
    throw new CoreError("invalid_input");
  }

  /** @param {object} input @param {PropertyKey[]} keys @param {"withheld" | "forgotten" | "originals"} field */
  function readArray(input, keys, field) {
    const slot = Object.getOwnPropertyDescriptor(input, field);
    if (keys.includes(field) !== (slot !== undefined) || (field in input) !== (slot !== undefined) ||
        (slot && !Object.hasOwn(slot, "value")) ||
        ((slot || field === "withheld") && !Object.is(slot?.value, Reflect.get(input, field)))) {
      throw new CoreError("invalid_input");
    }
    return slot && snapshotArray(slot.value, { maxLength: length });
  }

  /** @param {object} input @param {PropertyKey[]} keys @param {"withheld" | "forgotten"} field @returns {Set<number>} */
  function readPositions(input, keys, field) {
    const positions = readArray(input, keys, field) ?? [];
    const unique = new Set(positions);
    if (unique.size !== positions.length || positions.some(position =>
      !Number.isSafeInteger(position) || position < 0 || position >= length)) throw new CoreError("invalid_input");
    return unique;
  }
}

/** @param {PageKey} a @param {PageKey} b */
function pageOrder(a, b) {
  const x = a.occurredAtMs;
  const y = b.occurredAtMs;
  return (x === y ? 0 : x === null ? 1 : y === null ? -1 : x - y) || compareUtf8(a.ref.id, b.ref.id);
}

/** @param {string} cursor */
function decodePage(cursor) {
  const [token, binding, time, id, ...extra] = decodePayload(cursor);
  if (extra.length || typeof token !== "string" || typeof binding !== "string" ||
      (time !== null && (typeof time !== "number" || !Number.isSafeInteger(time))) ||
      typeof id !== "string" || !id) throw new CoreError("invalid_cursor");
  validateToken(token);
  return { token, binding, occurredAtMs: time, ref: { id } };
}

/** @param {Session} session @returns {Session} */
function copySession(session) {
  if (!session || typeof session !== "object") throw new CoreError("invalid_input");
  const { client, sessionId } = session;
  if (typeof client !== "string" || !client || typeof sessionId !== "string" || !sessionId) {
    throw new CoreError("invalid_input");
  }
  return { client, sessionId };
}

/** @param {StoredFact} stored @returns {StoredFact} */
function copyStoredFact(stored) {
  if (!stored || typeof stored !== "object") throw new CoreError("invalid_input");
  const { fact, factId, incarnation, epoch, createdAtMs } = stored;
  if (typeof factId !== "string" || !factId || typeof incarnation !== "string" ||
      typeof epoch !== "bigint" || !Number.isSafeInteger(createdAtMs)) throw new CoreError("invalid_input");
  return { fact: structuredClone(validateFact(fact)), factId, incarnation, epoch, createdAtMs };
}

/** @param {IssuedRun} run */
function advanceRevision(run) {
  // Raw mutations contribute one revision apiece, including when batched in one run.
  run.state.indexRevision++;
  run.stateWritten = true;
}

/** @param {State} state @param {string} slot */
function addFence({ rawFences }, slot) {
  if (rawFences.has(slot)) return false;
  rawFences.add(slot);
  return true;
}

/** @param {RawSegment} segment @returns {RawSegment} */
function publicSegment(segment) {
  return { ...segment, ref: { ...segment.ref } };
}

/**
 * @param {ReturnType<typeof import("./unit-of-work.mjs").createUnitOfWork>} work
 * @param {FingerprintKeyProvider} keys
 * @param {import("./privacy.mjs").RingKeys} ringKeys
 * @param {import("@cairn-ink/core").FingerprintLabels} labels
 * @param {FactMatchPolicy["hashSessionKey"]} [hashSessionKey]
 * @param {boolean} [rationaleEdges]
 * @param {boolean} [documentCards]
 * @param {ReturnType<typeof import("./document-cards.mjs").createCardEmbeddingEraser>} [eraseDeniedVectors]
 * @param {boolean} [rawCorrections]
 */
export function createRawPorts({ port, runSeed }, keys, ringKeys, labels, hashSessionKey,
  rationaleEdges = false, documentCards = false, eraseDeniedVectors, rawCorrections = false) {
  const cursorBinding = crypto.randomUUID();
  const policy = { hashSessionKey, rowShingles: false };
  let rawKeyConflict = 0;
  let rawArchiveRefused = 0;
  const proofSecret = crypto.getRandomValues(new Uint8Array(32));
  /** @type {CryptoKey | undefined} */
  let proofKey;

  /** @param {State} state @param {string} id */
  function recordSourceConflict(state, id) {
    if (!(rationaleEdges || documentCards) || state.rawConflicts.has(id)) return false;
    state.rawConflicts.add(id);
    return true;
  }

  /** @param {Scope} scope @param {string} client @param {readonly Pick<CaptureMessage, "id" | "content">[]} messages
   * @returns {Promise<CaptureProof[] | null>}
   */
  async function captureProofs({ owner }, client, messages) {
    try {
      const key = messages.some(({ content }) => content !== "") ?
        proofKey ??= await crypto.subtle.importKey("raw", proofSecret,
          { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) : undefined;
      return await Promise.all(messages.map(async ({ id, content }) => {
        if (content === "") return { id, digest: null };
        if (!key) throw new CoreError("fingerprint_unavailable");
        const input = encoder.encode(JSON.stringify(["raw-lineage-content-v1", owner, client, id, content]));
        const bytes = await crypto.subtle.sign("HMAC", key, input);
        const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
        return { id, digest };
      }));
    } catch {
      return null;
    }
  }

  /** @param {Session} session */
  async function spanSessionHash({ client, sessionId }) {
    if (hashSessionKey) {
      try {
        return hashSessionKey(client, sessionId) ?? "";
      } catch {
        return "";
      }
    }
    const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([client, sessionId])));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  /** @param {Pick<State, "facts">} state @param {Scope} scope */
  function scopedFacts(state, { owner, namespace }) {
    return [...state.facts.values()].filter(({ fact }) => fact.owner === owner && (fact.namespace ?? null) === namespace);
  }

  /** @param {RawEvidence} row @param {Scope} scope @param {string} sessionKeyHash @param {TextDigest[]} [digests]
   * @returns {Extract<FactMatchRow, {type: "raw"}>}
   */
  function evidence(row, scope, sessionKeyHash, digests) {
    const { client, sessionId, messageId, occurredAtMs, content } = row;
    return { type: "raw", scope, source: { client, sessionId, occurredAtMs }, sessionKeyHash,
      messageKey: messageId, startUtf16: 0, endUtf16: content.length, digests };
  }

  /** @param {State} state @param {Scope} scope @param {Session} session @param {StoredFact[]} facts */
  function allowsArchive(state, scope, session, facts) {
    if (hasRawFence(state, scope, session)) return false;
    const row = { type: /** @type {const} */ ("raw"), scope, source: session,
      sessionKeyHash: "", messageKey: "", startUtf16: 0, endUtf16: 0 };
    return !facts.some((stored) => stored.fact.kind === "session" && factHidesRow(stored, row, policy) !== false);
  }

  /** @param {AnchorSession} anchor @param {readonly CaptureProof[]} proofs */
  function matchesAnchor(anchor, proofs) {
    return proofs.some(({ id, digest }) => {
      const recorded = anchor.messages.get(id);
      // Either scrubbed slot leaves only its ID available for comparison.
      return recorded !== undefined && (digest === null || recorded.has(null) || recorded.has(digest));
    });
  }

  /** @param {State} state @param {Scope} scope @param {Session} session
   * @param {readonly CaptureProof[] | null | undefined} proofs
   */
  function lineageFenced(state, scope, session, proofs) {
    if (proofs == null || hasRawFence(state, scope, session)) return true;
    const sessions = state.rawAnchors.get(session.client);
    if (!sessions) return false;
    for (const anchor of sessions.values()) {
      if (anchor.sessionId === session.sessionId) continue;
      if (matchesAnchor(anchor, proofs)) {
        const sourceScope = { owner: scope.owner, namespace: anchor.namespace };
        const source = { client: session.client, sessionId: anchor.sessionId };
        if (!allowsArchive(state, sourceScope, source, scopedFacts(state, sourceScope))) return true;
      }
    }
    return false;
  }

  /** @param {Tx} tx @param {TextFact[]} facts */
  function importTextFilter(tx, facts) {
    const legacyKeyUnavailable = facts.some(requiresLegacyMacDomain);
    /** @type {ReturnType<FingerprintKeyProvider["userKey"]> | undefined} */
    let key;
    /** @type {ReturnType<NonNullable<FingerprintKeyProvider["retainedDigesters"]>> | undefined} */
    let retained;
    /** @param {string} content @param {boolean} [failClosed] */
    return async (content, failClosed = true) => {
      if (!facts.length) return false;
      try {
        const prepared = prepareMessageContent(cleanContent(content));
        const digesters = await (retained ??= keys.retainedDigesters?.(tx.owner));
        if (!digesters?.length && (legacyKeyUnavailable || !prepared)) return failClosed && legacyKeyUnavailable;
        const activeKey = await (key ??= keys.userKeyForWrite ? keys.userKeyForWrite(tx) : keys.userKey(tx.owner));
        const evidence = await fingerprintMemoryPassages(content, prepared, activeKey, undefined, digesters);
        const verdict = passageWithholding(evidence, facts);
        return verdict === true || (failClosed && verdict === "ineligible");
      } catch {
        return failClosed;
      }
    };
  }

  /** @param {Tx} tx @param {import("./unit-of-work.mjs").IssuedRun} run @param {Scope} scope @param {Session} session
   * @param {readonly CaptureMessage[]} batch @param {ReadonlySet<number>} forgotten @param {StoredFact[]} facts
   * @param {readonly string[]} [originals]
   */
  async function recordImportDenials(tx, run, scope, session, batch, forgotten, facts, originals) {
    const { state } = run;
    const forget = facts.filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
    if (!forget.length && !forgotten.size) return 0;
    const withholds = forget.length ? rawWithholds(scope, forget) : undefined;
    const texts = forget.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []);
    const forgetTextBlocked = importTextFilter(tx, texts);
    const passage = originals && forgetPassageMatcher(scope, texts, { failClosed: false });
    /** @param {string} content */
    const matchesCopy = async content => passage?.(content) || await forgetTextBlocked(content);
    const decided = new Set();
    let denied = 0;
    // A retained row decides for its address after the full batch.
    for (const [position, { id: messageId, content }] of batch.entries()) {
      if (decided.has(messageId)) continue;
      const archived = state.rawRows.get(rawId(scope, session, messageId));
      const original = originals?.[position];
      const hide = archived ? await withholds?.(archived) : forgotten.has(position) ||
        await matchesCopy(content) || (original !== undefined && original !== content &&
          (passage?.(original) || await forgetTextBlocked(original, false)));
      if (archived || hide) decided.add(messageId);
      if (hide && denyForgottenSource(state, scope.namespace, { ...session, messageId })) denied++;
    }
    if (denied) await eraseDeniedVectors?.(tx, scope, run);
    return denied;
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts @param {string} [sessionKeyHash] */
  function readEvidence(scope, facts, sessionKeyHash, loadKeys = ringKeys) {
    const useDigests = facts.some(({ fact }) => fact.kind === "text");
    const useSpans = facts.some(({ fact }) => fact.kind === "rawSpan");
    /** @type {ReturnType<typeof ringKeys> | undefined} */
    let keys;
    return async (/** @type {RawEvidence} */ row) => {
      const hash = sessionKeyHash ?? (useSpans ? await spanSessionHash(row) : "");
      if (!useDigests) return evidence(row, scope, hash);
      const [digests, ownerKeys] = await Promise.all([
        allDigests(row.content, null), keys ??= loadKeys(scope.owner),
      ]);
      for (const keyed of await Promise.all(ownerKeys.map((key) => coreDigest(row.content, key)))) {
        addKeyedDigest(digests, keyed);
      }
      return evidence(row, scope, hash, digests);
    };
  }

  /** @param {State} state @param {Scope} scope
   * @param {DocumentCardSourceMessage} source @param {string} quote
   * @param {(row: RawEntry) => Promise<boolean>} isCurrent */
  async function amendmentSource(state, scope, source, quote, isCurrent) {
    const row = await findVisibleSource(state, scope, source);
    if (row?.role !== "user" || state.rawConflicts.has(row.ref.id) ||
        typeof quote !== "string" || !quote || !row.content.includes(quote) || !await isCurrent(row)) return null;
    const sessionKeyHash = await spanSessionHash(row);
    if (!sessionKeyHash) return null;
    const facts = scopedFacts(state, scope);
    const raw = await readEvidence(scope, facts, sessionKeyHash)(row);
    return {
      sourceIdentity: { sessionKeyHash, messageKey: source.messageId },
      source: { rawRows: [raw], sourceLengthUtf16: row.content.length,
        facts: structuredClone(facts), sourceExcluded: false, policy: { ...policy } },
    };
  }

  /** @param {State} state @param {Scope} scope
   * @param {DocumentCardSourceMessage} source @param {boolean} [definiteOnly]
   * @param {readonly StoredFact[]} [facts] */
  async function sourceWithholding(state, scope, source, definiteOnly = false, facts) {
    const row = state.rawRows.get(rawId(scope, source, source.messageId));
    if (!row) return null;
    const fenced = state.rawFences.has(sessionSlot(scope.namespace, source));
    if (fenced && !definiteOnly) return true;
    facts ??= scopedFacts(state, scope);
    if (!facts.length) return fenced ? null : false;
    const candidate = await readEvidence(scope, facts)(row);
    let result = /** @type {false | null} */ (fenced ? null : false);
    for (const stored of facts) {
      const match = factHidesRow(stored, candidate, policy);
      if (match === true) return true;
      if (match === "ineligible") result = null;
    }
    if (!definiteOnly && forgetPassageMatcher(scope, facts.flatMap(({ fact }) =>
      fact.kind === "text" ? [fact] : []))?.(row.content)) return true;
    return result;
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts */
  function rawWithholdingEvidence(scope, facts, loadKeys = ringKeys, strict = false) {
    const texts = facts.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []);
    const onLimit = strict ? correctionUnavailable : undefined;
    const passage = forgetPassageMatcher(scope, texts, { onLimit });
    const keyed = keyedForgetPassages(scope, texts, labels.legacyExactPrefix, undefined, onLimit);
    /** @type {ReturnType<typeof ringKeys> | undefined} */
    let loaded;
    const load = () => loaded ??= loadKeys(scope.owner);
    const project = readEvidence(scope, facts, undefined, load);
    return { facts, project, async passage(/** @type {string} */ content) {
      if (passage?.(content)) return true;
      const result = keyed && await keyed(content, await load());
      if (strict && result === "unavailable") correctionUnavailable();
      return !!result;
    } };
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts */
  function rawFactVerdict(scope, facts, loadKeys = ringKeys, strict = false) {
    const { project, passage } = rawWithholdingEvidence(scope, facts, loadKeys, strict);
    /** @param {RawEvidence} row @returns {Promise<"visible" | "withheld" | "unavailable">} */
    return async row => {
      const candidate = await project(row);
      for (const stored of facts) {
        const match = factHidesRow(stored, candidate, policy);
        if (match === "ineligible") return "unavailable";
        if (match) return "withheld";
      }
      return await passage(row.content) ? "withheld" : "visible";
    };
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts */
  function rawWithholds(scope, facts, loadKeys = ringKeys) {
    const verdict = rawFactVerdict(scope, facts, loadKeys);
    return async (/** @type {RawEvidence} */ row) => await verdict(row) !== "visible";
  }

  /** @param {Tx} tx @param {IssuedRun} run @param {Scope} scope
   * @param {Parameters<typeof correctionDenials>[0]} plans
   * @param {Parameters<typeof correctionDenials>[1]} bases */
  async function denyCorrectionSources(tx, run, scope, plans, bases) {
    const { state } = run;
    const facts = scopedFacts(state, scope).filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
    let sources;
    try {
      const active = facts.length ? await ringKeys(scope.owner) : [];
      requireCorrectionKeys(facts, active);
      const verdict = facts.length ? rawFactVerdict(scope, facts, async () => active, true) : undefined;
      sources = await correctionDenials(plans, bases, verdict);
    } catch {
      correctionUnavailable();
    }
    const hadDenials = state.forgottenSources.size > 0;
    let changed = false;
    for (const source of sources) {
      if (denyForgottenSource(state, scope.namespace, source)) changed = true;
    }
    if (changed) {
      if (eraseDeniedVectors && !hadDenials && state.rawAnchors.size) {
        // The group accounts for every denied address. Resolve just its sessions once.
        // Older denials are opaque hashes, so retain the exhaustive check in that case.
        /** @type {Map<string, AnchorSession[]>} */
        const candidates = new Map();
        for (const source of sources) {
          const anchor = state.rawAnchors.get(source.client)?.get(sessionSlot(scope.namespace, source));
          if (!anchor) continue;
          const key = JSON.stringify([source.client, source.messageId]);
          const entries = candidates.get(key) ?? [];
          entries.push(anchor);
          candidates.set(key, entries);
        }
        const erase = createCardEmbeddingEraser(async (_tx, state, target) => card =>
          cardSourcesForgotten(state, target, card, (state, scope, source) =>
            cardSourceForgotten(state, scope, source, candidates.get(JSON.stringify([source.client, source.messageId])) ?? [])));
        await erase(tx, scope, run, false);
      } else {
        await eraseDeniedVectors?.(tx, scope, run);
      }
      advanceInspectEpoch(state, scope.namespace);
      advanceRawInspectEpoch(state);
      advanceRevision(run);
    }
  }

  /** @param {Scope["owner"]} owner @param {object} [prepared] */
  function maskedKeyLoader(owner, prepared) {
    const load = async () => ({
      fingerprintKey: await keys.userKey(owner),
      digesters: await deliveryDigesters(keys, owner, prepared),
    });
    /** @type {ReturnType<typeof load> | undefined} */
    let loaded;
    return () => loaded ??= load();
  }

  /** @param {Scope["owner"]} owner @param {object} [prepared] */
  function createRawReadRequest(owner, prepared) {
    /** @type {Map<Namespace, ReturnType<typeof rawWithholdingEvidence>>} */
    const originalEvidence = new Map();
    /** @type {Map<Namespace, ReturnType<typeof maskedRawWithholding>>} */
    const maskedReaders = new Map();
    return {
      loadKeys: maskedKeyLoader(owner, prepared),
      originalEvidence,
      /** @param {Namespace} namespace @param {() => ReturnType<typeof maskedRawWithholding>} prepare */
      maskedReader(namespace, prepare) {
        if (!maskedReaders.has(namespace)) maskedReaders.set(namespace, prepare());
        return maskedReaders.get(namespace);
      },
    };
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts @param {ReturnType<typeof maskedKeyLoader>} loadKeys
   * @param {boolean} [allOrigins] */
  function maskedRawWithholding(scope, facts, loadKeys, allOrigins = false, shareSpellings = false) {
    const textFacts = facts.flatMap(({ fact, factId, incarnation }) =>
      fact.kind === "text" && hasMaskEvidence(fact) ? [{ ...fact, factId, incarnation }] : []);
    if (!textFacts.length) return undefined;
    /** @type {ReturnType<typeof readTimeMaskedTextWithholding> | undefined} */
    let reader;
    /** @type {ReturnType<typeof readTimeMaskedPassageWithholding> | undefined} */
    let unplannedPassage;
    return async (/** @type {string} */ content) => {
      try {
        const readText = await (reader ??= readTimeMaskedTextWithholding(
          scope, textFacts, loadKeys, { allOrigins: true, legacyPassages: false, shareSpellings },
        ));
        const texts = [content];
        const detailed = await readText.detailed?.(texts);
        if (detailed && detailed.outcome !== "clear") return detailed.outcome;
        const legacy = detailed ? undefined : await readText.withAnchorPlan(texts);
        if (legacy?.withheld) return "masked";
        const plan = detailed?.plan ?? legacy?.plan;
        const { fingerprintKey } = await loadKeys();
        // The SHA reader selects forget facts. A plan binds skips to these specific inputs.
        const passage = plan ? readTimeMaskedPassageWithholding(scope, textFacts, { fingerprintKey, plan, allOrigins })
          : unplannedPassage ??= readTimeMaskedPassageWithholding(scope, textFacts, { fingerprintKey, allOrigins });
        return passage.detailed?.(texts, detailed?.memo) ?? (passage(texts) ? "masked" : "clear");
      } catch {
        return "unavailable";
      }
    };
  }

  /** @param {State} state @param {Scope} scope */
  function maskedStoredTextReader(state, scope, allOrigins = true, facts = scopedFacts(state, scope),
    loadKeys = maskedKeyLoader(scope.owner), shareSpellings = false) {
    return maskedRawWithholding(scope, facts, loadKeys, allOrigins, shareSpellings);
  }

  // One reader per port call. No verdict survives a write, key retry or fence.
  // Receipt omission, fences and ordinary projection failures are not mask evidence.
  /** @param {State} state @param {Scope["owner"]} owner @param {object} [prepared] */
  function deliveryReader(state, owner, prepared) {
    const masks = deliveryMaskFacts(state.facts.values(), owner);
    if (!masks?.size) return;
    const request = createRawReadRequest(owner, prepared);
    /** @type {Map<string, Promise<MaskedReadOutcome>>} */
    const verdicts = new Map();
    /** @type {Map<string, RawEntry[]> | undefined} */
    let admitted;
    /** @type {Set<string> | undefined} */
    let clients;

    /** @param {Scope} target @param {RawEntry} row @returns {Promise<MaskedReadOutcome>} */
    async function versions(target, row) {
      if (!row.content || state.rawConflicts.has(row.ref.id)) return "unavailable";
      const { namespace } = target;
      const read = request.maskedReader(namespace, () => {
        const facts = masks?.get(namespace) ?? [];
        // Resolve every marked signing domain once for this namespace. A
        // matching SHA digest cannot stand in for a missing retained signer.
        const load = async () => {
          const ring = await request.loadKeys();
          const available = (/** @type {string} */ id, label = "core") =>
            (label === "core" && ring.fingerprintKey?.id === id) ||
            ring.digesters?.some(key => key.alg === "hmac" && key.keyId === id && key.label === label);
          for (const { fact } of facts) {
            if (fact.kind !== "text") continue;
            if ((fact.text.keyId && !available(fact.text.keyId)) ||
                fact.text.digests.some(d => d.keyId && !available(d.keyId, d.label ?? d.pipeline))) {
              throw new CoreError("fingerprint_unavailable");
            }
          }
          return ring;
        };
        /** @type {ReturnType<typeof load> | undefined} */
        let ring;
        const compare = maskedStoredTextReader(state, target, false, facts, () => ring ??= load(), true);
        if (!compare) return;
        // Only the comparison is shared. Every copy, version and lineage
        // proof still has to resolve at its own address.
        /** @type {Map<string, Promise<MaskedReadOutcome>>} */
        const repeated = new Map();
        return (/** @type {string} */ content) => {
          if (content.length < 512) return compare(content);
          const cached = repeated.get(content);
          if (cached) return cached;
          const result = compare(content);
          if (repeated.size < 32) repeated.set(content, result);
          return result;
        };
      });
      if (!read) return "clear";
      let outcome = await read(row.content);
      if (outcome !== "clear" || !rawCorrections || state.rawRows.get(row.ref.id) !== row ||
          !(state.rawCorrections.byRaw.has(row.ref.id) || state.rawCorrections.applied.has(row.ref.id))) return outcome;
      const [history] = await readMemoryCorrectionHistory(state, target, [row]);
      const valid = await visibleRawCorrection(row, history, async version => {
        outcome = await read(version.content);
        return outcome === "clear";
      });
      return valid || outcome !== "clear" ? outcome : "unavailable";
    }

    /** @param {Scope} target @param {DocumentCardSourceMessage} address */
    function copies(target, address) {
      const id = rawId(target, address, address.messageId);
      const archived = state.rawRows.get(id);
      if (!admitted) {
        admitted = new Map();
        for (const { key, messages } of state.claims.values()) {
          for (const message of messages ?? []) {
            const row = rawEntry(key.scope, key, message);
            let rows = admitted.get(row.ref.id);
            if (!rows) admitted.set(row.ref.id, rows = []);
            rows.push(row);
          }
        }
      }
      const retained = admitted.get(id) ?? [];
      return archived ? [archived, ...retained] : retained;
    }

    /** @param {Scope} target @param {DocumentCardSourceMessage} address */
    function missingEvidence(target, address) {
      const id = rawId(target, address, address.messageId);
      return state.rawConflicts.has(id) || state.rawCorrections.byRaw.has(id) || state.rawCorrections.applied.has(id);
    }

    /** @param {DocumentCardSourceMessage} source */
    function sourceAddresses(source) {
      const alias = explicitSaveAlias(source);
      const addresses = [source];
      if (alias === "mcp") addresses.push({ ...source, client: alias });
      if (alias === "non-mcp") {
        clients ??= new Set([...Array.from(state.rawRows.values(), row => row.client),
          ...Array.from(state.claims.values(), claim => claim.key.client)]);
        for (const client of clients) if (client !== "mcp") addresses.push({ ...source, client });
      }
      return addresses;
    }

    /** @param {Scope} scope @param {DocumentCardSourceMessage} source @returns {Promise<MaskedReadOutcome>} */
    async function resolve(scope, source) {
      let found = false;
      for (const address of sourceAddresses(source)) {
        const rows = copies(scope, address);
        if (!rows.length && missingEvidence(scope, address)) return "unavailable";
        for (const row of rows) {
          found = true;
          const local = await versions(scope, row);
          if (local !== "clear") return local;
          const roots = await matchedLineageRoots(state, scope, row);
          if (!roots) return "unavailable";
          for (const { target, source: root, authenticated } of roots) {
            if (!authenticated) return "unavailable";
            for (const candidate of sourceAddresses(root)) {
              const ancestors = copies(target, candidate);
              // The proof matched the original spelling, never a correction or an alias.
              if (candidate === root && !ancestors.some(copy => copy.content === row.content)) return "unavailable";
              if (!ancestors.length && missingEvidence(target, candidate)) return "unavailable";
              for (const ancestor of ancestors) {
                const result = await versions(target, ancestor);
                if (result !== "clear") return result;
              }
            }
          }
        }
      }
      if (!found && ("captureEventId" in source && source.captureEventId !== undefined ||
          state.rawAnchors.get(source.client)?.get(sessionSlot(scope.namespace, source))?.messages.has(source.messageId))) {
        return "unavailable";
      }
      return "clear";
    }

    /** @param {Scope} scope @param {readonly DocumentCardSourceMessage[]} sources @returns {Promise<MaskedReadOutcome>} */
    async function check(scope, sources) {
      try {
        for (const source of sources) {
          const id = JSON.stringify([rawId(scope, source, source.messageId),
            "captureEventId" in source ? source.captureEventId : null]);
          let pending = verdicts.get(id);
          if (!pending) verdicts.set(id, pending = resolve(scope, source));
          const verdict = await pending;
          if (verdict !== "clear") return verdict;
        }
        return "clear";
      } catch {
        return "unavailable";
      }
    }
    /** @param {import("./unit-of-work.mjs").Entry} entry */
    const hides = async entry => await check(entry.row.scope, entry.receipts) !== "clear";
    return { check, hides };
  }

  /** @param {State} state @param {Scope} scope */
  function maskedTopicSourceReader(state, scope) {
    const sources = deliveryReader(state, scope.owner);
    if (!sources && !deliveryMaskFacts(state.facts.values(), scope.owner)) return;
    const request = createRawReadRequest(scope.owner);
    const readExcerpt = maskedRawWithholding(scope, scopedFacts(state, scope), request.loadKeys, true);
    /** @param {readonly import("./receipt-read-safety.mjs").StoredReceipt[]} receipts */
    return async receipts => {
      try {
        if (sources && await sources.check(scope, receipts) !== "clear") return false;
        for (const receipt of receipts) {
          if (readExcerpt && receipt.excerpt !== undefined && await readExcerpt(receipt.excerpt) !== "clear") return false;
          /** @type {SourceMaskCheck[]} */
          const checks = [];
          await receiptSourcesVisible(state, scope, receipt, undefined, { request, queueMaskCheck: check => checks.push(check) });
          for (const check of checks) if (await check() !== "clear") return false;
        }
        return true;
      } catch {
        return false;
      }
    };
  }

  /** @param {SourceMaskCheck} check @param {QueueMaskCheck} [queueMaskCheck] */
  async function hideMaskedRaw(check, queueMaskCheck) {
    if (!queueMaskCheck) return await check() !== "clear";
    queueMaskCheck(check);
    return false;
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawReadRequest} request
   * @param {QueueMaskCheck} [queueMaskCheck] */
  function readTimeRawWithholds(scope, facts, request, queueMaskCheck) {
    const originalHides = rawWithholds(scope, facts);
    const maskedHides = request.maskedReader(scope.namespace, () => maskedRawWithholding(scope, facts, request.loadKeys));
    return maskedHides ? async (/** @type {RawEvidence} */ row) =>
      await originalHides(row) || await hideMaskedRaw(() => maskedHides(row.content), queueMaskCheck) : originalHides;
  }

  const preparations = createCapturePreparation();

  /** @param {State} state @param {Scope} scope */
  async function captureForgetFilter(state, scope) {
    const forget = scopedFacts(state, scope).filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
    if (!forget.length) return;
    const active = await ringKeys(scope.owner);
    const hides = rawWithholds(scope, forget, async () => active);
    /** @type {Map<string, boolean>} */
    const cache = new Map();
    const denies = async (/** @type {RawEvidence} */ row) => {
      const cached = cache.get(row.content);
      if (cached !== undefined) return cached;
      const hidden = row.content.length > 20_000 || await hides(row);
      cache.set(row.content, hidden);
      return hidden;
    };
    return { facts: forget.map(stored => stored.fact), keys: active, denies };
  }

  /** @param {State} state @param {CaptureKey} key @param {CaptureMessage[]} batch */
  async function prepareSourceDenials(state, key, batch) {
    const { scope, client, sessionId } = key;
    const snapshot = await captureForgetFilter(state, scope);
    if (!snapshot) return;
    return preparations.prepare(key, batch, snapshot, ({ id: messageId, content, occurredAtMs }) =>
      snapshot.denies({ client, sessionId, messageId, content, occurredAtMs }));
  }

  /** @param {Tx} tx @param {IssuedRun} run @param {CaptureKey} key @param {CaptureMessage[]} batch
   * @param {object} [preparation] @param {{copies: CaptureMessage[], marked: Set<number>, verified: boolean | undefined}} [marker] */
  async function denyAdmissionSources(tx, run, key, batch, preparation, marker) {
    const { scope, client, sessionId } = key;
    if (!marker && !batch.some(({ content }) => content)) return;
    const { state } = run;
    const snapshot = await captureForgetFilter(state, scope);
    if (!snapshot) return;
    const prepared = marker && !marker.verified ? undefined :
      await preparations.restore(preparation, key, marker?.copies ?? batch, snapshot);
    let changed = false;
    for (const [index, { id: messageId, content, occurredAtMs }] of batch.entries()) {
      const marked = marker?.marked.has(index);
      if (!content && !marked) continue;
      const source = { client, sessionId, messageId };
      const archived = state.rawRows.get(rawId(scope, source, messageId));
      const original = marked && marker ? marker.copies[index].content : content;
      const hidden = !archived && prepared ? prepared.has(index) :
        await snapshot.denies(archived ?? { ...source, content: original, occurredAtMs });
      if (hidden) {
        changed = denyForgottenSource(state, scope.namespace, source) || changed;
      }
    }
    if (!changed) return;
    await eraseDeniedVectors?.(tx, scope, run);
    advanceInspectEpoch(state, scope.namespace);
    advanceRawInspectEpoch(state);
    advanceRevision(run);
  }

  /** @param {State} state @param {CaptureKey} key @param {CaptureMessage[]} batch @param {object} [preparation] */
  async function deniedModelPositions(state, key, batch, preparation) {
    const { scope, client, sessionId } = key;
    const snapshot = await captureForgetFilter(state, scope);
    const prepared = snapshot && await preparations.restore(preparation, key, batch, snapshot);
    const veto = [];
    for (const [index, { id: messageId, content, occurredAtMs }] of batch.entries()) {
      const source = { client, sessionId, messageId };
      if (await cardSourceForgotten(state, scope, source) ||
          (prepared?.has(index) ?? await snapshot?.denies({ ...source, content, occurredAtMs }))) veto.push(index);
    }
    return veto;
  }

  /** @param {State} state @param {RawEntry} row */
  function* rawTextVersions(state, row) {
    yield row;
    const applied = state.rawCorrections.applied.get(row.ref.id);
    if (applied) yield { ...row, content: applied.text };
    const steps = state.rawCorrections.byRaw.get(row.ref.id) ?? [];
    for (let k = 1; k <= steps.length; k++) {
      yield { ...row, content: appliedTextAtVersion(row.content, steps, k) };
    }
  }

  /** @param {State} state @param {StoredFact<TextFact>} stored */
  async function denyForgottenTextSources(state, stored) {
    const { owner, namespace = null } = stored.fact;
    const scope = { owner, namespace };
    const withholds = rawWithholds(scope, [stored]);
    for (const row of state.rawRows.values()) {
      if (row.ref.namespace !== namespace) continue;
      for (const version of rawTextVersions(state, row)) {
        if (await withholds(version)) {
          denyForgottenSource(state, namespace, row);
          break;
        }
      }
    }
    await blankCaptureMessages(state, namespace, async ({ client, sessionId }, { id: messageId, content, occurredAtMs }) => {
      const source = { client, sessionId, messageId, content, occurredAtMs };
      if (!state.rawRows.has(rawId(scope, source, messageId)) && await withholds(source)) {
        denyForgottenSource(state, namespace, source);
      }
      return false;
    });
  }

  /** @param {State} state
   * @param {RetrievalScope & RawReadOptions & { page?: { after: PageKey | null, limit: number } }} selection */
  async function visibleRows(state, selection) {
    const request = selection.request ?? createRawReadRequest(selection.owner);
    const namespaces = new Set(selection.namespaces);
    const clients = selection.clients && new Set(selection.clients);
    const after = selection.page?.after;
    const eligible = [...state.rawRows.values()].filter((row) =>
      namespaces.has(row.ref.namespace) && (!clients || clients.has(row.client)) &&
      withinWindow(selection.window, row.occurredAtMs) &&
      !state.rawFences.has(sessionSlot(row.ref.namespace, row)) &&
      !sourceDenied(state, row.ref.namespace, row, rawCorrections) &&
      (!after || pageOrder(row, after) > 0));
    if (selection.page) eligible.sort(pageOrder);
    const rows = [];
    for (const row of eligible) {
      const scope = { owner: selection.owner, namespace: row.ref.namespace };
      let match = request.originalEvidence.get(scope.namespace);
      if (!match) {
        match = rawWithholdingEvidence(scope, scopedFacts(state, scope));
        request.originalEvidence.set(scope.namespace, match);
      }
      const { facts, project, passage } = match;
      const maskedHides = selection.maskedRead !== false
        ? request.maskedReader(scope.namespace, () => maskedRawWithholding(scope, facts, request.loadKeys)) : undefined;
      /** @param {RawEntry} version */
      const visible = async version => {
        if (facts.length) {
          const candidate = await project(version);
          if (match.facts.some((stored) => factHidesRow(stored, candidate, policy) !== false) || await passage(version.content)) return false;
        }
        return !maskedHides || !await hideMaskedRaw(() => maskedHides(version.content), selection.queueMaskCheck);
      };
      if (!await visible(row)) continue;
      if (rawCorrections && (state.rawCorrections.byRaw.has(row.ref.id) || state.rawCorrections.applied.has(row.ref.id)) &&
          facts.some(({ fact }) => fact.kind === "text")) {
        const [history] = await readMemoryCorrectionHistory(state, scope, [row]);
        if (!await visibleRawCorrection(row, history, visible)) continue;
      }
      rows.push(row);
      if (selection.page && rows.length > selection.page.limit) break;
    }
    return rows;
  }

  /** @param {State} state @param {Scope["owner"]} owner @param {readonly RawEntry[]} rows
   * @param {QueueMaskCheck} [queueMaskCheck] @param {RawReadRequest} [request]
   * @param {(text: string) => Promise<boolean>} [retainedVisible] */
  async function appliedRows(state, owner, rows, queueMaskCheck, request, retainedVisible) {
    if (!rawCorrections) return rows.filter(row => !sourceDenied(state, row.ref.namespace, row)).map(originalRaw);
    /** @type {Map<Namespace, RawEntry[]>} */
    const groups = new Map();
    for (const row of rows) {
      if (sourceDenied(state, row.ref.namespace, row, true)) continue;
      let group = groups.get(row.ref.namespace);
      if (!group) groups.set(row.ref.namespace, group = []);
      group.push(row);
    }
    /** @type {VisibleRawCorrection[]} */
    const result = [];
    request ??= createRawReadRequest(owner);
    for (const [namespace, group] of groups) {
      const scope = { owner, namespace };
      const withholds = readTimeRawWithholds(scope, scopedFacts(state, scope), request, queueMaskCheck);
      const visible = await visibleRawCorrectionBatch(group, addresses => readMemoryCorrectionHistory(state, scope, addresses),
        async row => retainedVisible ? retainedVisible(row.content) : !await withholds(row));
      for (const row of visible) {
        result.push({ ...row, witness: await sha256Hex(JSON.stringify([row.original.content, row.steps.length])) });
      }
    }
    return result;
  }

  /** @param {State} state @param {Scope} scope @param {DocumentCardSourceMessage} source */
  function archivedSource(state, scope, source) {
    const id = rawId(scope, source, source.messageId);
    const row = state.rawRows.get(id);
    if (!row || (rationaleEdges && state.rawConflicts.has(id))) return undefined;
    return row;
  }

  /** @param {State} state @param {Scope} scope @param {DocumentCardSourceMessage} source */
  async function findOriginalSource(state, scope, source) {
    const row = archivedSource(state, scope, source);
    if (!row || row.ref.namespace !== scope.namespace || sourceDenied(state, scope.namespace, row)) return;
    if (await sourceWithholding(state, scope, source) === false) return row;
  }

  /** @param {State} state @param {Scope} scope @param {Session & {messageId: string}} receipt
   * @param {RawReadOptions} [options] */
  async function findVisibleSource(state, scope, receipt, { maskedRead = true, queueMaskCheck, request } = {}) {
    const row = archivedSource(state, scope, receipt);
    if (!row) return undefined;
    const [visible] = await visibleRows({ ...state, rawRows: new Map([[row.ref.id, row]]) },
      { owner: scope.owner, namespaces: [scope.namespace], maskedRead, queueMaskCheck, request });
    return visible;
  }

  /** @param {State} state @param {Scope} scope @param {RawEvidence} archived */
  async function matchedLineageRoots(state, scope, { client, sessionId, messageId, content }) {
    const roots = state.rawAnchors.get(client);
    if (!roots) return [];
    const proofs = await captureProofs(scope, client, [{ id: messageId, content }]);
    if (!proofs) return undefined;
    return (function* () {
      for (const root of roots.values()) {
        if (root.namespace === scope.namespace && root.sessionId === sessionId) continue;
        if (!matchesAnchor(root, proofs)) continue;
        yield { target: { owner: scope.owner, namespace: root.namespace },
          authenticated: !!proofs[0].digest && root.messages.get(messageId)?.has(proofs[0].digest),
          source: { client, sessionId: root.sessionId, messageId } };
      }
    })();
  }

  /** A retained turn can still carry a mask after a fence or receipt denial.
   * @param {State} state @param {Scope} scope @param {DocumentCardSourceMessage} source
   * @param {number} limit @returns {Promise<MaskedReadOutcome>} */
  async function retainedCardMask(state, scope, source, limit) {
    const id = rawId(scope, source, source.messageId);
    const row = state.rawRows.get(id);
    if (!row) {
      if (state.rawCorrections.byRaw.has(id) || state.rawCorrections.applied.has(id)) return "unavailable";
      return "clear";
    }
    /** @param {Scope} target @param {RawEntry} original @returns {Promise<MaskedReadOutcome>} */
    async function checkVersions(target, original) {
      const read = maskedStoredTextReader(state, target, false);
      if (!original.content || sourceDenied(state, target.namespace, original, rawCorrections)) return "unavailable";
      let outcome = await read?.(original.content) ?? "clear";
      if (outcome !== "clear" || !rawCorrections) return outcome;
      if ((state.rawCorrections.byRaw.get(original.ref.id)?.length ?? 0) > limit) return "unavailable";
      const checked = await appliedRows(state, target.owner, [original], undefined, undefined, async text => {
        outcome = await read?.(text) ?? "clear";
        return outcome === "clear";
      });
      return checked.length === 1 || outcome !== "clear" ? outcome : "unavailable";
    }
    const local = await checkVersions(scope, row);
    if (local !== "clear") return local;
    const roots = await matchedLineageRoots(state, scope, row);
    if (!roots) return "unavailable";
    let checked = 0;
    for (const { target, source: root, authenticated } of roots) {
      if (!authenticated || ++checked > limit) return "unavailable";
      const ancestor = state.rawRows.get(rawId(target, root, root.messageId));
      if (!ancestor?.content || ancestor.content !== row.content) return "unavailable";
      const outcome = await checkVersions(target, ancestor);
      if (outcome && outcome !== "clear") return outcome;
    }
    return "clear";
  }

  /** @param {State} state @param {Scope} scope @param {RawEvidence} archived */
  async function* lineageRootAddresses(state, scope, archived) {
    const roots = await matchedLineageRoots(state, scope, archived);
    if (!roots) return;
    for (const { target, source } of roots) {
      const hasRow = !!await findOriginalSource(state, target, source);
      yield { target, source, hasRow };
    }
  }

  /** @param {State} state @param {Scope} scope @param {RawEvidence & Pick<RawEntry, "role">} archived
   * @param {RawLineageOptions} [options] */
  async function sourceLineageVisible(state, scope, archived, { maskedRead = true, queueMaskCheck, request, cardRootWithheld } = {}) {
    const { role } = archived;
    const roots = await matchedLineageRoots(state, scope, archived);
    if (!roots) return false;
    for (const { target, source } of roots) {
      const row = await findVisibleSource(state, target, source, { maskedRead, queueMaskCheck, request });
      if (!row?.content || row.role !== role ||
          sourceDenied(state, target.namespace, source, true) ||
          cardRootWithheld?.(state, target, row)) return false;
    }
    return true;
  }

  /** @param {State} state @param {Scope} scope @param {DocumentCardSourceMessage} source
   * @param {readonly AnchorSession[]} [candidates] */
  async function cardSourceForgotten(state, scope, source, candidates) {
    const { client, messageId } = source;
    if (hasForgottenSource(state.forgottenSources, scope.namespace, source)) return true;
    const roots = state.rawAnchors.get(client);
    if (!roots) return false;
    const row = state.rawRows.get(rawId(scope, source, messageId));
    if (!row) return false;
    const proofs = await captureProofs(scope, client, [{ id: messageId, content: row.content }]);
    if (!proofs) return true;
    for (const root of candidates ?? roots.values()) {
      if (state.forgottenSources.has(receiptAddressKey(root.namespace, { client, sessionId: root.sessionId, messageId })) &&
          matchesAnchor(root, proofs)) return true;
    }
    return false;
  }

  /** @param {State} state @param {Scope} scope @param {import("./receipt-read-safety.mjs").StoredReceipt} receipt
   * @param {string} [admittedContent] @param {RawReadOptions} [options] */
  async function receiptSourcesVisible(state, scope, receipt, admittedContent, { maskedRead = true, queueMaskCheck, request } = {}) {
    if (sourceDenied(state, scope.namespace, receipt, true)) return false;
    const { client, sessionId, messageId, role } = receipt;
    const roots = state.rawAnchors.get(client);
    const id = rawId(scope, receipt, messageId);
    if (!state.rawRows.has(id)) {
      const slot = sessionSlot(scope.namespace, receipt);
      if (state.rawFences.has(slot) || (rationaleEdges && state.rawConflicts.has(id))) return false;
      if (admittedContent !== undefined) {
        const source = { ...receipt, content: admittedContent };
        const facts = scopedFacts(state, scope);
        const candidate = await readEvidence(scope, facts)(source);
        const placeholder = isPlaceholderReceipt(receipt);
        return facts.every(stored =>
          (placeholder && stored.fact.kind === "window" && stored.fact.unknownTime === true) ||
          factHidesRow(stored, candidate, policy) === false) &&
          sourceLineageVisible(state, scope, source, { maskedRead, queueMaskCheck, request });
      }
      if (roots?.has(slot)) return false;
      // Without the archived turn, the excerpt cannot disambiguate matching IDs.
      for (const root of roots?.values() ?? []) if (root.messages.has(messageId)) return false;
      for (const row of state.rawRows.values()) {
        if (row.ref.namespace === scope.namespace && row.client === client && row.sessionId === sessionId) return false;
      }
      return true;
    }
    const archived = await findVisibleSource(state, scope, receipt, { maskedRead, queueMaskCheck, request });
    if (!archived?.content || archived.role !== role ||
        (admittedContent !== undefined && admittedContent !== archived.content)) return false;
    return sourceLineageVisible(state, scope, archived, { maskedRead, queueMaskCheck, request });
  }

  /** @param {State} state @param {RetrievalScope & Pick<RawReadOptions, "request">} selection @param {readonly ItemRef[]} refs */
  async function visibleRawRows(state, selection, refs) {
    /** @type {State["rawRows"]} */
    const rawRows = new Map();
    for (const ref of refs) {
      if (ref.type !== "raw") continue;
      const row = state.rawRows.get(ref.id);
      if (row && row.ref.namespace === ref.namespace) rawRows.set(ref.id, row);
    }
    if (!rawRows.size) return [];
    return visibleRows({ ...state, rawRows }, selection);
  }

  /** @param {State} state @param {RetrievalScope} selection @param {readonly RawAppliedRef[]} refs @param {boolean} corrections */
  async function readVisibleRawApplied(state, selection, refs, corrections) {
    const selected = selection.namespaces.flatMap(namespace =>
      refs.map(ref => ({ type: /** @type {const} */ ("raw"), namespace, id: typeof ref === "string"
        ? ref : rawId({ owner: selection.owner, namespace }, ref, ref.messageId) })));
    const request = createRawReadRequest(selection.owner);
    const rows = await visibleRawRows(state, { ...selection, request }, selected);
    if (!corrections) return rows.map(originalRaw);
    const applied = await appliedRows(state, selection.owner, rows, undefined, request);
    /** @type {typeof applied} */
    const delivered = [];
    for (const row of applied) {
      const { ref: { namespace }, content } = row.original;
      const scope = { owner: selection.owner, namespace };
      const read = row.steps.length && request.maskedReader(namespace,
        () => maskedRawWithholding(scope, scopedFacts(state, scope), request.loadKeys));
      let visible = true;
      if (read) {
        for (const { start, end, after } of row.steps) {
          if (await read(after) !== "clear" || await read(content.slice(start, end)) !== "clear") {
            visible = false;
            break;
          }
        }
      }
      if (visible) delivered.push(row);
    }
    return delivered;
  }

  /** @param {RawSourceTuple} row */
  function sourceTuple({ client, sessionId, messageId, role, occurredAtMs }) {
    return { client, sessionId, messageId, role, occurredAtMs };
  }

  /** @param {Tx} tx @param {Scope} scope @param {() => Session[]} prepare
   * @param {boolean} [fence] @param {boolean} [includeDeletedSources] */
  function deleteSessions(tx, scope, prepare, fence = false, includeDeletedSources = false) {
    return port.write(tx, scope, "conditional", () => {
      const namespace = writeNamespace(scope);
      const slots = new Set(prepare().map((session) => sessionSlot(namespace, session)));
      return async (getState, _markDirty, run) => {
        const state = getState();
        let fenced = false;
        if (fence) {
          for (const slot of slots) if (addFence(state, slot)) fenced = true;
        }
        const { deletedMessages } = state;
        const before = deletedMessages.size;
        const deleted = [];
        for (const [id, row] of state.rawRows) {
          if (slots.has(sessionSlot(row.ref.namespace, row))) {
            state.rawRows.delete(id);
            state.rawConflicts.delete(id);
            const address = await receiptAddressKey(namespace, row);
            deletedMessages.add(address);
            state.receiptDenials.add(address);
            deleted.push(row);
          }
        }
        deleteRawCorrections(state.rawCorrections, deleted.map(row => row.ref.id));
        await invalidateRationaleSources(state, namespace, deleted);
        /** @param {Session} session */
        const matchesSession = session => slots.has(sessionSlot(namespace, session));
        for (const claim of state.claims.values()) {
          const { key, messages } = claim;
          if (key.scope.namespace !== namespace || !matchesSession(key)) continue;
          const { client, sessionId } = key;
          const messageIds = claim.messageIds ?? messages?.map(({ id }) => id) ?? [];
          for (const messageId of messageIds) {
            deletedMessages.add(await receiptAddressKey(namespace, { client, sessionId, messageId }));
          }
        }
        const ledgerBlanked = await blankCaptureMessages(state, namespace, matchesSession);
        const { hidden, changed } = purgeDeletedDocumentSources(state, namespace, matchesSession);
        if (hidden) recordCardWrite(run, namespace);
        else if (changed) {
          // Scrubbing an already-hidden card stales this namespace's card snapshots without an index advance.
          run.state.cardGenerations.set(namespace, (run.state.cardGenerations.get(namespace) ?? 0) + 1);
          run.stateWritten = true;
        }
        if (fenced || deleted.length || ledgerBlanked) advanceRawInspectEpoch(state);
        if (fenced || deleted.length) advanceRevision(run);
        if (ledgerBlanked || deletedMessages.size !== before) run.stateWritten = true;
        return { rawDeleted: deleted.length, ledgerBlanked,
          ...(includeDeletedSources && { deletedSources: deleted.map(sourceTuple) }) };
      };
    });
  }

  /** @satisfies {NonNullable<StorageAdapter["raw"]>} */
  const raw = {
    async recordLineage(tx, key, messages) {
      const scope = admissionScope(tx, key);
      return port.write(tx, scope, "conditional", () => {
        const { scope: selection, client, sessionId } = scope.copyKey();
        const copied = copyCaptureMessages(messages);
        return async (getState, _markDirty, run) => {
          if (!copied.length) return;
          const state = getState();
          const { deletedMessages, rawAnchors } = state;
          const retained = [];
          for (const message of copied) {
            // A deleted resend is blanked at admission, so its proof would match any text at this ID.
            if (message.content === "" && deletedMessages.size && deletedMessages.has(await receiptAddressKey(selection.namespace,
              { client, sessionId, messageId: message.id }))) continue;
            retained.push(message);
          }
          if (!retained.length) return;
          const proofs = await captureProofs(selection, client, retained);
          if (proofs === null) throw new CoreError("fingerprint_unavailable");
          const sessions = rawAnchors.get(client) ?? new Map();
          const slot = sessionSlot(selection.namespace, { client, sessionId });
          const anchor = sessions.get(slot) ?? { namespace: selection.namespace, sessionId, messages: new Map() };
          let linkedForgottenSource = false;
          for (const { id, digest } of proofs) {
            const recorded = anchor.messages.get(id) ?? new Set();
            if (recorded.has(digest)) continue;
            recorded.add(digest);
            anchor.messages.set(id, recorded);
            advanceRawInspectEpoch(state);
            run.stateWritten = true;
            if (state.forgottenSources.size && state.forgottenSources.has(receiptAddressKey(selection.namespace,
              { client, sessionId, messageId: id }))) linkedForgottenSource = true;
          }
          sessions.set(slot, anchor);
          rawAnchors.set(client, sessions);
          if (linkedForgottenSource) await eraseDeniedVectors?.(tx, selection, run);
        };
      });
    },
    async archiveAllowed(tx, key) {
      const scope = admissionScope(tx, key);
      return port.read(tx, scope, (getState) => {
        const admission = scope.copyKey();
        const state = getState();
        return allowsArchive(state, admission.scope, admission, scopedFacts(state, admission.scope));
      });
    },
    async archive(tx, key, messages, /** @type {object | undefined} */ preparation = undefined) {
      const guarded = admissionScope(tx, key);
      return port.write(tx, guarded, "conditional", () => {
        const admission = guarded.copyKey();
        const { scope } = admission;
        const batch = copyRawMessages(messages);
        const entries = batch.map((message) => rawEntry(scope, admission, message));
        return async (getState, markDirty, run) => {
          if (!entries.length) return { archived: 0 };
          const state = getState();
          // A capture finished in this transaction archives only its lease's unchanged, non-empty messages. While the
          // event is leased, a message whose slot is now cleared or holds other text fails the batch.
          assertCaptureRaw(run, captureEventKey(scope.namespace, admission.client, admission.eventId), batch);
          const outbox = state.claims.get(JSON.stringify([admission.client, admission.eventId]));
          const slots = outbox?.status === "leased" && outbox.key.scope.namespace === scope.namespace &&
            outbox.key.sessionId === admission.sessionId ? outbox.messages : undefined;
          if (slots && batch.some(({ id, role, content }) => slots.some(slot => slot.id === id) &&
              !slots.some(slot => slot.id === id && slot.role === role && slot.content !== "" && slot.content === content))) {
            throw new CoreError("suppressed");
          }
          const facts = scopedFacts(state, scope);
          const forget = facts.filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
          const snapshot = preparation && forget.length ? await captureForgetFilter(state, scope) : undefined;
          const prepared = snapshot && await preparations.restore(preparation, admission, batch, snapshot);
          const withholds = forget.length ? rawWithholds(scope, forget) : undefined;
          const allowed = allowsArchive(state, scope, admission, facts);
          const refusalFacts = facts.filter(({ fact }) => fact.kind === "window" || fact.kind === "rawSpan");
          const hash = allowed && refusalFacts.some(({ fact }) => fact.kind === "rawSpan") ? await spanSessionHash(admission) : "";
          let archived = 0;
          let newConflict = false;
          let denied = false;
          for (const [position, entry] of entries.entries()) {
            const previous = state.rawRows.get(entry.ref.id);
            if (previous && previous.content !== entry.content) {
              rawKeyConflict++;
              if (recordSourceConflict(state, entry.ref.id)) newConflict = true;
            }
            const candidate = evidence(entry, scope, hash);
            if (!allowed || refusalFacts.some((stored) => {
              const { fact } = stored;
              if (fact.kind !== "rawSpan") return factHidesRow(stored, candidate, policy) === true;
              // Use the saved bounds so admission depends only on the message identity.
              const { startUtf16, endUtf16 } = fact;
              return factHidesRow(stored, { ...candidate, startUtf16, endUtf16 }, policy) !== false;
            })) {
              rawArchiveRefused++;
              continue;
            }
            if (previous) continue;
            state.rawRows.set(entry.ref.id, entry);
            if (withholds && (prepared?.has(position) ?? await withholds(entry))) denied = denyForgottenSource(state, scope.namespace, entry) || denied;
            archived++;
          }
          if (denied) await eraseDeniedVectors?.(tx, scope, run);
          if ((rationaleEdges && newConflict) || archived) advanceRawInspectEpoch(state);
          if (newConflict && !archived) {
            if (rationaleEdges) markDirty();
            else run.stateWritten = true;
          }
          if (archived) advanceRevision(run);
          return { archived };
        };
      });
    },
    async importArchive(tx, scope, session, messages, options) {
      const guarded = guardCaptureScope(tx, () => scope);
      return port.write(tx, guarded, "conditional", () => {
        const selection = guarded.copyScope();
        const admission = copySession(session);
        const copied = copyRawMessages(messages);
        const { withheld, forgotten } = copyImportPositions(options, copied.length);
        return async (getState, _markDirty, run) => {
          const counts = { archived: 0, existing: 0, withheld: 0 };
          if (!copied.length) return counts;
          const state = getState();
          const facts = scopedFacts(state, selection);
          const batchRefused = !allowsArchive(state, selection, admission, facts) ||
            lineageFenced(state, selection, admission, await captureProofs(selection, admission.client, copied));
          const windows = facts.filter(({ fact }) => fact.kind === "window");
          const spans = facts.filter(({ fact }) => fact.kind === "rawSpan");
          const texts = facts.map(({ fact }) => fact).filter((fact) => fact.kind === "text");
          const textBlocked = importTextFilter(tx, texts);
          const hash = !batchRefused && spans.length ? await spanSessionHash(admission).catch(() => "") : "";
          counts.withheld = batchRefused ? copied.length : withheld.size;
          for (const [position, message] of batchRefused ? [] : copied.entries()) {
            if (withheld.has(position)) continue;
            const entry = rawEntry(selection, admission, message);
            const { id } = entry.ref;
            const candidate = evidence(entry, selection, hash);
            const nonTextBlocked = windows.some((stored) => factHidesRow(stored, candidate, policy) !== false) ||
                spans.some((stored) => stored.fact.kind === "rawSpan" && factHidesRow(stored, {
                  ...candidate, startUtf16: stored.fact.startUtf16, endUtf16: stored.fact.endUtf16,
                }, policy) !== false);
            if (nonTextBlocked || await textBlocked(entry.content)) {
              counts.withheld++;
              continue;
            }
            const previous = state.rawRows.get(id);
            if (previous) {
              counts.existing++;
              if (previous.content !== entry.content && recordSourceConflict(state, id)) {
                if (rationaleEdges) advanceRawInspectEpoch(state);
                run.stateWritten = true;
              }
            } else {
              state.rawRows.set(id, entry);
              counts.archived++;
            }
          }
          const denied = await recordImportDenials(tx, run, selection, admission, copied, forgotten, facts);
          if (denied) advanceInspectEpoch(state, selection.namespace);
          if (counts.archived || denied) {
            advanceRawInspectEpoch(state);
            advanceRevision(run);
          }
          return counts;
        };
      });
    },
    async recordForgottenImportSources(tx, scope, session, messages, options) {
      const guarded = guardCaptureScope(tx, () => scope);
      return port.write(tx, guarded, "conditional", () => {
        const selection = guarded.copyScope();
        const admission = copySession(session);
        const batch = copyRawMessages(messages);
        const { forgotten, originals } = copyImportPositions(options, batch.length, true);
        return async (getState, _markDirty, run) => {
          if (!batch.length) return { denied: 0 };
          const state = getState();
          const denied = await recordImportDenials(tx, run, selection, admission, batch, forgotten,
            scopedFacts(state, selection), originals);
          for (let i = 0; i < denied; i++) {
            advanceInspectEpoch(state, selection.namespace);
            advanceRawInspectEpoch(state);
            advanceRevision(run);
          }
          return { denied };
        };
      });
    },
    async raw(tx, scope, query, intent, options) {
      return port.read(tx, scope, async (getState) => {
        const request = createRawReadRequest(tx.owner);
        const selection = { ...copyReadScope(tx.owner, scope), request };
        if (typeof query !== "string" || (intent !== "search" && intent !== "context") ||
            !options || typeof options !== "object") throw new CoreError("invalid_input");
        const { limit, offset } = options;
        validateLimit(limit);
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new CoreError("invalid_input");
        const terms = tokenizeT1(query);
        const coverage = { complete: true };
        if (terms.length === 0) return { segments: [], coverage };
        const snapshot = getState();
        const rows = await visibleRows(snapshot, selection);
        const projections = await appliedRows(snapshot, selection.owner, rows, undefined, request);
        const documents = projections.map(({ original, text }) => ({ ...original, content: text, text }));
        const witnesses = rawCorrections ? new Map(projections.flatMap(({ original, witness }) =>
          witness === undefined ? [] : [[original.ref.id, witness]])) : undefined;
        if (offset !== undefined) {
          const pool = rankLexical(documents, terms, RAW_FIND_DEPTH).map(publicSegment);
          const members = documents.map(({ ref }) => ref.id).sort();
          const state = await sha256Hex(JSON.stringify(witnesses ? [members, pool, pool.map(({ ref }) => witnesses.get(ref.id))]
            : [members, pool]));
          return { segments: pool.slice(offset, offset + limit), coverage, ...(witnesses && { witnesses }),
            page: { state, hasMore: offset + limit < pool.length } };
        }
        return { segments: rankLexical(documents, terms, limit).map(publicSegment), coverage, ...(witnesses && { witnesses }) };
      });
    },
    async listRaw(tx, scope, page) {
      return port.read(tx, scope, async (getState) => {
        const selection = copyReadScope(tx.owner, scope);
        if (!page || typeof page !== "object") throw new CoreError("invalid_input");
        const { cursor, limit } = page;
        validateLimit(limit);
        const after = cursor === null ? null : decodePage(cursor);
        const state = getState();
        const token = stateToken(selection, state.indexRevision);
        if (after && (after.token !== token || after.binding !== cursorBinding)) throw new CoreError("cursor_stale");
        const rows = await visibleRows(state, { ...selection, page: { after, limit } });
        const items = rows.slice(0, limit).map((row) => publicSegment({ ...row, score: 0 }));
        const last = items.at(-1);
        return { items, nextCursor: last && rows.length > limit ?
          encodePayload([token, cursorBinding, last.occurredAtMs, last.ref.id]) : null };
      });
    },
    async fenceSession(tx, scope, session) {
      return port.write(tx, scope, "conditional", () => {
        const slot = sessionSlot(writeNamespace(scope), copySession(session));
        return (getState, _markDirty, run) => {
          const state = getState();
          if (!addFence(state, slot)) return;
          advanceRawInspectEpoch(state);
          advanceRevision(run);
        };
      });
    },
    async deleteConversation(tx, scope, session) {
      // Refuse later turns even when their message IDs have never been seen.
      const { rawDeleted } = await deleteSessions(tx, scope, () => [copySession(session)], true);
      return { rawDeleted };
    },
    async eraseSessions(tx, scope, closure, { includeDeletedSources } = {}) {
      return deleteSessions(tx, scope, () => snapshotArray(closure).map(copySession), false, includeDeletedSources);
    },
    async purgeWithheld(tx, scope, facts, { onDelete, includeDeletedSources } = {}) {
      return port.write(tx, scope, "conditional", () => {
        const target = { owner: tx.owner, namespace: writeNamespace(scope) };
        const candidates = snapshotArray(facts).map(copyStoredFact).filter(({ fact }) =>
          (fact.kind === "text" || fact.kind === "rawSpan") && fact.owner === target.owner &&
          (fact.namespace ?? null) === target.namespace);
        const project = readEvidence(target, candidates);
        const textFacts = candidates.filter(({ fact }) => fact.kind === "text");
        const forget = textFacts.filter(({ fact }) => fact.origin === "forget");
        return async (getState, _markDirty, run) => {
          /** @type {RawSourceTuple[] | undefined} */
          const sources = includeDeletedSources ? [] : undefined;
          if (!candidates.length) return { rawDeleted: 0, ledgerBlanked: 0, ...(sources && { deletedSources: sources }) };
          const state = getState();
          const deleted = [];
          /** @type {Map<string, string>} */
          const deletedSources = new Map();
          const hasEdges = state.rationale.has(target.namespace);
          let denied = false;
          let rawDeleted = 0;
          for (const [id, row] of state.rawRows) {
            if (row.ref.namespace !== target.namespace) continue;
            let purge = false;
            for (const version of rawTextVersions(state, row)) {
              if (await matches(version, version === row ? candidates : textFacts)) {
                purge = true;
                if (!forget.length || hasForgottenSource(state.forgottenSources, target.namespace, row)) break;
              }
              if (!textFacts.length) break;
            }
            if (purge) {
              state.rawRows.delete(id);
              state.rawConflicts.delete(id);
              state.receiptDenials.add(await receiptAddressKey(target.namespace, row));
              if (hasEdges) deleted.push(row);
              const { client, sessionId, messageId } = row;
              deletedSources.set(id, row.content);
              onDelete?.({ client, sessionId, messageId });
              sources?.push(sourceTuple(row));
              rawDeleted++;
            }
          }
          /** @param {RawEvidence} row @param {readonly StoredFact[]} candidates @param {boolean} [canDeny] */
          async function matches(row, candidates, canDeny = true) {
            const candidate = await project(row);
            if (canDeny && forget.some(stored => factHidesRow(stored, candidate, policy) === true)) {
              denied = denyForgottenSource(state, target.namespace, row) || denied;
            }
            return candidates.some((stored) => factHidesRow(stored, candidate, policy) === true);
          }
          deleteRawCorrections(state.rawCorrections, [...deletedSources.keys()]);
          await invalidateRationaleSources(state, target.namespace, deleted);
          /** @type {Map<string, {erased: string[], retained: string[]}>} */
          const ledgerCopies = new Map();
          const ledgerBlanked = await blankCaptureMessages(state, target.namespace,
            ({ client, sessionId }, { id: messageId, content, occurredAtMs }) => {
              const source = { client, sessionId, messageId, content, occurredAtMs };
              const id = rawId(target, source, messageId);
              return deletedSources.get(id) === content || matches(source, candidates, !state.rawRows.has(id) && !deletedSources.has(id));
            }, (source, content) => {
              const id = rawId(target, source, source.messageId);
              if (state.rawRows.has(id) || deletedSources.has(id)) return;
              const copies = ledgerCopies.get(id) ?? { erased: [], retained: [] };
              copies.erased.push(content);
              ledgerCopies.set(id, copies);
            });
          if (ledgerCopies.size) {
            for (const { key, messages } of state.claims.values()) {
              if (key.scope.namespace !== target.namespace) continue;
              for (const { id, content } of messages ?? []) {
                if (content) ledgerCopies.get(rawId(target, key, id))?.retained.push(content);
              }
            }
          }
          if (deletedSources.size || ledgerCopies.size) {
            const { changed } = purgeDeletedDocumentSources(state, target.namespace, (source, text, wholeMessage) => {
              const id = rawId(target, source, source.messageId);
              if (deletedSources.has(id)) return true;
              const copies = ledgerCopies.get(id);
              if (!copies) return false;
              if (!copies.retained.length) return true;
              // Keep a card only when the evidence identifies a retained copy and rules out every erased copy.
              const excerpt = redactDocumentText(text, true);
              if (!excerpt) return true;
              const matchesText = (/** @type {string} */ content) => {
                const body = redactDocumentText(content, true);
                if (body === null) return null;
                return wholeMessage ? body === excerpt : body.includes(excerpt);
              };
              return !copies.retained.some(content => matchesText(content) === true) ||
                copies.erased.some(content => matchesText(content) !== false);
            });
            if (changed) recordCardWrite(run, target.namespace);
          }
          if (rawDeleted || ledgerBlanked || denied) advanceRawInspectEpoch(state);
          if (denied) {
            await eraseDeniedVectors?.(tx, target, run);
            advanceInspectEpoch(state, target.namespace);
          }
          if (rawDeleted || denied) advanceRevision(run);
          if (ledgerBlanked) run.stateWritten = true;
          return { rawDeleted, ledgerBlanked, ...(sources && { deletedSources: sources }) };
        };
      });
    },
  };

  /** @param {Scope} scope @param {string} sessionId @param {CaptureMessage} message */
  async function seedClientlessRaw(scope, sessionId, message) {
    await runSeed(scope.owner, (tx) => port.write(tx, scope, "conditional", () => {
      const target = { owner: tx.owner, namespace: writeNamespace(scope) };
      const [copy] = copyCaptureMessages([message]);
      const row = rawEntry(target, { client: "", sessionId }, copy);
      return (getState, _markDirty, run) => {
        getState().rawRows.set(row.ref.id, row);
        advanceRevision(run);
      };
    }));
  }

  return { raw, denyCorrectionSources, prepareSourceDenials, denyAdmissionSources, deniedModelPositions, createRawReadRequest, denyForgottenTextSources, cardSourceForgotten, findVisibleSource, visibleRawRows, appliedRows, readVisibleRawApplied,
    deliveryReader, maskedStoredTextReader, maskedTopicSourceReader, retainedCardMask,
    captureProofs, hasRawFence, lineageFenced, sourceWithholding, sourceLineageVisible, findOriginalSource, lineageRootAddresses,
    amendmentSource, receiptSourcesVisible, seedClientlessRaw,
    counters: () => ({ rawKeyConflict, rawArchiveRefused }) };
}
