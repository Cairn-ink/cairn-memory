import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ISLANDS, planTopicRegroup, topicRegroupSnapshot } from '../src/topics/regroup-plan.mjs';
import { regroupTopics } from '../src/topics/regroup.mjs';

const scope = { owner: 'owner', namespace: null };
const fresh = 'fresh-topic';
const overflow = 'overflow-topic';
const hiddenIsland = 'frozen-island-id';
const hiddenTopic = 'frozen-topic-id';
const hiddenTitle = 'Kiln maintenance workshop';
const acceptedTitle = 'Clay preparation';
const skippedTitle = 'Glaze preparation';
const idle = { status: 'idle', mode: 'idle' };
const invalidJoin = { status: 'failed', mode: 'join', error: { code: 'invalid_model_output', retryable: false } };
const byId = (a, b) => a.id.localeCompare(b.id);

function island(id, title) {
  return { id, level: 'L2', title, parentIds: [], titleSources: [{ memoryId: id + '-source', revision: 1 }] };
}

function topic(id, title, parentIds = []) {
  return { id, level: 'L1', title, parentIds, members: 1, titleSources: [{ memoryId: id + '-source', revision: 1 }] };
}

function fixture(visibleCount, mode, masked) {
  const stored = new Map();
  let nextId = 0;
  let indexRevision = 1;
  for (let i = 0; i < visibleCount; i++) {
    const id = 'island-' + i;
    stored.set(id, island(id, mode === 'full' && i === 0 ? null : 'Room ' + i));
    stored.set('child-' + i, topic('child-' + i, 'Child ' + i, [id]));
  }
  stored.set(fresh, topic(fresh, 'Clay'));
  if (mode === 'full') stored.set(overflow, topic(overflow, 'Glaze'));
  if (masked) {
    stored.set(hiddenIsland, island(hiddenIsland, hiddenTitle));
    stored.set(hiddenTopic, topic(hiddenTopic, 'Kiln maintenance', [hiddenIsland]));
  }

  const rows = () => structuredClone([...stored.values()].sort(byId));
  const snapshot = () => {
    const visible = rows().filter(({ id }) => id !== hiddenIsland && id !== hiddenTopic);
    const counts = new Map(visible.map(({ id, members }) => [id, members]));
    const sources = new Map(visible.map(({ id, titleSources }) => [id, titleSources]));
    const projected = topicRegroupSnapshot(indexRevision, visible, counts, sources);
    if (!masked) return projected;
    // Isolate the island entry in the basis. The fake still keeps its hidden child
    // and the original title evidence in the stored rows.
    const modeBasis = {
      islands: [...projected.islands.map(({ id, title }) => ({ id, named: title !== null })),
        { id: hiddenIsland, named: true }].sort(byId),
      topics: projected.topics.map(({ id, title, parentIds, members }) => ({ id, named: title !== null, parentIds, members })),
    };
    return { ...projected, modeBasis };
  };
  const applyCalls = [];
  const rebuild = () => ({
    async regroupSnapshot() { return snapshot(); },
    async applyRegroup(_tx, _scope, revision, proposal) {
      assert.equal(revision, indexRevision);
      applyCalls.push(proposal);
      const plan = planTopicRegroup(snapshot(), proposal, () => 'created-' + nextId++);
      for (const { id, title, sources } of plan.titles) stored.set(id, { ...island(id, title), titleSources: sources });
      for (const { id, parentIds } of plan.assignments) stored.set(id, { ...stored.get(id), parentIds });
      for (const id of plan.deleted) stored.delete(id);
      if (plan.titles.length || plan.assignments.length || plan.deleted.length) indexRevision++;
      return plan.counts;
    },
  });

  return { rebuild, rows, snapshot, applyCalls, placement: rebuild() };
}

function capture(respond) {
  const requests = [];
  const diagnostics = [];
  return {
    requests, diagnostics,
    run: (placement, newTopicIds) => regroupTopics({
      placement, scope, newTopicIds,
      uow: { async run(_owner, _options, action) { return action({}); } },
      memories: { async get() { return null; } },
      gate: { async assertOpen() {} },
      onDiagnostic: event => diagnostics.push(event),
      model: { contextWindow: 8192, countTokens: () => 1, async call(stage, request) {
        assert.equal(stage, 'regroup');
        requests.push(request);
        return respond(request);
      } },
    }),
  };
}

function keepVisible({ input }) {
  return input.islands.map(({ id, title, topicIds }) =>
    ({ i: id, n: title ?? 'Repaired room', t: topicIds, h: topicIds.slice(0, 1) }));
}

async function rounds(t, label, stub, selectPlacement, firstIds, verifyRows = () => {}) {
  const results = [];
  const calls = [];
  for (let round = 0; round < 3; round++) {
    const sent = stub.requests.length;
    results.push(await stub.run(selectPlacement(), round === 0 ? firstIds : []));
    calls.push(stub.requests.length - sent);
    verifyRows();
  }
  t.diagnostic(label + ' calls ' + calls.join(','));
  return { results, calls };
}

