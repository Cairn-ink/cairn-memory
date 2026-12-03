import { callBuiltModel, emitDiagnostic, MIN_CONTEXT_WINDOW } from '../capture/model-call.mjs';
import { countTokens, MODEL_INPUT_TOKENS } from '../capture/request-size.mjs';
import { validateDenseArray, validateObject } from '../capture/validate.mjs';
import { CoreError, isCoreError } from '../errors.mjs';
import { REGROUP_TOPICS_PROMPT } from './generated/regroup-prompt.mjs';
import {
  MAX_ISLANDS, MAX_NAME_TOPICS, MAX_PARENTS, protectedParents, regroupCandidates, regroupMode, regroupTargets,
  validateRegroupProposal,
} from './regroup-plan.mjs';

/** @import { BuiltModelRequest } from '../capture/model-call.mjs' */
/** @import { ModelDispatchOptions, ModelPort, TopicRegroupProposal, TopicRegroupSnapshot, Tx } from '../ports/index.d.ts' */
/** @import { RegroupOptions, RegroupResult } from './regroup.mjs' */

const MAX_OUTPUT_TOKENS = 2048;
const MAX_TITLE_POINTS = 80;
const OUTPUT_NAME_RESERVE = 64;
const REQUEST_FRAMING_TOKENS = 32;

/** @param {Iterable<string>} texts */
export function regroupNameLanguage(texts) {
  let hasHan = false;
  for (const text of texts) {
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'Japanese';
    hasHan ||= /\p{Script=Han}/u.test(text);
  }
  return hasHan ? 'Traditional Chinese (zh-TW, 繁體中文)' : 'English';
}

/** @param {Record<string, object>} properties */
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
/** @param {object} items @param {number} maxItems @param {number} [minItems] */
const array = (items, maxItems, minItems = 1) => ({ type: 'array', items, minItems, maxItems });
const string = { type: 'string' };

/** @param {unknown} raw @param {boolean} join @param {number} topicCount */
function expandOutput(raw, join, topicCount) {
  if (join) {
    const { assignments, newIsland } = validateObject(raw, ['assignments', 'newIsland']);
    const assigned = validateDenseArray(assignments, 0, topicCount).map(row => {
      const { t, p } = validateObject(row, ['t', 'p']);
      return { topicId: t, islandIds: p };
    });
    if (newIsland === undefined || newIsland === null) return { assignments: assigned };
    const { n, t, h } = validateObject(newIsland, ['n', 't', 'h']);
    return { assignments: assigned, newIsland: { title: n, topicIds: t, nameFrom: h } };
  }
  const { islands } = validateObject(raw, ['islands']);
  return { islands: validateDenseArray(islands, 1, Array.isArray(islands) ? islands.length : 0).map(row => {
    const { i, n, t, h } = validateObject(row, ['i', 'n', 't', 'h']);
    return { keepId: i, title: n, topicIds: t, nameFrom: h };
  }) };
}

/** @param {ModelPort} model @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal['mode']} mode
 * @param {TopicRegroupSnapshot['topics']} candidates
 * @param {boolean} allowNewIsland
 * @param {string} nameLanguage @param {RegroupOptions['deadline']} deadline
 * @returns {BuiltModelRequest<TopicRegroupProposal>} */
