import assert from 'node:assert/strict';
import test from 'node:test';
import { CoreError } from '../src/errors.mjs';
import { bindTopicRegroupProposal, planTopicRegroup, regroupMode, topicRegroupSnapshot } from '../src/topics/regroup-plan.mjs';
import { regroupTopics } from '../src/topics/regroup.mjs';

const island = (id, title = id, topicIds = []) => ({ id, title, titleSources: [], topicIds });
const topic = (id, parentIds = [], title = id, members = 1) => ({ id, title, parentIds, members, titleSources: [] });
const view = (islands, topics) => ({ indexRevision: 1, topics, islands });
const basis = ({ islands, topics }) => ({
  islands: islands.map(({ id, title }) => ({ id, named: title !== null })),
  topics: topics.map(({ id, title, parentIds, members }) => ({ id, named: title !== null, parentIds, members })),
});
const group = (id, keepId = null) => ({ keepId, title: id, topicIds: [id], nameFrom: [id] });
const fresh = new Set(['new']);
const modes = {
  idle: view([island('named')], [topic('new', [], null)]),
  join: view([island('named')], [topic('new')]),
  full: view([island('unnamed', null)], [topic('new')]),
};
const zeros = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };

test('the four-argument factory and mode preserve the unmasked contract', () => {
  const catalog = [
    { level: 'L2', id: 'region', title: 'Region', parentIds: [] },
    { level: 'L1', id: 'clay', title: 'Clay', parentIds: ['region'] },
  ];
  const counts = new Map([['clay', 2]]);
  const sources = new Map([['clay', [{ memoryId: 'source', revision: 1 }]]]);
  const snapshot = topicRegroupSnapshot(1, catalog, counts, sources);
  const expected = view([island('region', 'Region', ['clay'])], [
    { ...topic('clay', ['region'], 'Clay', 2), titleSources: sources.get('clay') },
  ]);
  assert.equal(JSON.stringify(snapshot), JSON.stringify(expected));
  assert.equal(JSON.stringify(topicRegroupSnapshot(1, catalog, counts, sources, undefined)), JSON.stringify(snapshot));
  assert.equal(Object.hasOwn(snapshot, 'modeBasis'), false);

  for (const [mode, fixture] of Object.entries(modes)) assert.equal(regroupMode(fixture, fresh), mode);
  assert.equal(regroupMode(view([], [topic('one'), topic('empty', [], 'Empty', 0)])), 'idle');
  assert.equal(regroupMode(view([], [topic('one'), topic('two')])), 'full');
  assert.equal(regroupMode(view([island('held', null)], [topic('child', ['held'], null)])), 'idle');
  assert.equal(regroupMode(view(Array.from({ length: 9 }, (_, i) => island('i' + i)), [])), 'full');
});

test('mode is the less aggressive of both lanes for every pair', () => {
  const ordered = Object.keys(modes);
  for (const [maskedRank, masked] of ordered.entries()) {
    for (const [originalRank, original] of ordered.entries()) {
      const snapshot = { ...modes[masked], modeBasis: basis(modes[original]) };
      assert.equal(regroupMode(snapshot, fresh), ordered[Math.min(maskedRank, originalRank)], masked + '/' + original);
    }
  }
});

test('masking cannot make the ninth protected island repairable', () => {
  const islands = Array.from({ length: 9 }, (_, i) => island('i' + i, i === 8 ? null : 'Island ' + i, ['t' + i]));
  const topics = islands.map(({ id, topicIds: [child] }) => topic(child, [id], null));
  topics.push(topic('evidence'));
  const original = view(islands, topics);
  const masked = view(islands.slice(1), topics.slice(1));
  assert.equal(regroupMode(original), 'idle');
  assert.equal(regroupMode(masked), 'full');
  assert.equal(regroupMode({ ...masked, modeBasis: basis(original) }), 'idle');
});

test('omitting the last island does not bootstrap a full regroup', () => {
  const topics = [topic('new'), topic('other')];
  const masked = view([], topics);
  const original = view([island('old')], topics);
  assert.equal(regroupMode({ ...masked, modeBasis: basis(original) }), 'idle');
  assert.equal(regroupMode({ ...masked, modeBasis: basis(original) }, fresh), 'join');
});

test('the factory appends the basis and join and full count stored islands', () => {
  const catalog = ['a', 'b'].map(id => ({ ...topic(id), level: 'L1' }));
  const counts = new Map(catalog.map(({ id }) => [id, 1]));
  const sources = new Map();
  const stored = count => basis(view(Array.from({ length: count }, (_, i) => island('hidden-' + i)), []));
  const filled = topicRegroupSnapshot(1, catalog, counts, sources, stored(8));
  assert.deepEqual(filled.modeBasis, stored(8));
  assert.equal(Object.keys(filled).at(-1), 'modeBasis');
  const { keepId, ...newIsland } = group('a');
  const join = bindTopicRegroupProposal(filled, { mode: 'join', assignments: [], newIsland });
  assert.throws(() => planTopicRegroup(filled, join, () => 'allocated'), { code: 'invalid_input' });
  const oneSlot = topicRegroupSnapshot(1, catalog, counts, sources, stored(7));
  let allocated = 0;
  const full = bindTopicRegroupProposal(oneSlot, { mode: 'full', islands: [group('a'), group('b')] });
  const plan = planTopicRegroup(oneSlot, full, () => 'allocated-' + allocated++);
  assert.equal(plan.counts.islandsCreated, 1);
  assert.equal(allocated, 1);
});