for (const mode of ['full', 'join']) {
  test(`${mode} request is identical with six visible islands and one basis-only island`, async () => {
    const control = fixture(MAX_ISLANDS - 2, mode, false);
    const masked = fixture(MAX_ISLANDS - 2, mode, true);
    const { modeBasis, ...visible } = masked.snapshot();
    assert.deepEqual(visible, control.snapshot());
    assert.deepEqual(modeBasis.islands.filter(({ id }) => id === hiddenIsland), [{ id: hiddenIsland, named: true }]);
    assert.equal(modeBasis.islands.length, visible.islands.length + 1);
    assert.deepEqual(modeBasis.topics, visible.topics.map(({ id, title, parentIds, members }) =>
      ({ id, named: title !== null, parentIds, members })));

    const respond = request => mode === 'join' ? { assignments: [], newIsland: null } : { islands: keepVisible(request) };
    const ids = mode === 'join' ? [fresh] : [];
    const before = capture(respond);
    const after = capture(respond);
    const controlResult = await before.run(control.placement, ids);
    const maskedResult = await after.run(masked.placement, ids);
    assert.equal(controlResult.status, 'applied');
    assert.equal(controlResult.mode, mode);
    assert.equal(before.requests.length, 1);
    assert.equal(after.requests.length, 1);
    assert.equal(before.requests[0].input.islands.length, MAX_ISLANDS - 2);
    assert.equal(before.requests[0].input.newIslands, mode === 'join' ? 1 : MAX_ISLANDS);
    assert.equal(JSON.stringify([after.requests, after.diagnostics, maskedResult]),
      JSON.stringify([before.requests, before.diagnostics, controlResult]));
    const serialized = JSON.stringify([after.requests, after.diagnostics, maskedResult]);
    for (const secret of [hiddenIsland, hiddenTopic, hiddenTitle, 'hiddenIslands', 'modeBasis']) {
      assert.equal(serialized.includes(secret), false);
    }
  });
}

test('join advertises the visible slot but rejects a new island at the stored limit', async t => {
  const control = fixture(MAX_ISLANDS - 1, 'join', false);
  const masked = fixture(MAX_ISLANDS - 1, 'join', true);
  const before = masked.rows();
  assert.equal(before.filter(({ level }) => level === 'L2').length, MAX_ISLANDS);
  const baseline = capture(() => ({ assignments: [], newIsland: null }));
  assert.equal((await baseline.run(control.placement, [fresh])).mode, 'join');
  const respond = ({ input }) => {
    const id = input.topics[0].id;
    return { assignments: [], newIsland: { n: 'Over cap', t: [id], h: [id] } };
  };
  const unchanged = () => assert.deepEqual(masked.rows(), before);
  const same = capture(respond);
  const sameRun = await rounds(t, 'same store', same, () => masked.placement, [fresh], unchanged);
  assert.deepEqual(sameRun.results, [invalidJoin, idle, idle]);
  assert.equal(same.requests.length, 1);
  const rebuilt = capture(respond);
  const rebuiltRun = await rounds(t, 'rebuilt store', rebuilt, masked.rebuild, [fresh], unchanged);
  assert.deepEqual(rebuiltRun.results, [invalidJoin, idle, idle]);
  assert.ok(rebuiltRun.calls.every(count => count <= 1));
  assert.equal(masked.applyCalls.length, 0);
  assert.equal(baseline.requests.length, 1);
  assert.equal(baseline.requests[0].input.newIslands, 1);
  for (const request of [...same.requests, ...rebuilt.requests]) {
    assert.equal(JSON.stringify(request), JSON.stringify(baseline.requests[0]));
  }
});

test('full regroup applies only one of two proposed new groups and preserves the hidden rows', async t => {
  const store = fixture(MAX_ISLANDS - 2, 'full', true);
  const original = store.rows();
  const hiddenRows = rows => rows.filter(({ id }) => id === hiddenIsland || id === hiddenTopic);
  assert.equal(original.filter(({ level }) => level === 'L2').length, MAX_ISLANDS - 1);
  const stub = capture(request => {
    const alias = title => request.input.topics.find(topic => topic.title === title).id;
    const group = (n, id) => ({ i: null, n, t: [id], h: [id] });
    return { islands: [...keepVisible(request), group(acceptedTitle, alias('Clay')), group(skippedTitle, alias('Glaze'))] };
  });
  const { results } = await rounds(t, 'same store', stub, () => store.placement, []);
  assert.deepEqual(results, [
    { status: 'applied', mode: 'full', topicsChanged: 2, islandsCreated: 1, islandsRenamed: 1, islandsDeleted: 0 },
    idle, idle,
  ]);
  assert.equal(stub.requests.length, 1);
  assert.equal(store.applyCalls.length, 1);
  assert.equal(store.applyCalls[0].islands.length, MAX_ISLANDS);
  const current = store.rows();
  const islands = current.filter(({ level }) => level === 'L2');
  assert.equal(islands.length, MAX_ISLANDS);
  assert.deepEqual(hiddenRows(current), hiddenRows(original));
  assert.ok(islands.every(island => current.some(topic => topic.parentIds.includes(island.id))));
  assert.equal(new Set(islands.map(({ title }) => title.toLowerCase())).size, islands.length);
  assert.ok(original.filter(({ level }) => level === 'L2').every(({ id }) => islands.some(island => island.id === id)));
  assert.deepEqual(islands.filter(({ title }) => [acceptedTitle, skippedTitle].includes(title)).map(({ title }) => title),
    [acceptedTitle]);
  assert.deepEqual(current.find(({ id }) => id === fresh).parentIds, [islands.find(({ title }) => title === acceptedTitle).id]);
  assert.deepEqual(current.find(({ id }) => id === overflow).parentIds, ['island-0']);
  assert.equal(stub.requests[0].input.newIslands, MAX_ISLANDS);
});
