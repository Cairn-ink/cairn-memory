import { CoreError } from "../errors.mjs";
import { documentCardStaleness, documentCardVisible } from "../routing/visibility.mjs";
import { detach } from "../capture/validate.mjs";
import { itemRef, legacyNamespace } from "./context-read-input.mjs";

/** @import { CallOptions, DocumentCardStore, StoredDocumentCardRecord, Tx, VisibilityFence } from "../ports/index.d.ts" */
/** @import { DocumentCardMemoryState } from "../routing/visibility.mjs" */
/** @import { ContextCardEvidence, ContextEvidenceRow, ContextMemoryEvidence, ContextReadIntent,
  ContextReadRef, ContextReadSet, ContextReadStore } from "../ports/host.d.ts" */
/** @typedef {ReturnType<typeof import("./context-read-tokens.mjs").readTokenSigner>} Signer */
/** @typedef {ContextMemoryEvidence | ContextCardEvidence} Evidence */

/** @typedef {DocumentCardStore<StoredDocumentCardRecord>} CardStore */

export const OMISSIONS_NOTICE = /** @type {const} */ ("Some items were omitted.");

/** @param {import("./context-read-pack.mjs").AssemblyValue} value @param {boolean} omitted */
export function withOmissions(value, omitted) {
  const { omissions: _notice, ...rest } = value;
  return omitted ? { ...rest, omissions: OMISSIONS_NOTICE } : rest;
}

/** @param {CardStore | undefined} store */
export const hasContextCardLoader = store => typeof store?.visibilityInputs === "function";

/** @param {CardStore | undefined} store @param {Tx} tx @param {ContextReadRef} ref
 * @param {ContextCardEvidence} [item] @param {StoredDocumentCardRecord} [linked] @param {() => void} [active] @param {"ref" | "page"} [proof]
 * @param {(snapshotOnly: boolean) => void} [report] */
export async function contextCardVerdict(store, tx, ref, item, linked, active, proof, report) {
  if (ref.type !== "card" || typeof store?.visibilityInputs !== "function") return null;
  const refs = [itemRef(ref)];
  const strict = proof && await store.visibilityInputs(tx, ref.scope, refs, { linkedCardProof: proof });
  try {
    const [input] = proof ? strict ?? [] : await store.visibilityInputs(tx, ref.scope, refs);
    active?.();
    if (!input?.card || input.card.id !== ref.id || input.card.scope.owner !== ref.scope.owner ||
        input.card.scope.namespace !== ref.scope.namespace) return null;
    const { origin, title, body } = input.card;
    if (proof && (!input.version || input.sourceWithheld !== false || body === undefined || title === undefined ||
        JSON.stringify(input.card.sourceMemories) !== JSON.stringify(linked?.sourceMemories))) return null;
    if (item && ((origin ?? "router") !== item.origin ||
        (title !== undefined && (title ?? "") !== item.title) ||
        (body !== undefined && body !== item.body))) return null;
    const card = item ? { ...input.card, title: item.title, body: item.body } : input.card;
    const evidence = { ...input, requestedScope: ref.scope, card };
    let snapshotOnly = report && input.snapshotOnly === true &&
      evidence.fingerprintKey == null && evidence.legacyFingerprint === undefined;
    const load = evidence.maskedTextKeys;
    if (snapshotOnly && load) {
      evidence.maskedTextKeys = async () => {
        const keys = await load();
        if (keys.fingerprintKey !== null || keys.digesters !== undefined) snapshotOnly = false;
        return keys;
      };
    }
    const verdict = await documentCardVisible(evidence);
    active?.();
    if (!verdict.visible || (linked && (documentCardStaleness({ card: linked, memoryStates: input.memoryStates }) ||
        (input.version && (input.version.revision !== ref.revision || input.version.bodyRevision !== ref.bodyRevision))))) return null;
    report?.(snapshotOnly === true);
    return verdict;
  } catch {
    return null;
  }
}

/** @param {ContextEvidenceRow} row @param {boolean} [lineageEnabled] */
export function legacyContextCard(row, lineageEnabled = false) {
  return row.type === "card" && (row.item.origin === "engine" || (lineageEnabled && row.lineageStamp != null));
}

