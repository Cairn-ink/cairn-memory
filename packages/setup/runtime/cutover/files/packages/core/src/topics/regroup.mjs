import { callBuiltModel, emitDiagnostic } from '../capture/model-call.mjs';
import { modelRequestText } from '../capture/request-size.mjs';
import { CoreError, isCoreError } from '../errors.mjs';
import { REGROUP_TOPICS_PROMPT } from './generated/regroup-prompt.mjs';
import { MAX_ISLANDS, regroupCandidates, regroupMode, validateRegroupProposal } from './regroup-plan.mjs';

/** @import { BuiltModelRequest } from '../capture/model-call.mjs' */
/** @import { TopicRegroupProposal, TopicRegroupSnapshot } from '../ports/topics.d.ts' */
/** @import { RegroupOptions, RegroupResult } from './regroup.mjs' */

const MAX_OUTPUT_TOKENS = 2048;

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
/** @param {string[]} ids */
const idSchema = ids => ids.length ? { type: 'string', enum: ids } : { type: 'string' };

/** @param {TopicRegroupSnapshot} snapshot @param {'join' | 'full'} mode @param {string} nameLanguage
 * @returns {BuiltModelRequest<TopicRegroupProposal>} */
function regroupRequest(snapshot, mode, nameLanguage) {
  const topics = regroupCandidates(snapshot, mode)
    .map(({ id, title, members }, index) => ({ original: id, id: 't' + index.toString(36), title, members }));
  const topicIds = new Map(topics.map(({ original, id }) => [original, id]));
  const islands = snapshot.islands.map(({ id, title, topicIds: children }, index) => ({
    original: id, id: 'i' + index.toString(36), title,
    ...(mode === 'full' && { topicIds: children.flatMap(child => topicIds.get(child) ?? []) }),
  }));
  const originalIds = new Map([...topics, ...islands].map(({ id, original }) => [id, original]));
  const input = {
    nameLanguage,
    topics: topics.map(({ id, title, members }) => ({ id, title, members })),
    islands: islands.map(({ id, title, topicIds }) => ({ id, title, ...(topicIds && { topicIds }) })),
  };
  const topicId = idSchema(topics.map(({ id }) => id));
  const islandId = idSchema(islands.map(({ id }) => id));
  const schema = mode === 'join'
    ? object({ assignments: array(object({ topicId, islandIds: array(islandId, 3) }), topics.length, topics.length) })
    : object({ islands: array(object({
      keepId: islands.length ? { anyOf: [islandId, { type: 'null' }] } : { type: 'null' },
      title: { type: 'string' },
      topicIds: array(topicId, topics.length),
      nameFrom: array(topicId, 5),
    }), MAX_ISLANDS) });
  const system = REGROUP_TOPICS_PROMPT;
  const request = { system, input, schema, schemaName: 'cairn_regroup', maxOutputTokens: MAX_OUTPUT_TOKENS };
  return {
    stage: 'regroup', request, sizingText: modelRequestText(system, input, MAX_OUTPUT_TOKENS),
    decode(raw, report) {
      try { return validateRegroupProposal(snapshot, mode, raw, id => originalIds.get(id)); }
      catch {
        report('regroup', 'core_validation', 'invalid_regroup');
        throw new CoreError('invalid_model_output');
      }
    },
  };
}

/** @param {RegroupOptions} options @returns {Promise<RegroupResult>} */
export async function regroupTopics({ uow, scope: callerScope, placement, memories, model, gate, deadline, signal, onDiagnostic }) {
  if (typeof gate?.assertOpen !== 'function') throw new CoreError('invalid_input');
  const { regroupSnapshot, applyRegroup } = placement;
  if (!regroupSnapshot || !applyRegroup) throw new CoreError('capability_unavailable');
  const scope = { owner: callerScope.owner, namespace: callerScope.namespace };
  const batch = await uow.run(scope.owner, { readOnly: true }, async tx => {
    const snapshot = await regroupSnapshot.call(placement, tx, scope);
    const mode = regroupMode(snapshot);
    if (mode === 'idle') return null;
    const candidates = regroupCandidates(snapshot, mode);
    const sources = new Map(regroupCandidates(snapshot, 'full').flatMap(({ titleSources }) => titleSources)
      .map(source => [source.memoryId, source.revision]));
    const texts = [];
    for (const [id, revision] of sources) {
      const memory = await memories.get(tx, scope, id);
      if (memory && !memory.historical && memory.revision === revision) texts.push(memory.text);
    }
    return { snapshot, mode, nameLanguage: regroupNameLanguage(texts), modelNeeded: candidates.length > 0 };
  });
  if (!batch) return { status: 'idle', mode: 'idle' };

  const { snapshot, mode, nameLanguage, modelNeeded } = batch;
  const snapshotKey = JSON.stringify(snapshot);
  const validateFresh = async () => {
    const current = await uow.run(scope.owner, { readOnly: true }, tx => regroupSnapshot.call(placement, tx, scope));
    if (JSON.stringify(current) !== snapshotKey) throw new CoreError('topic_index_moved');
  };

  try {
    /** @type {TopicRegroupProposal} */
    let proposal = { mode: 'full', islands: [] };
    if (modelNeeded) {
      const built = regroupRequest(snapshot, mode, nameLanguage);
      proposal = await callBuiltModel(model, 'regroup', built, {
        failureCode: 'classification_failed', refresh: validateFresh, deadline, gate, owner: scope.owner, signal, onDiagnostic,
      });
    }
    deadline?.check();
    const counts = await uow.run(scope.owner, {}, tx => {
      if (signal?.aborted) throw new CoreError('model_cancelled');
      return applyRegroup.call(placement, tx, scope, snapshot.indexRevision, proposal);
    });
    return { status: 'applied', mode, ...counts };
  } catch (error) {
    if (!isCoreError(error)) throw error;
    if (error.code === 'invalid_input') {
      emitDiagnostic(onDiagnostic, 'regroup', 'core_validation', 'invalid_regroup');
      return { status: 'failed', mode, error: { code: 'invalid_model_output', retryable: false } };
    }
    return { status: 'failed', mode, error: { code: error.code, retryable: error.retryable } };
  }
}
