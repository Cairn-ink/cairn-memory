/** Normalizes engine input after enforcing the raw UTF-16 bound. Throws invalid_text on refusal. */
export declare function normalizeBoundedText(value: unknown, rawMax?: number): string;
/** Applies the normalized UTF-16 bound. Truncation preserves whole code points. */
export declare function boundedText(value: unknown, max: number, truncate?: boolean, rawMax?: number): string;
/** Replaces lone UTF-16 surrogates and removes NUL. */
export declare function cleanContent(text: string): string;
/** Historical capture pipeline: clean, NFKC, then apply hosted-current redaction. */
export declare function prepareHostedCaptureText(text: string): string;
/** The text as it was written, to keep beside its stored converted form. Undefined when both are the same text,
 * when more than the conversion changed it, or when either form holds a secret. */
export declare function originalTextOf(raw: string, content: string): string | undefined;
/** Captured text: the converted form that is stored, compared and searched, and the text as it was written if it differs. */
export declare function prepareCaptureText(raw: string): { content: string; original?: string };
/** The text as it was written, for a store that keeps it beside `content`: null unless it is another spelling of `content`. */
export declare function keptOriginal(content: string, original: unknown): string | null;
/** The text to show a person: as it was written, while the stored text is still its converted form.
 * `mask` is a masking rule that the caller applies to everything it shows. */
export declare function displayText(content: string, original: unknown, mask?: (text: string) => string): string;
/** NFKC, lowercase, collapse whitespace, then trim. */
export declare function normalizeForHash(text: string): string;

/** A normalized text without the marks at its end. */
export declare function withoutLastMark(text: string): string;
/** A sentence with each other last mark, and without one. Only a forgotten text may match these. */
export declare function lastMarkSpellings(text: string): string[];
/** What a saved document is as a whole: its text with and without the title, and as a memory of the same text would be stored. */
export declare function wholeDocumentTexts(text: string): string[];
/** New-content pipeline: clean, NFKC, mask, collapse whitespace, then trim. */
export declare function prepareCoreText(raw: string): string;
export declare function receiptExcerpt(text: string): string;

/** Mask contacts and secrets without changing other text. */
export declare function maskMemoryText(text: string): string;
export declare const MEMORY_MASK_RULES: readonly Readonly<{
  version: number;
  mask: (text: string) => string;
  triggers: readonly RegExp[];
}>[];
export declare function mayMaskMemoryText(text: string): boolean;
export declare const MASKED_MEMORY_MAX_UNITS: 600;
/** Maximum cumulative UTF-16 inputs to the keyless read-time masking pass. */
export declare const KEYLESS_MASK_WORK_UNITS: number;
export declare function exceedsMaskedMemoryLimit(raw: string): boolean;
export declare function maskedComparisonTexts(text: string, wholeSpellings?: Set<string>): string[];
export declare function maskedComparisonTexts(
  text: string, wholeSpellings: Set<string> | undefined, workLimit: number | undefined,
): string[] | null;
export declare function normalizeMemoryText(raw: string): string;
export declare function prepareMemoryText(raw: string): string;
/** What the earlier mask versions made of a new memory, where that differs from `text`. */
export declare function earlierMemoryTexts(raw: string, text: string): string[];