/** @param {CardStore | undefined} cards @param {ContextReadStore} store @param {VisibilityFence} fence
 * @param {Tx} tx @param {ContextReadSet} readSet @param {Extract<ContextEvidenceRow, {type: "card"}>} row
 * @param {boolean} lineageEnabled @param {() => void} [active] @param {"ref" | "page"} [proof]
 * @param {boolean} [sessionPicked] */
export async function linkedContextCard(cards, store, fence, tx, readSet, row, lineageEnabled, active, proof, sessionPicked) {
  const { ref } = row.item;
  // The record supplies the links, explicit staleness markers and projection date.
  const card = await cards?.get(tx, ref.scope, ref.id);
  active?.();
  if (card?.id !== ref.id || card.scope.owner !== ref.scope.owner || card.scope.namespace !== ref.scope.namespace ||
      (!card.sourceMemories.length && !(sessionPicked && proof && (card.sourceMessage || card.sentences.length)))) return null;
  const refs = card.sourceMemories.map(({ id, revision }) => ({ type: /** @type {const} */ ("memory"), scope: ref.scope, id, revision }));
  if (hasContextCardLoader(cards)) {
    if ((proof ? card.title ?? "" : card.title) !== row.item.title || card.body !== row.item.body ||
        (proof && ((card.origin ?? "router") !== row.item.origin || row.item.state !== "active"))) return null;
    if (!await contextCardVerdict(cards, tx, ref, row.item, card, active, proof)) return null;
    if (proof) {
      try {
        await assertContextVisible(fence, tx, readSet, refs, "current", "evidence_unavailable");
      } catch (error) {
        if (error instanceof CoreError && error.code === "evidence_unavailable") return null;
        throw error;
      }
    }
    return card;
  }
  if (proof || !legacyContextCard(row, lineageEnabled)) return null;
  const rows = await store.evidence(tx, readSet, refs, "current");
  active?.();
  /** @type {Map<string, DocumentCardMemoryState>} */
  const memoryStates = new Map();
  for (const [i, ref] of refs.entries()) {
    const row = rows[i];
    if (row?.type === "memory" && row.ref.id === ref.id && row.ref.scope.owner === ref.scope.owner &&
        row.ref.scope.namespace === ref.scope.namespace && row.metadata.state === "active") {
      memoryStates.set(ref.id, { status: "visible", revision: row.ref.revision, correctedRevisions: [] });
    }
  }
  if (documentCardStaleness({ card, memoryStates })) return null;
  try {
    await assertContextVisible(fence, tx, readSet, [ref, ...refs], "current", "snapshot_stale");
  } catch (error) {
    if (error instanceof CoreError && error.code === "snapshot_stale") return null;
    throw error;
  }
  return card;
}

const encoder = new TextEncoder();

/** @param {unknown} value */
export function responseBytes(value) {
  return encoder.encode(JSON.stringify({ ok: true, value })).length;
}

/** @param {ContextReadRef} ref @param {boolean} [ranked] */
export function legacyRef(ref, ranked = false) {
  const base = { type: ref.type, namespace: legacyNamespace(ref.scope) };
  const id = { [ref.type === "memory" ? "memoryId" : "cardId"]: ref.id };
  const revision = { revision: ref.revision };
  return { ...base, ...(ranked ? { ...revision, ...id } : { ...id, ...revision }),
    ...(ref.type === "card" && { bodyRevision: ref.bodyRevision }) };
}

/** @param {Evidence} item */
export function legacyEvidence(item) {
  const ref = legacyRef(item.ref);
  if (item.type === "card") {
    const { type, state, support, origin, builtAt, clusterKey, status, sourceRevisions,
      title, body, qualification, provenance, bindings, triggerMemoryRefs } = item;
    return { type, ref, state, support, origin,
      ...(origin === "engine" && { builtAt, clusterKey, status, sourceRevisions }),
      title, body, qualification, provenance, bindings, triggerMemoryRefs: triggerMemoryRefs.map(ref => legacyRef(ref)) };
  }
  const { type, state, reviewState, filing, kind, origin, confidence, text, qualification, provenance } = item;
  const sources = provenance.sources.map(({ type, scope, memoryId, memoryRevision, receiptId, contentIdentity, completeness }) =>
    ({ type, namespace: legacyNamespace(scope), memoryId, memoryRevision, receiptId, contentIdentity, completeness }));
  return { type, ref, state, reviewState, filing, kind, origin, confidence, content: text,
    qualification, provenance: { ...provenance, sources } };
}

