import { callBuiltModel, emitDiagnostic, MIN_CONTEXT_WINDOW } from '../capture/model-call.mjs';
import { countTokens, MODEL_INPUT_TOKENS } from '../capture/request-size.mjs';
import { validateDenseArray, validateObject } from '../capture/validate.mjs';
import { CoreError, isCoreError } from '../errors.mjs';
import { sha256Hex } from '../privacy/fingerprint.mjs';
import { REGROUP_TOPICS_PROMPT } from './generated/regroup-prompt.mjs';
import {
  MAX_ISLANDS, MAX_NAME_TOPICS, MAX_PARENTS, fullRegroupCandidates, protectedParents, protectedTargets,
  bindTopicRegroupProposal, regroupCandidates, regroupMode, regroupTargets, repairableIslandNames, validateRegroupProposal,
} from './regroup-plan.mjs';

/** @import { BuiltModelRequest } from '../capture/model-call.mjs' */
/** @import { ModelDispatchOptions, ModelPort, TopicRegroupProposal, TopicRegroupSnapshot, Tx, UnitOfWorkOptions } from '../ports/index.d.ts' */
/** @import { RegroupMaskPreparation, RegroupOptions, RegroupResult } from './regroup.mjs' */

const MAX_OUTPUT_TOKENS = 2048;
const MAX_TITLE_POINTS = 80;
const OUTPUT_NAME_RESERVE = 64;
const REQUEST_FRAMING_TOKENS = 32;

/** @type {WeakMap<RegroupOptions['placement'], Map<string, { joined: Set<string>; deferred: Set<string>; stalled?: string }>>} */
const scopedOffers = new WeakMap();

// Keep complete refreshes for active checks and queue excess callers outside their transactions.
const MAX_MASK_PREPARATIONS = 16;
const MAX_MASK_REDOS = 2;
let activeMaskPreparations = 0;
/** @type {(() => void)[]} */
const waitingForMaskPreparation = [];

/** @template T @param {Pick<RegroupOptions, 'uow' | 'scope' | 'placement'>} options @param {TopicRegroupSnapshot} snapshot
 * @param {(masks?: RegroupMaskPreparation) => Promise<T>} work */
async function withMaskPreparation({ uow, scope, placement }, snapshot, work) {
  const { prepareRegroupMasks } = placement;
  if (!prepareRegroupMasks) return work();

  if (activeMaskPreparations < MAX_MASK_PREPARATIONS) activeMaskPreparations++;
  else await new Promise(resolve => waitingForMaskPreparation.push(() => resolve(undefined)));

  /** @type {RegroupMaskPreparation | undefined} */
  let masks;
  try {
    // Reserve capacity before opening a transaction. The preparation can then
    // supply adapter options before the first validation transaction begins.
    await uow.run(scope.owner, { readOnly: true }, async tx => {
      masks = await prepareRegroupMasks.call(placement, tx, scope, snapshot);
    });
    return await work(masks);
  } finally {
    masks?.close();
    const next = waitingForMaskPreparation.shift();
    if (next) next();
    else activeMaskPreparations--;
  }
}

/** @template T @param {RegroupMaskPreparation | undefined} masks @param {Tx} tx
 * @param {() => Promise<T>} work */
