import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ISLANDS, planTopicRegroup, regroupMode, topicRegroupSnapshot } from '../src/topics/regroup-plan.mjs';
import { regroupTopics } from '../src/topics/regroup.mjs';

const catalog = ['clay', 'glaze'].map(id => ({ id, level: 'L1', title: id, parentIds: [] }));
const counts = new Map(catalog.map(({ id }) => [id, 1]));
const sources = new Map();

const basis = (hidden, visible = []) => ({
  islands: [...visible.map(({ id, title }) => ({ id, named: title !== null })),
    ...Array.from({ length: hidden }, (_, index) => ({ id: 'hidden-' + index, named: true }))],
  topics: catalog.map(({ id }) => ({ id, named: true, parentIds: [], members: 1 })),
});

test('an island hidden by masking prevents an empty-map regroup', () => {
  const empty = topicRegroupSnapshot(1, catalog, counts, sources);
  const hidden = topicRegroupSnapshot(1, catalog, counts, sources, basis(1));
  assert.equal(regroupMode(empty), 'full');
  assert.equal(regroupMode(hidden), 'idle');
  assert.equal(regroupMode(hidden, new Set(['clay'])), 'join');
  assert.deepEqual(hidden.modeBasis, basis(1));
});

test('omitting the mode basis preserves the snapshot shape and serialization', () => {
  const defaultSnapshot = topicRegroupSnapshot(1, catalog, counts, sources);
  const explicitUndefined = topicRegroupSnapshot(1, catalog, counts, sources, undefined);
  assert.deepEqual(defaultSnapshot, explicitUndefined);
  assert.equal(JSON.stringify(defaultSnapshot), JSON.stringify(explicitUndefined));
  assert.equal(Object.hasOwn(defaultSnapshot, 'modeBasis'), false);
});

test('hidden islands consume join and full regroup slots', () => {
  const group = id => ({ title: id, topicIds: [id], nameFrom: [id] });
  const full = topicRegroupSnapshot(1, catalog, counts, sources, basis(MAX_ISLANDS));
  assert.throws(() => planTopicRegroup(full, { mode: 'join', assignments: [], newIsland: group('clay') },
    () => 'new-island'), { code: 'invalid_input' });

  const oneSlot = topicRegroupSnapshot(1, catalog, counts, sources, basis(MAX_ISLANDS - 1));
  let next = 0;
  const plan = planTopicRegroup(oneSlot, { mode: 'full', islands: catalog.map(({ id }) => ({
    keepId: null, ...group(id),
  })) }, () => 'new-island-' + next++);
  assert.equal(plan.counts.islandsCreated, 1);
});

for (const mode of ['join', 'full']) {
  test(`the ${mode} request accounts for hidden slots without exposing the field`, async () => {
    const island = { id: 'visible', level: 'L2', title: mode === 'full' ? null : 'Workshop', parentIds: [] };
    const snapshot = topicRegroupSnapshot(1, [...catalog, island], counts, sources, basis(MAX_ISLANDS - 1, [island]));
    const requests = [];
    const result = await regroupTopics({
      scope: { owner: 'owner', namespace: null }, memories: {},
      uow: { async run(_owner, _options, action) { return action({}); } },
      placement: {
        async regroupSnapshot() { return snapshot; },
        async applyRegroup() { return { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 }; },
      },
      gate: { async assertOpen() {} },
      newTopicIds: mode === 'join' ? ['clay'] : [],
      model: { contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }) {
        requests.push(input);
        return mode === 'full' ? { islands: [] } : { assignments: [], newIsland: null };
      } },
    });
    assert.equal(result.mode, mode);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].newIslands, mode === 'full' ? 1 : 0);
    assert.equal(Object.hasOwn(requests[0], 'modeBasis'), false);
  });
}
