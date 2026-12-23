import { cleanContent, originalTextOf } from "../privacy/text.mjs";
import { isMarkerOnly, redactDocumentText } from "./redaction.mjs";

/** Largest message, in UTF-16 units, that capture accepts and a card can hold. */
export const RAW_MESSAGE_MAX_UNITS = 20_000;

const REVISION = 1;
const BODY_LIMIT = RAW_MESSAGE_MAX_UNITS;
const EMBEDDING_HEAD_LIMIT = 4_000;
// Capture's per-input rule is 8,192 UTF-8 bytes less 16 bytes of request overhead (service/capture.mjs).
const EMBEDDING_TEXT_MAX_BYTES = 8_176;
const TITLE_LIMIT = 200;
const encoder = new TextEncoder();

/** Version of the redacted text used for indexing and embedding document cards. */
export const DOCUMENT_CARD_SEARCH_TEXT_VERSION = 1;

/** @param {{ title: string | null, body: string }} card */
export function documentCardSearchText({ title, body }) {
  return title ? `${title}\n\n${body}` : body;
}

/** @param {{ title: string | null, body: string }} card */
export function documentCardEmbeddingText({ title, body }) {
  const head = body.slice(0, EMBEDDING_HEAD_LIMIT);
  const unitBounded = documentCardSearchText({ title, body: body.length > EMBEDDING_HEAD_LIMIT ? atBoundary(head) : body });
  if (encoder.encode(unitBounded).byteLength <= EMBEDDING_TEXT_MAX_BYTES) return unitBounded;

  const titlePrefix = title ? `${title}\n\n` : "";
  const budget = EMBEDDING_TEXT_MAX_BYTES - encoder.encode(titlePrefix).byteLength;
  // Built cards have at most 200 title units, but callers can supply their own title.
  if (budget < 0) return byteBoundedPrefix(titlePrefix, EMBEDDING_TEXT_MAX_BYTES);
  return titlePrefix + atBoundary(byteBoundedPrefix(head, budget));
}

/** @param {string} text @param {number} budget */
function byteBoundedPrefix(text, budget) {
  const { read } = encoder.encodeInto(text, new Uint8Array(budget));
  return text.slice(0, read);
}

/** @param {string} head */
function atBoundary(head) {
  const midpoint = head.length / 2;
  let end = head.lastIndexOf("\n\n");
  if (end <= midpoint) end = head.lastIndexOf("\n");
  if (end <= midpoint) {
    for (const match of head.matchAll(/[。！？!?]|\.(?=\s)/gu)) end = match.index + match[0].length;
  }
  return end > midpoint ? head.slice(0, end) : head.replace(/[\uD800-\uDBFF]$/u, "");
}

/** @typedef {{title: string | null, body: string, sentences: readonly {start: number, end: number}[]}} CardText */

/** @param {CardText} card */
export function cardPassageTexts({ title, body, sentences }) {
  const texts = sentences.map(({ start, end }) => body.slice(start, end));
  if (title) texts.push(title);
  return texts;
}

/** @param {CardText} card */
export function documentCardEmbeddingPayload(card) {
  return /** @type {[string, string, ...string[]]} */ ([documentCardEmbeddingText(card), card.body, ...cardPassageTexts(card)]);
}

/** @param {string} body @param {import("./index.mjs").DocumentMessageRef} source */
function sentenceSources(body, source) {
  /** @type {import("./index.mjs").DocumentSentence[]} */
  const sentences = [];
  let lineStart = 0;
  for (const line of body.split("\n")) {
    let start = 0;
    for (const match of line.matchAll(/[。！？!?]|\.(?= |$)|$/gu)) {
      const end = match.index + match[0].length;
      const text = line.slice(start, end);
      const trimmed = text.trim();
      if (trimmed) {
        sentences.push({
          start: lineStart + start + text.length - text.trimStart().length,
          end: lineStart + start + text.trimEnd().length,
          source,
        });
      }
      start = end;
    }
    lineStart += line.length + 1;
  }
  return sentences;
}

/** @param {readonly (string | number | null)[]} identity @returns {Promise<string>} */
export async function identityDigest(identity) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(identity)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** @param {import("./index.mjs").DocumentMessageRef} source */
async function cardId({ scope, client, canonicalSessionKey, messageId }) {
  const identity = ["document-card", scope.owner, scope.namespace, client, canonicalSessionKey, messageId, REVISION];
  return identityDigest(identity);
}

/** @param {string} body */
function titleLine(body) {
  return body.split("\n").find(line => line.trim())?.trim();
}

/** The card as it was written. Each part is kept only beside its own converted form.
 * @param {string} text @param {string} title @param {string} body
 * @returns {{ title?: string, body: string } | undefined}
 */
function originalCard(text, title, body) {
  const own = originalTextOf(text.replaceAll("\r\n", "\n").split("\n").map(line => line.trimEnd()).join("\n"), body);
  if (own === undefined) return;
  const line = titleLine(own) ?? "";
  let end = 0;
  // A long first line is cut at the converted length, and one character can become several.
  for (let length = 0; end < line.length && length < title.length;) {
    const character = String.fromCodePoint(/** @type {number} */ (line.codePointAt(end)));
    length += character.normalize("NFKC").length;
    end += character.length;
  }
  // A cut can end a string where it looks like a secret, so the title is checked again on its own.
  const ownTitle = [line, line.slice(0, end)].map(candidate => originalTextOf(candidate, title)).find(candidate => candidate !== undefined);
  return { ...(ownTitle === undefined ? {} : { title: ownTitle }), body: own };
}

/** @param {import("./index.mjs").DocumentCardDropReason} reason
 * @returns {import("./index.mjs").DocumentCardBuild}
 */
function dropped(reason) {
  return { card: null, drops: { [reason]: 1 } };
}

/** @param {import("./index.mjs").DocumentMessage} message
 * @param {import("./index.mjs").DocumentSession} session
 * @returns {Promise<import("./index.mjs").DocumentCardBuild>}
 */
export async function buildDocumentCard(message, { scope, client, canonicalSessionKey }) {
  if (cleanContent(message.content) !== message.content) return dropped("ill_formed_text");
  if (typeof canonicalSessionKey !== "string" || !canonicalSessionKey) return dropped("missing_session_key");
  const body = redactDocumentText(message.content, true);
  if (body === null) return dropped("unmappable_redaction");
  if (isMarkerOnly(body)) return dropped("marker_only");
  if (body.length > BODY_LIMIT) return dropped("oversize");
  const firstLine = titleLine(body);
  if (firstLine === undefined) return dropped("empty_body");
  const title = firstLine.slice(0, TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/u, "");
  const date = message.occurredAtMs ?? null;
  const original = message.original === undefined ? undefined : originalCard(message.original, title, body);
  const source = { scope: { owner: scope.owner, namespace: scope.namespace }, client, canonicalSessionKey, messageId: message.id };
  return {
    card: { id: await cardId(source), revision: REVISION, title, date, body, source, sentences: sentenceSources(body, source),
      ...(original === undefined ? {} : { original }) },
    drops: {},
  };
}
