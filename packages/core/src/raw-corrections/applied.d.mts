import type { RawCorrectionStep, VersionedRawCorrectionStep } from "../ports/raw-corrections.d.ts";

export function rebuildAppliedText(
  original: string,
  activeSteps: readonly Pick<RawCorrectionStep, "start" | "end" | "after">[],
): string;

export function appliedTextAtVersion(
  original: string,
  steps: readonly VersionedRawCorrectionStep[],
  version: number,
): string;

export function applyCorrectionStep(
  original: string,
  current: readonly VersionedRawCorrectionStep[],
  step: VersionedRawCorrectionStep,
): string | null;
