import { redactV1 } from "../privacy/redact.mjs";
import { normalizeMemoryText } from "../privacy/text.mjs";

export { maskSecrets as redactSecrets } from "../privacy/redact.mjs";

/** Preserve the historical extraction admission rules for pure secret output.
 * @param {string} text @param {number} max
 */
export function prepareExtractionText(text, max) {
  const historical = redactV1(text.normalize("NFKC")).replace(/\s+/gu, " ").trim();
  if (!historical || historical === "[REDACTED]" || historical.includes("\0") || historical.length > max) return null;
  return normalizeMemoryText(text);
}
