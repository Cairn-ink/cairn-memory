export { classifyDocumentMessage, routeDocumentMessages } from "./decision.mjs";
export { buildDocumentCard, cardPassageTexts, documentCardEmbeddingPayload, documentCardEmbeddingText,
  documentCardSearchText, DOCUMENT_CARD_SEARCH_TEXT_VERSION } from "./card.mjs";
export { readTimeMaskedPassageWithholding } from "../privacy/legacy-passages.mjs";
export { hasMaskEvidence } from "../privacy/mask-evidence.mjs";
export { createTextWithholding, createUnkeyedTextWithholding, readTimeMaskedTextWithholding } from "../privacy/withholds.mjs";
export { collectCardEmbeddingBacklog, usableCardEmbedding, validateCardEmbeddingTarget } from "./card-embedding.mjs";
export { selectDocumentPiece, documentCardFindItem } from "./piece.mjs";
export { rankDocumentCards } from "./rank.mjs";
export { createDocumentCardFingerprintCache, prepareDocumentCardVisibility, documentCardVisible, visibleDocumentCardRows, documentCardStaleness, resolveStaleReplacement, documentCardSourceWithheld } from "./visibility.mjs";
export * from "./amendments.mjs";
export { documentCardMemoryLinks } from "./memory-links.mjs";

// An explicit save may be cited through MCP or its originating client.
// The relation is symmetric but does not join two independent clients.
/** @param {{client: string, sessionId: string}} source */
export function explicitSaveAlias({ client, sessionId }) {
  if (!sessionId.startsWith("mcp-save:")) return undefined;
  return client === "mcp" ? "non-mcp" : "mcp";
}
