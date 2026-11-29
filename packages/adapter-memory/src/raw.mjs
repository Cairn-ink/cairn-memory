import { allDigests, cleanContent, compareUtf8, CoreError, coreDigest, factHidesRow, tokenizeT1, RAW_FIND_DEPTH,
  legacyExactMac, PRIVACY_REDACTION_VERSIONS } from "@cairn-ink/core";
import { fingerprintMemoryPassages, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { forgetPassageMatcher } from "../../core/src/privacy/legacy-passages.mjs";
import { compareValidatedDigests, matchesRefusedImportPassage, passageWithholding, requiresLegacyMacDomain } from "../../core/src/privacy/withholds.mjs";
import { redactDocumentText } from "../../core/src/routing/redaction.mjs";
import { prepareMessageContent } from "../../core/src/service/capture.mjs";
import { decodePayload, encodePayload } from "./cursor.mjs";
import { purgeDeletedDocumentSources } from "./document-cards.mjs";
import { addKeyedDigest, validateFact } from "./privacy.mjs";
import { invalidateRationaleSources } from "./rationale.mjs";
import { denyForgottenSource, receiptAddressKey } from "./receipt-read-safety.mjs";
import { withinWindow } from "./retrieval-window.mjs";
import { rankLexical, stateToken, validateToken } from "./retrieval.mjs";
import { advanceInspectEpoch, advanceRawInspectEpoch, recordCardWrite } from "./unit-of-work.mjs";
import { admissionScope, copyCaptureMessages, copyReadScope, guardCaptureScope, isPlaceholderReceipt, snapshotArray, validateLimit,
  writeNamespace } from "./validation.mjs";

/** @import { FactMatchPolicy, FactMatchRow, StoredFact, TextDigest, TextFact } from "@cairn-ink/core" */
/** @import { CaptureKey, CaptureMessage, DocumentCardSourceMessage, FingerprintKeyProvider, ItemRef, Namespace, RawSegment, RawSourceTuple, RetrievalScope, Scope, StorageAdapter, Tx } from "@cairn-ink/core/ports" */
/** @import { IssuedRun, State } from "./unit-of-work.mjs" */
/** @typedef {Omit<RawSegment, "score">} RawEntry */
/** @typedef {Pick<RawEntry, "client" | "sessionId">} Session */
/** @typedef {Pick<RawEntry, "client" | "sessionId" | "messageId" | "occurredAtMs" | "content">} RawEvidence */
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
function rawId({ owner, namespace }, { client, sessionId }, id) {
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
 */
export function createRawPorts({ port, runSeed }, keys, ringKeys, labels, hashSessionKey,
  rationaleEdges = false, documentCards = false) {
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
    return async (/** @type {string} */ content) => {
      if (!facts.length) return false;
      try {
        const prepared = prepareMessageContent(cleanContent(content));
        const digesters = await (retained ??= keys.retainedDigesters?.(tx.owner));
        if (!digesters?.length && (legacyKeyUnavailable || !prepared)) return legacyKeyUnavailable;
        const activeKey = await (key ??= keys.userKeyForWrite ? keys.userKeyForWrite(tx) : keys.userKey(tx.owner));
        const evidence = await fingerprintMemoryPassages(content, prepared, activeKey, undefined, digesters);
        const verdict = passageWithholding(evidence, facts);
        return verdict !== false;
      } catch {
        return true;
      }
    };
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {Session} session
   * @param {readonly CaptureMessage[]} batch @param {ReadonlySet<number>} forgotten @param {StoredFact[]} facts
   */
  async function recordImportDenials(tx, state, scope, session, batch, forgotten, facts) {
    const forget = facts.filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
    if (!forget.length && !forgotten.size) return 0;
    const withholds = forget.length ? rawWithholds(scope, forget) : undefined;
    const texts = forget.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []);
    const forgetTextBlocked = importTextFilter(tx, texts);
    const decided = new Set();
    let denied = 0;
    // A retained row decides for its address after the full batch.
    for (const [position, { id: messageId, content }] of batch.entries()) {
      if (decided.has(messageId)) continue;
      const archived = state.rawRows.get(rawId(scope, session, messageId));
      const hide = archived ? await withholds?.(archived) : forgotten.has(position) || await forgetTextBlocked(content);
      if (archived || hide) decided.add(messageId);
      if (hide && denyForgottenSource(state, scope.namespace, { ...session, messageId })) denied++;
    }
    return denied;
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {Session} session
   * @param {readonly CaptureMessage[]} batch @param {ReadonlySet<number>} forgotten @param {StoredFact[]} facts
   * @param {readonly string[]} [originals]
   */
  async function recordRefusedImportDenials(tx, state, scope, session, batch, forgotten, facts, originals) {
    const forget = facts.filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
    if (!forget.length && !forgotten.size) return 0;
    const texts = forget.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []);
    const passage = forgetPassageMatcher(scope, texts, { failClosed: false });
    const archivedPassage = forgetPassageMatcher(scope, texts);
    const preparedPassage = archivedPassage ?? forgetPassageMatcher(scope, texts, { fallbackToLimit: true });
    let keyLookupFailed = false;
    const readKey = () => Promise.resolve()
      .then(() => keys.userKeyForWrite ? keys.userKeyForWrite(tx) : keys.userKey(tx.owner))
      .catch(() => { keyLookupFailed = true; return null; });
    const readDigesters = () => Promise.resolve().then(() => keys.retainedDigesters?.(tx.owner))
      .catch(() => { keyLookupFailed = true; return undefined; });
    /** @type {Promise<[Awaited<ReturnType<typeof readKey>>, Awaited<ReturnType<typeof readDigesters>>]> | undefined} */
    let activeKeys;
    /** @type {ReturnType<typeof ringKeys> | undefined} */
    let archivedKeys;
    /** @param {string} content @param {boolean} useKeys */
    async function match(content, useKeys) {
      try {
        const prepared = prepareMessageContent(cleanContent(content));
        const [key, digesters] = useKeys ? await (activeKeys ??= Promise.all([readKey(), readDigesters()])) : [null, undefined];
        let failed = useKeys && keyLookupFailed;
        const evidence = await fingerprintMemoryPassages(content, prepared, key, undefined, digesters, () => { failed = true; });
        if (matchesRefusedImportPassage(evidence, texts)) return true;
        if (!useKeys) return false;
        const digests = evidence.flatMap(passage => passage.digests);
        const missingDomain = texts.some(({ mode, text }) =>
          (text.digests.some(({ keyId }) => keyId !== null) && compareValidatedDigests(digests, text.digests) === "ineligible") ||
          (mode === "full" && text.shingles != null && !evidence.some(passage =>
            (passage.keyId === text.keyId && passage.shingles != null) ||
            passage.retainedShingles?.some(({ keyId }) => keyId === text.keyId))));
        return failed || missingDomain ? "failed" : false;
      } catch {
        return "failed";
      }
    }

    /** @param {RawEntry} row */
    async function archivedMatch(row) {
      if (passage?.(row.content)) return true;
      const digests = await allDigests(row.content, null);
      const exact = () => forget.some(stored => factHidesRow(stored, evidence(row, scope, "", digests), policy) === true);
      if (exact() || archivedPassage?.(row.content)) return true;
      let failed = false;
      const ownerKeys = await (archivedKeys ??= ringKeys(scope.owner)).catch(() => { failed = true; return []; });
      for (const key of ownerKeys) {
        try {
          addKeyedDigest(digests, await coreDigest(row.content, key));
        } catch {
          failed = true;
        }
      }
      if (exact()) return true;
      if (failed || texts.some(({ text }) => text.digests.some(({ keyId }) => keyId !== null) &&
          compareValidatedDigests(digests, text.digests) === "ineligible")) throw new CoreError("fingerprint_unavailable");
      return false;
    }

    /** @type {Map<string, number[]>} */
    const candidates = new Map();
    for (const [position, { id }] of batch.entries()) {
      const positions = candidates.get(id);
      if (positions) positions.push(position);
      else candidates.set(id, [position]);
    }
    const denials = [];
    for (const [messageId, positions] of candidates) {
      const archived = state.rawRows.get(rawId(scope, session, messageId));
      if (archived) {
        if (texts.length && await archivedMatch(archived)) denials.push(messageId);
        continue;
      }
      if (positions.some(position => forgotten.has(position))) {
        denials.push(messageId);
        continue;
      }
      if (!texts.length) continue;
      const prepared = positions.map(position => batch[position].content);
      const original = positions.flatMap(position =>
        originals && originals[position] !== batch[position].content ? [originals[position]] : []);
      /** @param {string} content */
      const positivePassage = content => {
        try { return passage?.(content) === true; } catch { return false; }
      };
      const copies = [...new Set([...prepared, ...original])];
      if (copies.some(positivePassage) || (await Promise.all(copies.map(content => match(content, false)))).includes(true)) {
        denials.push(messageId);
        continue;
      }
      const submitted = await Promise.all(prepared.map(content => match(content, true)));
      if (submitted.includes(true) || (await Promise.all(original.map(content => match(content, true)))).includes(true) ||
          prepared.some(content => preparedPassage?.(content))) {
        denials.push(messageId);
      } else if (submitted.includes("failed")) {
        throw new CoreError("fingerprint_unavailable");
      }
    }
    return denials.filter(messageId => denyForgottenSource(state, scope.namespace, { ...session, messageId })).length;
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts @param {string} [sessionKeyHash] */
  function readEvidence(scope, facts, sessionKeyHash) {
    const useDigests = facts.some(({ fact }) => fact.kind === "text");
    const useSpans = facts.some(({ fact }) => fact.kind === "rawSpan");
    /** @type {ReturnType<typeof ringKeys> | undefined} */
    let keys;
    return async (/** @type {RawEvidence} */ row) => {
      const hash = sessionKeyHash ?? (useSpans ? await spanSessionHash(row) : "");
      if (!useDigests) return evidence(row, scope, hash);
      const [digests, ownerKeys] = await Promise.all([
        allDigests(row.content, null), keys ??= ringKeys(scope.owner),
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
  function rawWithholdingEvidence(scope, facts) {
    const project = readEvidence(scope, facts);
    const passage = forgetPassageMatcher(scope, facts.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []));
    return { facts, project, passage };
  }

  /** @param {Scope} scope @param {readonly StoredFact[]} facts */
  function rawWithholds(scope, facts) {
    const { project, passage } = rawWithholdingEvidence(scope, facts);
    return async (/** @type {RawEvidence} */ row) => {
      const candidate = await project(row);
      return facts.some(stored => factHidesRow(stored, candidate, policy) !== false) || passage?.(row.content) === true;
    };
  }

  /** @param {State} state @param {StoredFact<TextFact>} stored */
  async function denyForgottenTextSources(state, stored) {
    const { owner, namespace = null } = stored.fact;
    const scope = { owner, namespace };
    const withholds = rawWithholds(scope, [stored]);
    for (const row of state.rawRows.values()) {
      if (row.ref.namespace === namespace && await withholds(row)) denyForgottenSource(state, namespace, row);
    }
    await blankCaptureMessages(state, namespace, async ({ client, sessionId }, { id: messageId, content, occurredAtMs }) => {
      const source = { client, sessionId, messageId, content, occurredAtMs };
      if (!state.rawRows.has(rawId(scope, source, messageId)) && await withholds(source)) {
        denyForgottenSource(state, namespace, source);
      }
      return false;
    });
  }

  /** @param {Pick<State, "facts" | "rawFences" | "rawRows">} state @param {RetrievalScope} selection */
  async function visibleRows(state, selection) {
    const byNamespace = new Map(selection.namespaces.map((namespace) => {
      const scope = { owner: selection.owner, namespace };
      return [namespace, rawWithholdingEvidence(scope, scopedFacts(state, scope))];
    }));
    const clients = selection.clients && new Set(selection.clients);
    const eligible = [...state.rawRows.values()].filter((row) =>
      byNamespace.has(row.ref.namespace) && (!clients || clients.has(row.client)) &&
      withinWindow(selection.window, row.occurredAtMs) &&
      !state.rawFences.has(sessionSlot(row.ref.namespace, row)));
    const rows = [];
    for (const row of eligible) {
      const match = byNamespace.get(row.ref.namespace);
      if (!match) continue;
      if (match.facts.length) {
        const candidate = await match.project(row);
        if (match.facts.some((stored) => factHidesRow(stored, candidate, policy) !== false)) continue;
        if (match.passage?.(row.content)) continue;
      }
      rows.push(row);
    }
    return rows;
  }

  /** @param {State} state @param {Scope} scope @param {Session & {messageId: string}} receipt */
  async function findVisibleSource(state, scope, receipt) {
    const id = rawId(scope, receipt, receipt.messageId);
    const row = state.rawRows.get(id);
    if (!row || (rationaleEdges && state.rawConflicts.has(id))) return undefined;
    const [visible] = await visibleRows({ ...state, rawRows: new Map([[id, row]]) },
      { owner: scope.owner, namespaces: [scope.namespace] });
    return visible;
  }

  /** @param {State} state @param {Scope} scope @param {RawEvidence & Pick<RawEntry, "role">} archived */
  async function sourceLineageVisible(state, scope, archived) {
    const { client, sessionId, messageId, role, content } = archived;
    const roots = state.rawAnchors.get(client);
    if (!roots) return true;
    const proofs = await captureProofs(scope, client, [{ id: messageId, content }]);
    if (!proofs) return false;
    for (const root of roots.values()) {
      if (root.namespace === scope.namespace && root.sessionId === sessionId) continue;
      if (!matchesAnchor(root, proofs)) continue;
      const target = { owner: scope.owner, namespace: root.namespace };
      const source = { client, sessionId: root.sessionId, messageId };
      const row = await findVisibleSource(state, target, source);
      if (!row?.content || row.role !== role ||
          (state.receiptDenials.size && state.receiptDenials.has(await receiptAddressKey(target.namespace, source)))) return false;
    }
    return true;
  }

  /** @param {State} state @param {Scope} scope @param {import("./receipt-read-safety.mjs").StoredReceipt} receipt
   * @param {string} [admittedContent] */
  async function receiptSourcesVisible(state, scope, receipt, admittedContent) {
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
          sourceLineageVisible(state, scope, source);
      }
      if (roots?.has(slot)) return false;
      // Without the archived turn, the excerpt cannot disambiguate matching IDs.
      for (const root of roots?.values() ?? []) if (root.messages.has(messageId)) return false;
      for (const row of state.rawRows.values()) {
        if (row.ref.namespace === scope.namespace && row.client === client && row.sessionId === sessionId) return false;
      }
      return true;
    }
    const archived = await findVisibleSource(state, scope, receipt);
    if (!archived?.content || archived.role !== role ||
        (admittedContent !== undefined && admittedContent !== archived.content)) return false;
    return sourceLineageVisible(state, scope, archived);
  }

  /** @param {State} state @param {RetrievalScope} selection @param {readonly ItemRef[]} refs */
  async function visibleRawRows(state, selection, refs) {
    /** @type {State["rawRows"]} */
    const rawRows = new Map();
    for (const ref of refs) {
      if (ref.type !== "raw") continue;
      const row = state.rawRows.get(ref.id);
      if (row && row.ref.namespace === ref.namespace) rawRows.set(ref.id, row);
    }
    if (!rawRows.size) return [];
    const { facts, rawFences } = state;
    return visibleRows({ facts, rawFences, rawRows }, selection);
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
          for (const { id, digest } of proofs) {
            const recorded = anchor.messages.get(id) ?? new Set();
            if (recorded.has(digest)) continue;
            recorded.add(digest);
            anchor.messages.set(id, recorded);
            advanceRawInspectEpoch(state);
            run.stateWritten = true;
          }
          sessions.set(slot, anchor);
          rawAnchors.set(client, sessions);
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
    async archive(tx, key, messages) {
      const guarded = admissionScope(tx, key);
      return port.write(tx, guarded, "conditional", () => {
        const admission = guarded.copyKey();
        const { scope } = admission;
        const entries = copyRawMessages(messages).map((message) => rawEntry(scope, admission, message));
        return async (getState, markDirty, run) => {
          if (!entries.length) return { archived: 0 };
          const state = getState();
          const facts = scopedFacts(state, scope);
          const forget = facts.filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
          const withholds = forget.length ? rawWithholds(scope, forget) : undefined;
          const allowed = allowsArchive(state, scope, admission, facts);
          const refusalFacts = facts.filter(({ fact }) => fact.kind === "window" || fact.kind === "rawSpan");
          const hash = allowed && refusalFacts.some(({ fact }) => fact.kind === "rawSpan") ? await spanSessionHash(admission) : "";
          let archived = 0;
          let newConflict = false;
          for (const entry of entries) {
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
            if (withholds && await withholds(entry)) denyForgottenSource(state, scope.namespace, entry);
            archived++;
          }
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
          const denied = await recordImportDenials(tx, state, selection, admission, copied, forgotten, facts);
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
          const denied = await recordRefusedImportDenials(tx, state, selection, admission, batch, forgotten,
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
        const selection = copyReadScope(tx.owner, scope);
        if (typeof query !== "string" || (intent !== "search" && intent !== "context") ||
            !options || typeof options !== "object") throw new CoreError("invalid_input");
        const { limit, offset } = options;
        validateLimit(limit);
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new CoreError("invalid_input");
        const terms = tokenizeT1(query);
        const coverage = { complete: true };
        if (terms.length === 0) return { segments: [], coverage };
        const rows = await visibleRows(getState(), selection);
        const documents = rows.map((row) => ({ ...row, text: row.content }));
        if (offset !== undefined) {
          const pool = rankLexical(documents, terms, RAW_FIND_DEPTH).map(publicSegment);
          const members = rows.map(({ ref }) => ref.id).sort();
          const state = await sha256Hex(JSON.stringify([members, pool]));
          return { segments: pool.slice(offset, offset + limit), coverage, page: { state, hasMore: offset + limit < pool.length } };
        }
        return { segments: rankLexical(documents, terms, limit).map(publicSegment), coverage };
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
        const rows = (await visibleRows(state, selection)).filter((row) => !after || pageOrder(row, after) > 0).sort(pageOrder);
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
        const forget = candidates.filter(({ fact }) => fact.kind === "text" && fact.origin === "forget");
        return async (getState, _markDirty, run) => {
          /** @type {RawSourceTuple[] | undefined} */
          const sources = includeDeletedSources ? [] : undefined;
          if (!candidates.length) return { rawDeleted: 0, ledgerBlanked: 0, ...(sources && { deletedSources: sources }) };
          const state = getState();
          const deleted = [];
          const deletedSources = new Set();
          const hasEdges = state.rationale.has(target.namespace);
          let denied = false;
          let rawDeleted = 0;
          for (const [id, row] of state.rawRows) {
            if (row.ref.namespace === target.namespace && await matches(row)) {
              state.rawRows.delete(id);
              state.rawConflicts.delete(id);
              state.receiptDenials.add(await receiptAddressKey(target.namespace, row));
              if (hasEdges) deleted.push(row);
              const { client, sessionId, messageId } = row;
              deletedSources.add(id);
              onDelete?.({ client, sessionId, messageId });
              sources?.push(sourceTuple(row));
              rawDeleted++;
            }
          }
          /** @param {RawEvidence} row @param {boolean} [canDeny] */
          async function matches(row, canDeny = true) {
            const candidate = await project(row);
            if (canDeny && forget.some(stored => factHidesRow(stored, candidate, policy) === true)) {
              denied = denyForgottenSource(state, target.namespace, row) || denied;
            }
            return candidates.some((stored) => factHidesRow(stored, candidate, policy) === true);
          }
          await invalidateRationaleSources(state, target.namespace, deleted);
          /** @type {Map<string, {erased: string[], retained: string[]}>} */
          const ledgerCopies = new Map();
          const ledgerBlanked = await blankCaptureMessages(state, target.namespace,
            ({ client, sessionId }, { id: messageId, content, occurredAtMs }) => {
              const source = { client, sessionId, messageId, content, occurredAtMs };
              const id = rawId(target, source, messageId);
              return matches(source, !state.rawRows.has(id) && !deletedSources.has(id));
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
          if (denied) advanceInspectEpoch(state, target.namespace);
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

  return { raw, denyForgottenTextSources, findVisibleSource, visibleRawRows, captureProofs, hasRawFence, lineageFenced, sourceWithholding, sourceLineageVisible,
    amendmentSource, receiptSourcesVisible, seedClientlessRaw,
    counters: () => ({ rawKeyConflict, rawArchiveRefused }) };
}