test('five protected destinations and three hidden islands use every slot', () => {
  const protectedIslands = Array.from({ length: 5 }, (_, i) => island('i' + i, 'Island ' + i, ['held-' + i]));
  const fallback = island('fallback', 'Fallback', ['new']);
  const topics = [
    ...protectedIslands.map(({ id, topicIds: [child] }) => topic(child, [id], null)),
    topic('new', [fallback.id]), topic('other'),
  ];
  const snapshot = view([...protectedIslands, fallback], topics);
  snapshot.modeBasis = basis(view([
    ...snapshot.islands, island('hidden-0'), island('hidden-1'), island('hidden-2'),
  ], topics));
  const full = bindTopicRegroupProposal(snapshot, { mode: 'full', islands: [
    group('new', fallback.id), group('new', 'i1'), group('other', 'i2'),
  ] });
  const plan = planTopicRegroup(snapshot, full, () => assert.fail('no new slot'));
  assert.deepEqual(plan.assignments, [{ id: 'new', parentIds: ['i1'] }, { id: 'other', parentIds: ['i2'] }]);
  assert.deepEqual(plan.deleted, [fallback.id]);
  assert.equal(plan.counts.islandsCreated, 0);
});

function runner(snapshot, { strip = false, respond, apply, fits } = {}) {
  let rows = snapshot;
  const requests = [];
  const diagnostics = [];
  const run = () => regroupTopics({
    scope: { owner: 'owner', namespace: null },
    uow: { async run(_owner, _options, action) { return action({}); } },
    placement,
    memories: {},
    gate: { async assertOpen() {} },
    model: {
      contextWindow: 8192, countTokens: () => 1, fits,
      async call(_stage, request) {
        requests.push(request);
        return respond?.(request) ?? { islands: [] };
      },
    },
    onDiagnostic(event) { diagnostics.push(event); },
  });
  const placement = {
    async regroupSnapshot() {
      if (!strip) return rows;
      const { modeBasis, ...masked } = rows;
      return masked;
    },
    async applyRegroup(_tx, _scope, _revision, proposal) {
      return apply?.(proposal, next => { rows = next; }) ?? zeros;
    },
  };
  return { run, requests, diagnostics, set: snapshot => { rows = snapshot; } };
}

test('the basis stays out of model requests, diagnostics, errors and stalled keys', async t => {
  const visible = modes.full;
  const original = id => basis(view(visible.islands, [...visible.topics, topic(id, [], null)]));
  const snapshot = { ...visible, modeBasis: original('basis-only-first') };
  const hashed = [];
  const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  t.mock.method(globalThis.crypto.subtle, 'digest', async (algorithm, bytes) => {
    const result = await digest(algorithm, bytes);
    hashed.push([new TextDecoder().decode(bytes), Buffer.from(result).toString('hex')]);
    return result;
  });

  const first = runner(snapshot);
  const stripped = runner(snapshot, { strip: true });
  assert.deepEqual(await first.run(), await stripped.run());
  assert.equal(JSON.stringify(first.requests), JSON.stringify(stripped.requests));
  assert.deepEqual(first.diagnostics, stripped.diagnostics);
  assert.equal(hashed.length, 2);
  assert.deepEqual(hashed[0], hashed[1]);
  assert.equal(hashed[0][0], JSON.stringify([visible.topics, visible.islands]));

  first.set({ ...visible, modeBasis: original('basis-only-second') });
  assert.deepEqual(await first.run(), { status: 'idle', mode: 'idle' });
  assert.equal(first.requests.length, 1);
  assert.deepEqual(hashed.at(-1), hashed[0]);

  const fail = () => { throw new CoreError('moc_title_conflict'); };
  const withError = runner(snapshot, { apply: fail });
  const withoutBasis = runner(snapshot, { strip: true, apply: fail });
  const error = await withError.run();
  assert.deepEqual(error, { status: 'failed', mode: 'full', error: { code: 'moc_title_conflict', retryable: false } });
  assert.deepEqual(error, await withoutBasis.run());
  assert.equal(JSON.stringify(withError.requests), JSON.stringify(withoutBasis.requests));
  assert.deepEqual(withError.diagnostics, withoutBasis.diagnostics);
  assert.doesNotMatch(JSON.stringify([first.requests, first.diagnostics, withError.requests, withError.diagnostics, error]), /basis-only/);
});

test('different bases with equal mode write byte-identical regroup state', async () => {
  const visible = modes.full;
  const states = [];
  for (const id of ['basis-only-a', 'basis-only-b']) {
    const modeBasis = basis(view(visible.islands, [...visible.topics, topic(id, [], null)]));
    const fixture = runner({ ...visible, modeBasis }, {
      respond: () => ({ islands: [{ i: 'i0', n: 'Repair', t: ['t0'], h: ['t0'] }] }),
      apply(proposal, set) {
        const plan = planTopicRegroup({ ...visible, modeBasis }, proposal, () => assert.fail('unexpected creation'));
        states.push(JSON.stringify(plan));
        set(view([island('unnamed', 'Repair', ['new'])], [topic('new', ['unnamed'])]));
        return plan.counts;
      },
    });
    assert.equal((await fixture.run()).islandsRenamed, 1);
  }
  assert.equal(states.length, 2);
  assert.equal(states[0], states[1]);
  assert.doesNotMatch(states[0], /basis-only/);
});

test('a started full run rechecks the basis before its next batch', async () => {
  const initial = view([island('landing', null)], [topic('a'), topic('b')]);
  const next = { ...initial, modeBasis: basis(view([island('landing')], initial.topics)) };
  const applied = [];
  const fixture = runner(initial, {
    fits: (_stage, request) => request.input.topics.length === 1,
    respond: ({ schema }) => schema.properties.assignments ? { assignments: [], newIsland: null } : { islands: [] },
    apply(proposal, set) {
      applied.push(proposal.mode);
      set(next);
      return zeros;
    },
  });
  assert.equal((await fixture.run()).mode, 'full');
  assert.deepEqual(applied, ['full', 'join']);
});
