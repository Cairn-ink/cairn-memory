export const DEFAULT_MODEL = 'gpt-4.1-mini-2025-04-14';
export const EXPERIMENTAL_EXTRACTION_MODEL = 'gpt-5.4-mini-2026-03-17';
export const LUNA_EXTRACTION_MODEL = 'gpt-5.6-luna';
export const SOL_RATIONALE_MODEL = 'gpt-5.6-sol';

export const LEGACY_HOST_MODELS = Object.freeze({
  extractionModel: EXPERIMENTAL_EXTRACTION_MODEL,
  qualifyModel: EXPERIMENTAL_EXTRACTION_MODEL,
  qualifyCandidatesModel: EXPERIMENTAL_EXTRACTION_MODEL,
  reconcileModel: EXPERIMENTAL_EXTRACTION_MODEL,
  selectModel: EXPERIMENTAL_EXTRACTION_MODEL,
  rankModel: EXPERIMENTAL_EXTRACTION_MODEL,
  classifyModel: LUNA_EXTRACTION_MODEL,
  rationaleModel: LUNA_EXTRACTION_MODEL,
  basisModel: LUNA_EXTRACTION_MODEL,
  episodeModel: LUNA_EXTRACTION_MODEL,
});

const baseline = Object.freeze({ model: DEFAULT_MODEL, contextWindow: 1047576,
  reservationUnits: 4448, inputRate: 0.4, outputRate: 1.6 });
const experimental = Object.freeze({ model: EXPERIMENTAL_EXTRACTION_MODEL, contextWindow: 400000,
  reasoning: Object.freeze({ effort: 'none' }), reservationUnits: 9876,
  inputRate: 0.75, outputRate: 4.5 });
// Input accounting uses the USD0.20/M base rate plus the 1.25x cache-write
// premium as an upper estimate, not an invoice. Ceil(7024 * .25 + 1024 * 1.2)
// reserves 2985 microUSD per attempt, including count and failed requests.
const luna = Object.freeze({ model: LUNA_EXTRACTION_MODEL, contextWindow: 1050000,
  reasoning: Object.freeze({ effort: 'none' }), reservationUnits: 2985,
  inputRate: 0.25, outputRate: 1.2 });
const lunaClassify = Object.freeze({ ...luna, reasoning: Object.freeze({ effort: 'low' }) });
// Current Sol base input/output pricing is USD4/20 per million tokens.
// Reserve input at the 1.25x cache-write ceiling, not an assumed invoice rate.
const sol = Object.freeze({ model: SOL_RATIONALE_MODEL, contextWindow: 1050000,
  reasoning: Object.freeze({ effort: 'none' }), reservationUnits: 55600,
  inputRate: 5, outputRate: 20 });

function rationaleProfile(model) {
  if (![DEFAULT_MODEL, LUNA_EXTRACTION_MODEL, SOL_RATIONALE_MODEL].includes(model)) {
    throw new Error('invalid_openai_configuration');
  }
  return model === DEFAULT_MODEL ? baseline : model === LUNA_EXTRACTION_MODEL ? luna : sol;
}

// No episode model is selected implicitly, including from extraction settings.
export function episodeProfile(model) {
  if (model === undefined) return undefined;
  if (model === EXPERIMENTAL_EXTRACTION_MODEL) return experimental;
  return rationaleProfile(model);
}

function miniProfile(model = DEFAULT_MODEL) {
  if (model === DEFAULT_MODEL) return baseline;
  if (model === EXPERIMENTAL_EXTRACTION_MODEL) return experimental;
  throw new Error('invalid_openai_configuration');
}

export function modelProfile(extractionModel = DEFAULT_MODEL, rationaleModel = DEFAULT_MODEL,
  basisModel = DEFAULT_MODEL, { selectModel, rankModel, classifyModel, qualifyModel, qualifyCandidatesModel, reconcileModel } = {}) {
  if (extractionModel !== DEFAULT_MODEL && extractionModel !== EXPERIMENTAL_EXTRACTION_MODEL &&
      extractionModel !== LUNA_EXTRACTION_MODEL) {
    throw new Error('invalid_openai_configuration');
  }
  const relate = rationaleProfile(rationaleModel); const reviewBasis = rationaleProfile(basisModel);
  return Object.freeze({ extract: extractionModel === DEFAULT_MODEL ? baseline :
    extractionModel === EXPERIMENTAL_EXTRACTION_MODEL ? experimental : luna,
    qualify: miniProfile(qualifyModel), qualifyCandidates: miniProfile(qualifyCandidatesModel),
    relate, reviewBasis,
    classify: classifyModel === LUNA_EXTRACTION_MODEL ? lunaClassify : miniProfile(classifyModel),
    select: miniProfile(selectModel), rank: miniProfile(rankModel),
    reconcile: miniProfile(reconcileModel) });
}