/** @param {ContextEvidenceRow} row @param {Signer} signer @returns {Promise<Evidence>} */
export async function qualifyEvidence(row, signer) {
  if (row.type === "card") return row.item;
  const { ref, text, metadata, qualification, sourceAccess, receipts, receiptCoverage } = row;
  const { scope, id: memoryId, revision: memoryRevision } = ref;
  const selected = receipts.slice(0, 16);
  const sources = sourceAccess === "available" ? await Promise.all(selected.map(async receipt => ({
    type: /** @type {const} */ ("receipt"), scope, memoryId, memoryRevision, receiptId: receipt.id,
    contentIdentity: await signer.receipt([legacyNamespace(scope), memoryId, memoryRevision, receipt.id,
      receipt.client, receipt.sessionId, receipt.eventId, receipt.role, receipt.excerpt]),
    completeness: /** @type {const} */ ("excerpt-only"),
  }))) : [];
  let assessed = null;
  if (qualification) {
    const { anchors } = qualification;
    if (anchors !== undefined && !Array.isArray(anchors)) throw new CoreError("internal_error");
    assessed = { ...qualification, sourceText: "read-separately", ...(Array.isArray(anchors) && {
      anchors: anchors.map(anchor => {
        if (anchor === null || typeof anchor !== "object" || Array.isArray(anchor)) throw new CoreError("internal_error");
        const { text: _text, ...safe } = anchor;
        return safe;
      }),
    }) };
  }
  return { type: "memory", ref, ...metadata, text, qualification: assessed,
    provenance: {
      sources, sourceAccess,
      receiptMetadata: selected.map(({ id: receiptId }) => ({ memoryId, memoryRevision, receiptId })),
      completeness: "excerpt-only", conversationCoverage: "unknown", meaning: "unassessed",
      attribution: { status: "unassessed", commitment: "unknown" },
      corroboration: "not-assessed",
      coverage: { status: receiptCoverage.status, included: receiptCoverage.included, omitted: receiptCoverage.omitted },
    } };
}

/** @param {VisibilityFence} fence @param {Tx} tx @param {ContextReadSet} readSet @param {readonly ContextReadRef[]} refs
 * @param {ContextReadIntent} intent @param {"evidence_unavailable" | "cursor_stale" | "snapshot_stale"} code */
export async function assertContextVisible(fence, tx, readSet, refs, intent, code) {
  if (!refs.length) return;
  const selection = { owner: readSet.owner, namespaces: readSet.namespaces };
  const visible = await fence.assertVisible(tx, selection, refs.map(itemRef), intent === "history" ? "read" : undefined);
  if (refs.some(ref => !visible.some(row =>
    row.type === ref.type && row.namespace === ref.scope.namespace && row.id === ref.id))) throw new CoreError(code);
}

/** @template A, B @param {[A, B, CallOptions?]} args @returns {[A, B, CallOptions]} */
export function snapshotContextCall([readSet, input, options]) {
  const [set, request] = detach(/** @type {[A, B]} */ ([readSet, input]), "invalid_input");
  return [set, request, { signal: options?.signal, deadlineAtMs: options?.deadlineAtMs }];
}

/** @template T
 * @param {import("../ports/index.d.ts").UnitOfWork} uow @param {string} owner
 * @param {AbortSignal | undefined} signal @param {(tx: import("../ports/index.d.ts").Tx) => Promise<T>} read */
export function runContextRead(uow, owner, signal, read) {
  return uow.runContextRead ? uow.runContextRead(owner, signal, read) : uow.run(owner, { readOnly: true }, read);
}