function regroupRequest(model, snapshot, mode, candidates, allowNewIsland, nameLanguage, deadline) {
  const existing = (mode === 'join' ? regroupTargets(snapshot) : snapshot.islands)
    .map((island, index) => ({ ...island, alias: 'i' + index.toString(36) }));
  const names = (/** @type {string | null} */ title) => title === null ? null : [...title].slice(0, MAX_TITLE_POINTS).join('');
  const topics = candidates.map(({ id, title, members }, index) =>
    ({ id: 't' + index.toString(36), title: names(title), members }));
  if (!Number.isSafeInteger(model.contextWindow) || model.contextWindow < MIN_CONTEXT_WINDOW) throw new CoreError('context_budget_exceeded');
  const maxInput = Math.min(MODEL_INPUT_TOKENS, model.contextWindow - MAX_OUTPUT_TOKENS);
  const system = REGROUP_TOPICS_PROMPT;
  const schemaName = 'cairn_regroup';

  /** @param {number} size */
  const build = size => {
    const sent = topics.slice(0, size);
    const coveredTopicIds = candidates.slice(0, size).map(({ id }) => id);
    const covered = new Map(coveredTopicIds.map((id, index) => [id, sent[index].id]));
    const protectedIds = mode === 'full' ? protectedParents(snapshot, new Set(coveredTopicIds)) : new Set();
    const newIslands = mode === 'join' ? Number(allowNewIsland && snapshot.islands.length < MAX_ISLANDS) :
      Math.max(0, MAX_ISLANDS - protectedIds.size);
    const islands = existing.map(({ id, alias, title, topicIds }) => ({ id: alias, title: names(title),
      ...(mode === 'full' && {
        topicIds: topicIds.flatMap(child => covered.get(child) ?? []),
        ...(protectedIds.has(id) && { protected: true }),
      }),
    }));
    const input = { nameLanguage, topics: sent, islands, newIslands };
    const pickParents = Math.min(MAX_PARENTS, islands.length);
    const group = { n: string, t: array(string, size), h: array(string, Math.min(MAX_NAME_TOPICS, size)) };
    const noIsland = { type: 'null' };
    const schema = mode === 'join'
      ? object({ assignments: array(object({ t: string, p: array(string, pickParents, 0) }), size, 0),
        newIsland: newIslands ? { anyOf: [object(group), noIsland] } : noIsland })
      : object({ islands: array(object({
        i: islands.length ? (newIslands ? { anyOf: [string, noIsland] } : string) : noIsland,
        ...group,
      }), MAX_ISLANDS) });
    const request = { system, input, schema, schemaName, maxOutputTokens: MAX_OUTPUT_TOKENS };
    // Count the encoded input embedded in its envelope, including the structured-output schema.
    const sizingText = JSON.stringify({ ...request, model: model.model, input: JSON.stringify(input) });
    return { request, sizingText, coveredTopicIds };
  };

  /** @param {number} size */
  const fits = size => {
    deadline?.check();
    const { request, sizingText } = build(size);
    // The provider hook accounts for its exact framing and its own input limit.
    if (countTokens(model, sizingText) + REQUEST_FRAMING_TOKENS > maxInput) return false;
    try { if (model.fits?.('regroup', request) === false) return false; }
    catch { return false; }
    const { topics, islands, newIslands } = request.input;
    let example;
    let nameReserve = 0;
    if (mode === 'join') {
      const ids = topics.map(({ id }) => id);
      const p = islands.slice(-MAX_PARENTS).map(({ id }) => id);
      example = { assignments: ids.map(t => ({ t, p })), newIsland: newIslands
        ? { n: '', t: ids, h: ids.slice(-MAX_NAME_TOPICS) } : null };
      nameReserve = newIslands ? OUTPUT_NAME_RESERVE : 0;
    } else {
      const slots = Math.min(MAX_ISLANDS, islands.length + (newIslands ?? 0));
      const ids = topics.map(({ id }) => id);
      example = { islands: Array.from({ length: slots }, (_, index) => ({
        i: islands.at(-1 - index)?.id ?? null, n: '', t: index < MAX_PARENTS ? ids : [],
        h: ids.slice(-MAX_NAME_TOPICS),
      })) };
      nameReserve = slots * OUTPUT_NAME_RESERVE;
    }
    const outputFits = countTokens(model, JSON.stringify(example)) + nameReserve <= MAX_OUTPUT_TOKENS;
    deadline?.check();
    return outputFits;
  };

  let low = 0, high = candidates.length;
  while (low < high) {
    const size = Math.ceil((low + high) / 2);
    if (fits(size)) low = size; else high = size - 1;
  }
  if (low === 0) throw new CoreError('context_budget_exceeded');
  const { request, sizingText, coveredTopicIds } = build(low);
  const ids = new Map([
    ...coveredTopicIds.map((id, index) => [topics[index].id, id]),
    ...existing.map(({ alias, id }) => [alias, id]),
  ]);
  return {
    stage: 'regroup', request, sizingText,
    decode(raw, report) {
      try {
        const proposal = validateRegroupProposal(snapshot, mode, expandOutput(raw, mode === 'join', low),
          id => ids.get(id), coveredTopicIds);
        if (proposal.mode === 'join' && proposal.newIsland && !request.input.newIslands) throw new CoreError('invalid_input');
        return proposal;
      } catch {
        report('regroup', 'core_validation', 'invalid_regroup');
        throw new CoreError('invalid_model_output');
      }
    },
  };
}

/** @typedef {{snapshot: TopicRegroupSnapshot; mode: 'join' | 'full';
 * candidates: TopicRegroupSnapshot['topics']; nameLanguage: string}} RegroupBatch */