function withTransactionMasks(masks, tx, work) {
  return masks ? masks.run(tx, work) : work();
}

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
  return { islands: validateDenseArray(islands, 0, MAX_ISLANDS).map(row => {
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
  const repairIds = new Set(mode === 'full' ? repairableIslandNames(snapshot).map(({ id }) => id) : []);
  const names = (/** @type {string | null} */ title) => title === null ? null : [...title].slice(0, MAX_TITLE_POINTS).join('');
  const topics = candidates.map(({ id, title, members }, index) =>
    ({ id: 't' + index.toString(36), title: names(title), members }));
  if (!Number.isSafeInteger(model.contextWindow) || model.contextWindow < MIN_CONTEXT_WINDOW) throw new CoreError('context_budget_exceeded');
  const maxInput = Math.min(MODEL_INPUT_TOKENS, model.contextWindow - MAX_OUTPUT_TOKENS);
  const system = REGROUP_TOPICS_PROMPT;
  const schemaName = 'cairn_regroup';

  /** @param {number} size @param {number} islandLimit */
  const build = (size, islandLimit) => {
    const sent = topics.slice(0, size);
    const coveredTopicIds = candidates.slice(0, size).map(({ id }) => id);
    const covered = new Map(coveredTopicIds.map((id, index) => [id, sent[index].id]));
    const protectedIds = mode === 'full' ? protectedParents(snapshot, new Set(coveredTopicIds)) : new Set();
    // The request reads only the masked snapshot: an allowance from stored islands would reveal
    // how many are hidden. Planning and validation still enforce the stored limit.
    const newIslands = mode === 'join' ? Number(allowNewIsland && snapshot.islands.length < MAX_ISLANDS) :
      Math.max(0, MAX_ISLANDS - protectedIds.size);
    let shown = existing;
    if (protectedIds.size >= MAX_ISLANDS) {
      // Show the same first eight protected destinations that apply accepts.
      const order = new Map(protectedTargets(snapshot, protectedIds).map(({ id }, index) => [id, index]));
      /** @param {typeof existing[number]} island */
      const priority = ({ id }) => order.get(id) ?? MAX_ISLANDS;
      shown = [...existing].sort((a, b) => priority(a) - priority(b)).slice(0, islandLimit);
    } else if (islandLimit < existing.length) {
      /** @param {typeof existing[number]} island */
      const priority = ({ id, topicIds }) =>
        repairIds.has(id) ? 0 : topicIds.some(child => covered.has(child)) ? 1 : 2;
      const selected = new Set([...existing].sort((a, b) => priority(a) - priority(b))
        .slice(0, islandLimit).map(({ id }) => id));
      shown = existing.filter(({ id }) => selected.has(id));
    }
    const islands = shown.map(({ id, alias, title, topicIds }) => ({ id: alias, title: names(title),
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
      }), MAX_ISLANDS, 0) });
    const request = { system, input, schema, schemaName, maxOutputTokens: MAX_OUTPUT_TOKENS };
    // Count the encoded input embedded in its envelope, including the structured-output schema.
    const sizingText = JSON.stringify({ ...request, model: model.model, input: JSON.stringify(input) });
    return { request, sizingText, coveredTopicIds, shown };
  };

  /** @param {number} size @param {number} islandLimit */
  const fits = (size, islandLimit) => {
    deadline?.check();
    const { request, sizingText } = build(size, islandLimit);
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

  let islandLimit = existing.length;
  if (mode === 'full' && !fits(1, islandLimit)) {
    for (islandLimit = Math.min(MAX_ISLANDS, islandLimit - 1); islandLimit >= 1; islandLimit--) {
      if (fits(1, islandLimit)) break;
    }
    if (islandLimit < 1) throw new CoreError('context_budget_exceeded');
  }
  let low = 0, high = candidates.length;
  while (low < high) {
    const size = Math.ceil((low + high) / 2);
    if (fits(size, islandLimit)) low = size; else high = size - 1;
  }
  if (low === 0) throw new CoreError('context_budget_exceeded');
  const { request, sizingText, coveredTopicIds, shown } = build(low, islandLimit);
  const ids = new Map([
    ...coveredTopicIds.map((id, index) => [topics[index].id, id]),
    ...shown.map(({ alias, id }) => [alias, id]),
  ]);
  return {
    stage: 'regroup', request, sizingText,
    decode(raw, report) {
      try {
        const proposal = validateRegroupProposal(snapshot, mode, expandOutput(raw, mode === 'join', low),
          id => ids.get(id), coveredTopicIds, shown.map(({ id }) => id));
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
async function applyBatch(options, batch, allowNewIsland) {
  const { uow, scope, placement, model, gate, deadline, signal, onDiagnostic } = options;
  const { regroupSnapshot, applyRegroup } = placement;
  if (!regroupSnapshot || !applyRegroup) throw new CoreError('capability_unavailable');
  const { snapshot, mode, candidates, nameLanguage } = batch;
  const snapshotKey = JSON.stringify(snapshot);
  /** @param {Tx} tx */
  const validateSnapshot = async tx => {
    const current = await regroupSnapshot.call(placement, tx, scope);
    if (JSON.stringify(current) !== snapshotKey) throw new CoreError('topic_index_moved');
  };
  /** @param {RegroupMaskPreparation} [masks] */
  const validateFresh = masks => {
    masks?.clear();
    const options = masks?.readOptions;
    return uow.run(scope.owner, options?.readOnly === true ? options : { readOnly: true },
      tx => withTransactionMasks(masks, tx, () => validateSnapshot(tx)));
  };
  /** @template T @param {RegroupMaskPreparation | undefined} masks @param {UnitOfWorkOptions} options
   * @param {(tx: Tx) => Promise<T>} work */
  const runLocked = async (masks, options, work) => {
    for (let redos = 0; ; redos++) {
      try {
        return await uow.run(scope.owner, options, tx => withTransactionMasks(masks, tx, () => work(tx)));
      } catch (error) {
        if (!masks?.isMiss(error)) throw error;
        if (redos === MAX_MASK_REDOS) throw new CoreError('topic_index_moved');
      }
      // The failed transaction has already released its locks.
      await validateFresh(masks);
    }
  };

  /** @param {RegroupMaskPreparation} [masks] @returns {NonNullable<ModelDispatchOptions['startSend']>} */
  const startSend = masks => async send => {
    const { started } = await runLocked(masks, { pauseLock: true }, async tx => {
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
    proposal = await withMaskPreparation(options, snapshot, masks => callBuiltModel(model, 'regroup', built, {
      failureCode: 'classification_failed', refresh: () => validateFresh(masks), startSend: startSend(masks),
      deadline, gate, owner: scope.owner, signal, onDiagnostic,
    }));
  }
  deadline?.check();
  const bound = bindTopicRegroupProposal(snapshot, proposal);
  const counts = await withMaskPreparation(options, snapshot, async masks => {
    await validateFresh(masks);
    return runLocked(masks, {}, async tx => {
      await validateSnapshot(tx);
      if (signal?.aborted) throw new CoreError('model_cancelled');
      return applyRegroup.call(placement, tx, scope, snapshot.indexRevision, bound);
    });
  });
  const offered = proposal.coveredTopicIds ?? [];
  const grouped = proposal.mode === 'full' ? new Set(proposal.islands.flatMap(({ topicIds }) => topicIds)) : null;
  const omitted = grouped ? offered.filter(id => !grouped.has(id)) : [];
  return { counts, offered, omitted };
}

/** @param {RegroupOptions} options @returns {Promise<RegroupResult>} */
export async function regroupTopics(options) {
  const { uow, scope: callerScope, placement, memories, gate, newTopicIds, onDiagnostic } = options;
  if (typeof gate?.assertOpen !== 'function') throw new CoreError('invalid_input');
  const { regroupSnapshot, applyRegroup } = placement;
  if (!regroupSnapshot || !applyRegroup) throw new CoreError('capability_unavailable');
  const scope = { owner: callerScope.owner, namespace: callerScope.namespace };
  const scopeKey = JSON.stringify([scope.owner, scope.namespace]);
  const scopes = scopedOffers.get(placement) ?? new Map();
  scopedOffers.set(placement, scopes);
  const offers = scopes.get(scopeKey) ?? { joined: new Set(), deferred: new Set() };
  const pending = new Set([...offers.deferred, ...(newTopicIds ?? [])]);
  const declined = new Set();
  let namesRemaining = 0;
  /** @param {TopicRegroupSnapshot} snapshot */
  // Visibility can change without advancing the index, and unrelated writes can advance it.
  const mapKey = ({ topics, islands }) => sha256Hex(JSON.stringify([topics, islands]));
  /** @param {'join' | 'full'} [started] @returns {Promise<RegroupBatch | null>} */
  const readBatch = started => uow.run(scope.owner, { readOnly: true }, async tx => {
    const snapshot = await regroupSnapshot.call(placement, tx, scope);
    if (!started) {
      const unparented = new Set(snapshot.topics.filter(({ parentIds }) => !parentIds.length).map(({ id }) => id));
      for (const id of offers.joined) {
        pending.delete(id);
        offers.deferred.delete(id);
        if (!unparented.has(id)) offers.joined.delete(id);
      }
    }
    const mode = started ? (started === 'full' && regroupMode(snapshot) === 'full' ? 'full' : 'join') :
      regroupMode(snapshot, pending);
    if (mode === 'idle') return null;
    let candidates;
    if (mode === 'full') {
      const visible = fullRegroupCandidates(snapshot);
      const masked = repairableIslandNames(snapshot).length;
      if (!started) {
        if (offers.stalled && offers.stalled === await mapKey(snapshot)) return null;
        pending.clear();
        for (const { id } of visible) pending.add(id);
        namesRemaining = masked;
      }
      candidates = visible.filter(({ id }) => pending.has(id));
      // A protected island can need evidence from a topic already offered to repair another name.
      // Reuse evidence only after reducing the number of withheld names.
      if (started && !candidates.length && visible.length && masked > 0 && masked < namesRemaining) {
        namesRemaining = masked;
        candidates = visible.filter(({ id }) => !declined.has(id));
        for (const { id } of candidates) pending.add(id);
      }
      if (started && !candidates.length) {
        offers.stalled = await mapKey(snapshot);
        return null;
      }
    } else {
      candidates = regroupCandidates(snapshot, mode).filter(({ id }) => pending.has(id));
    }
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

  let batch = await readBatch();
  if (!batch) return { status: 'idle', mode: 'idle' };
  scopes.set(scopeKey, offers);
  const { mode } = batch;
  let batchesLeft = batch.snapshot.topics.length + batch.snapshot.islands.length + 1;
  const totals = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
  let allowNewIsland = true;
  try {
    while (batch && batchesLeft-- > 0) {
      const { counts, offered, omitted } = await applyBatch({ ...options, scope }, batch, allowNewIsland);
      if (batch.mode === 'full') delete offers.stalled;
      if (batch.mode === 'join' && counts.islandsCreated) allowNewIsland = false;
      totals.topicsChanged += counts.topicsChanged;
      totals.islandsCreated += counts.islandsCreated;
      totals.islandsRenamed += counts.islandsRenamed;
      totals.islandsDeleted += counts.islandsDeleted;
      // Consume every offer, including topics the model leaves in Other.
      for (const id of offered) {
        pending.delete(id);
        offers.deferred.delete(id);
        if (batch.mode === 'join') offers.joined.add(id);
      }
      for (const id of omitted) {
        declined.add(id);
        offers.joined.add(id);
      }
      batch = mode === 'full' || pending.size ? await readBatch(mode) : null;
    }
    if (batch?.mode === 'full') offers.stalled = await mapKey(batch.snapshot);
    if (mode === 'full') emitDiagnostic(onDiagnostic, 'regroup', 'core_apply', 'full_topics_omitted:' + declined.size);
    return { status: 'applied', mode, ...totals };
  } catch (error) {
    if (!isCoreError(error)) throw error;
    if (batch?.mode === 'join' && error.code === 'topic_index_moved') {
      for (const id of pending) if (!offers.joined.has(id)) offers.deferred.add(id);
    }
    if (batch?.mode === 'full' && ['invalid_input', 'invalid_model_output', 'moc_title_conflict',
      'context_budget_exceeded'].includes(error.code)) offers.stalled = await mapKey(batch.snapshot);
    if (error.code === 'invalid_input') {
      emitDiagnostic(onDiagnostic, 'regroup', 'core_validation', 'invalid_regroup');
      return { status: 'failed', mode, error: { code: 'invalid_model_output', retryable: false } };
    }
    return { status: 'failed', mode, error: { code: error.code, retryable: error.retryable } };
  }
}
