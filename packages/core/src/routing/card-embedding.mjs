import { isWellFormedText } from "../capture/validate.mjs";
import { CoreError } from "../errors.mjs";
import { compareUtf8 } from "../utf8.mjs";
import { documentCardEmbeddingText } from "./card.mjs";

/** @import { ContextReadSet, DocumentCardEmbeddingCursor, DocumentCardStore, Scope } from "../ports/index.d.ts" */
/** @typedef {Parameters<NonNullable<DocumentCardStore["embeddingBacklog"]>>[2]} BacklogOptions */
/** @typedef {{ id: string, bodyRevision: number, contentHash: string, title: string | null, body: string }} BacklogCard */

// The existing per-input embedding bound allows 8,192 UTF-8 bytes including 16 bytes of overhead.
const maxEmbeddingTextBytes = 8192 - 16;
const encoder = new TextEncoder();

/** @param {unknown} model @param {number} dimensions */
export function validateCardEmbeddingTarget(model, dimensions) {
  if (!isWellFormedText(model) || !model || model.includes("\0") ||
      !Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 32768) {
    throw new CoreError("invalid_input");
  }
}

/** @param {ArrayLike<number> | undefined} vector @param {number} dimensions */
export function usableCardEmbedding(vector, dimensions) {
  if (!vector || vector.length !== dimensions) return false;
  let nonzero = false;
  for (let i = 0; i < dimensions; i++) {
    const value = Math.fround(vector[i]);
    if (!Number.isFinite(value)) return false;
    nonzero ||= value !== 0;
  }
  return nonzero;
}

/** @param {Scope["namespace"]} a @param {Scope["namespace"]} b */
function compareNamespace(a, b) {
  return a === b ? 0 : a === null ? -1 : b === null ? 1 : compareUtf8(a, b);
}

/**
 * @template {BacklogCard} Card
 * @param {ContextReadSet} readSet @param {BacklogOptions} options
 * @param {(scope: Scope, after: string, count: number) => Promise<Card[]>} page
 * @param {(scope: Scope, candidates: Card[]) => Promise<Card[]>} missingVisible
 * @returns {ReturnType<NonNullable<DocumentCardStore["embeddingBacklog"]>>}
 */
export async function collectCardEmbeddingBacklog({ owner, namespaces }, { model, dimensions, limit, after, onlyCardIds }, page, missingVisible) {
  validateCardEmbeddingTarget(model, dimensions);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER ||
      (onlyCardIds !== undefined && (!Array.isArray(onlyCardIds) || onlyCardIds.length > Math.min(8, limit) ||
        onlyCardIds.some(id => !isWellFormedText(id) || !id || id.includes("\0")))) ||
      (after != null && (!namespaces.includes(after.namespace) || !isWellFormedText(after.id) ||
        !after.id || after.id.includes("\0")))) {
    throw new CoreError("invalid_input");
  }
  const ordered = [...new Set(namespaces)].sort(compareNamespace);
  const start = after == null ? 0 : ordered.indexOf(after.namespace);
  const cards = [];
  let remaining = limit, skippedOverCap = 0;
  /** @type {DocumentCardEmbeddingCursor | null} */
  let last = null;
  for (const namespace of ordered.slice(start)) {
    const scope = { owner, namespace };
    let afterId = after?.namespace === namespace ? after.id : "";
    while (true) {
      const count = Math.min(remaining, 32);
      const candidates = await page(scope, afterId, count + 1);
      if (!candidates.length) break;
      if (!remaining) return { cards, next: last, skippedOverCap };
      const examined = candidates.slice(0, count);
      for (const card of await missingVisible(scope, examined)) {
        const text = documentCardEmbeddingText(card);
        if (text.length > maxEmbeddingTextBytes || encoder.encode(text).length > maxEmbeddingTextBytes) {
          skippedOverCap++;
        } else {
          cards.push({ ref: { scope, id: card.id, bodyRevision: card.bodyRevision }, contentHash: card.contentHash, text });
        }
      }
      afterId = examined.at(-1)?.id ?? afterId;
      last = { namespace, id: afterId };
      remaining -= examined.length;
      if (candidates.length <= count) break;
      if (!remaining) return { cards, next: last, skippedOverCap };
    }
  }
  return { cards, next: null, skippedOverCap };
}