/** @param {RegroupOptions} options @param {RegroupBatch} batch @param {boolean} allowNewIsland */
async function applyBatch({ uow, scope, placement, model, gate, deadline, signal, onDiagnostic }, batch, allowNewIsland) {
  const { regroupSnapshot, applyRegroup } = placement;
  if (!regroupSnapshot || !applyRegroup) throw new CoreError('capability_unavailable');
  const { snapshot, mode, candidates, nameLanguage } = batch;
  const snapshotKey = JSON.stringify(snapshot);
  /** @param {Tx} tx */
  const validateSnapshot = async tx => {
    const current = await regroupSnapshot.call(placement, tx, scope);
    if (JSON.stringify(current) !== snapshotKey) throw new CoreError('topic_index_moved');
  };
  const validateFresh = () => uow.run(scope.owner, { readOnly: true }, validateSnapshot);
  /** @type {NonNullable<ModelDispatchOptions['startSend']>} */
  const startSend = async send => {
    const { started } = await uow.run(scope.owner, { pauseLock: true }, async tx => {
      await validateSnapshot(tx);
      // Order the transport start against owner writes and release the locks before waiting for I/O.
      const started = send();
      void started.catch(() => {});
      return { started };
    });
    return started;
  };

  /** @type {TopicRegroupProposal} */
  let proposal = { mode: 'full', islands: [], coveredTopicIds: [] };
  if (candidates.length) {
    if (typeof model?.call !== 'function') throw new CoreError('model_not_configured');
    const built = regroupRequest(model, snapshot, mode, candidates, allowNewIsland, nameLanguage, deadline);
    proposal = await callBuiltModel(model, 'regroup', built, {
      failureCode: 'classification_failed', refresh: validateFresh, startSend, deadline, gate, owner: scope.owner, signal,
      onDiagnostic,
    });
  }
  deadline?.check();
  const counts = await uow.run(scope.owner, {}, async tx => {
    await validateSnapshot(tx);
    if (signal?.aborted) throw new CoreError('model_cancelled');
    return applyRegroup.call(placement, tx, scope, snapshot.indexRevision, proposal);
  });
  return { counts, offered: proposal.coveredTopicIds ?? [] };
}

/** @param {RegroupOptions} options @returns {Promise<RegroupResult>} */
export async function regroupTopics(options) {
  const { uow, scope: callerScope, placement, memories, gate, newTopicIds, onDiagnostic } = options;
  if (typeof gate?.assertOpen !== 'function') throw new CoreError('invalid_input');
  const { regroupSnapshot, applyRegroup } = placement;
  if (!regroupSnapshot || !applyRegroup) throw new CoreError('capability_unavailable');
  const scope = { owner: callerScope.owner, namespace: callerScope.namespace };
  const pending = new Set(newTopicIds);
  /** @param {boolean} continuation @returns {Promise<RegroupBatch | null>} */
  const readBatch = continuation => uow.run(scope.owner, { readOnly: true }, async tx => {
    const snapshot = await regroupSnapshot.call(placement, tx, scope);
    const mode = continuation ? 'join' : regroupMode(snapshot, pending);
    if (mode === 'idle') return null;
    const candidates = regroupCandidates(snapshot, mode).filter(({ id }) => mode === 'full' || pending.has(id));
    if (mode === 'join' && !candidates.length) return null;
    const sources = new Map(candidates.flatMap(({ titleSources }) => titleSources)
      .map(({ memoryId, revision }) => [memoryId, revision]));
    const texts = [];
    for (const [id, revision] of sources) {
      const memory = await memories.get(tx, scope, id);
      if (memory && !memory.historical && memory.revision === revision) texts.push(memory.text);
    }
    return { snapshot, mode, candidates, nameLanguage: regroupNameLanguage(texts) };
  });

  let batch = await readBatch(false);
  if (!batch) return { status: 'idle', mode: 'idle' };
  const { mode } = batch;
  pending.clear();
  for (const { id } of batch.candidates) pending.add(id);
  const totals = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
  let allowNewIsland = true;
  try {
    while (batch) {
      const { counts, offered } = await applyBatch({ ...options, scope }, batch, allowNewIsland);
      if (batch.mode === 'join' && counts.islandsCreated) allowNewIsland = false;
      totals.topicsChanged += counts.topicsChanged;
      totals.islandsCreated += counts.islandsCreated;
      totals.islandsRenamed += counts.islandsRenamed;
      totals.islandsDeleted += counts.islandsDeleted;
      // Consume every offer, including topics the model leaves in Other.
      for (const id of offered) pending.delete(id);
      batch = pending.size ? await readBatch(true) : null;
    }
    return { status: 'applied', mode, ...totals };
  } catch (error) {
    if (!isCoreError(error)) throw error;
    if (error.code === 'invalid_input') {
      emitDiagnostic(onDiagnostic, 'regroup', 'core_validation', 'invalid_regroup');
      return { status: 'failed', mode, error: { code: 'invalid_model_output', retryable: false } };
    }
    return { status: 'failed', mode, error: { code: error.code, retryable: error.retryable } };
  }
}
