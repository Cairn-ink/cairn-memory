import assert from 'node:assert/strict';
import test from 'node:test';
import { bindTopicRegroupProposal, MAX_ISLANDS, planTopicRegroup, regroupMode, topicRegroupSnapshot } from '../src/topics/regroup-plan.mjs';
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
  const join = bindTopicRegroupProposal(full, { mode: 'join', assignments: [], newIsland: group('clay') });
  assert.throws(() => planTopicRegroup(full, join, () => 'new-island'), { code: 'invalid_input' });

  const oneSlot = topicRegroupSnapshot(1, catalog, counts, sources, basis(MAX_ISLANDS - 1));
  let next = 0;
  const proposal = bindTopicRegroupProposal(oneSlot, { mode: 'full', islands: catalog.map(({ id }) => ({
    keepId: null, ...group(id),
  })) });
  const plan = planTopicRegroup(oneSlot, proposal, () => 'new-island-' + next++);
  assert.equal(plan.counts.islandsCreated, 1);
});

for (const mode of ['join', 'full']) {
  test(`the ${mode} request is identical with and without hidden slots`, async () => {
    const island = { id: 'visible', level: 'L2', title: mode === 'full' ? null : 'Workshop', parentIds: [] };
    const capture = async modeBasis => {
      const snapshot = topicRegroupSnapshot(1, [...catalog, island], counts, sources, modeBasis);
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
        model: { contextWindow: 8192, countTokens: () => 1, async call(_stage, request) {
          requests.push(request);
          return mode === 'full' ? { islands: [] } : { assignments: [], newIsland: null };
        } },
      });
      assert.equal(result.mode, mode);
      assert.equal(requests.length, 1);
      return requests[0];
    };
    const control = await capture();
    const masked = await capture(basis(MAX_ISLANDS - 1, [island]));
    assert.equal(JSON.stringify(masked), JSON.stringify(control));
    assert.equal(masked.input.newIslands, mode === 'full' ? MAX_ISLANDS : 1);
    assert.equal(Object.hasOwn(masked.input, 'modeBasis'), false);
  });
}
