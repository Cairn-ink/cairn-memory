import { CoreError } from "../errors.mjs";

/** @import { RawCorrectionStep, VersionedRawCorrectionStep } from "../ports/raw-corrections.d.ts" */
/** @typedef {Pick<RawCorrectionStep, "start" | "end" | "after">} Span */

/** @param {string} text @param {number} offset */
function splitsPair(text, offset) {
  return offset > 0 && offset < text.length &&
    text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff &&
    text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff;
}

/** @param {string} original @param {Span} step */
function validateSpan(original, { start, end, after }) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end ||
      end > original.length || splitsPair(original, start) || splitsPair(original, end) ||
      typeof after !== "string" || after.length < 1 || after.length > 1000) {
    throw new CoreError("invalid_input");
  }
}

/**
 * Applies active replacements in original UTF-16 coordinates and validates their bounds.
 * @param {string} original @param {readonly Span[]} activeSteps
 */
export function rebuildAppliedText(original, activeSteps) {
  if (activeSteps.length > 200) throw new CoreError("invalid_input");
  const sections = [];
  let offset = 0;
  for (const step of [...activeSteps].sort((a, b) => a.start - b.start)) {
    validateSpan(original, step);
    if (step.start < offset) throw new CoreError("invalid_input");
    sections.push(original.slice(offset, step.start), step.after);
    offset = step.end;
  }
  return sections.join("") + original.slice(offset);
}

/**
 * Replays a prefix of one Raw message's correction history.
 * @param {string} original @param {readonly VersionedRawCorrectionStep[]} steps @param {number} version
 */
export function appliedTextAtVersion(original, steps, version) {
  if (!Number.isSafeInteger(version) || version < 0 || version > steps.length) throw new CoreError("invalid_input");
  /** @type {Map<string, VersionedRawCorrectionStep>} */
  const active = new Map();
  let current = 0;
  let applied = original;
  for (const step of [...steps].sort((a, b) => a.version - b.version)) {
    if (step.version !== ++current) throw new CoreError("invalid_input");
    if (step.state === "withdrawn" &&
        (step.amends === null || step.after !== original.slice(step.start, step.end))) {
      throw new CoreError("invalid_input");
    }
    if (step.amends !== null && !active.delete(step.amends)) throw new CoreError("invalid_input");
    // A row later marked amended was itself active when written.
    if (step.state !== "withdrawn") active.set(step.correctionId, step);
    if (current === version) applied = rebuildAppliedText(original, [...active.values()]);
  }
  return applied;
}

/**
 * Validate a new history row and rebuild the projection it would produce.
 * @param {string} original @param {readonly VersionedRawCorrectionStep[]} current @param {VersionedRawCorrectionStep} step
 * @returns {string | null}
 */
export function applyCorrectionStep(original, current, step) {
  if (step.version !== current.length + 1) throw new CoreError("invalid_input");
  validateSpan(original, step);
  const active = current.filter(row => row.state === "active");
  const restoresOriginal = step.after === original.slice(step.start, step.end);
  if (step.amends === null) {
    if (step.state !== "active" || restoresOriginal) throw new CoreError("invalid_input");
  } else {
    const index = active.findIndex(row => row.correctionId === step.amends);
    const amended = active[index];
    if (!amended || amended.start !== step.start || amended.end !== step.end ||
        step.state !== (restoresOriginal ? "withdrawn" : "active")) {
      throw new CoreError("invalid_input");
    }
    active.splice(index, 1);
  }
  if (step.state === "active") active.push(step);
  return active.length > 0 ? rebuildAppliedText(original, active) : null;
}
