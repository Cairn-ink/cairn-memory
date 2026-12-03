import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeForHash, prepareCoreText } from '@cairn-ink/core';
import { documentCardSearchText } from '@cairn-ink/core/routing';
import { buildCorpus, generateFiller } from '../corpus.mjs';
import { clientProjection, queryMetrics, runContinuationCase } from '../run.mjs';

const fixture = buildCorpus(300);
const items = [...fixture.memories, ...fixture.cards];
const target = items.filter(item => item.group === 'T');

test('label integrity: unique ids, covered facts and relevant sets', () => {
  const byId = new Map(items.map(item => [item.id, item]));
  assert.equal(byId.size, items.length);
  assert.equal(new Set(fixture.factIds).size, fixture.factIds.length);
  assert.deepEqual(new Set(items.flatMap(item => item.factIds)), new Set(fixture.factIds));
  const targetMemoryFacts = new Set(fixture.memories.filter(item => item.group === 'T').flatMap(item => item.factIds));
  for (const item of target) {
    for (const factId of item.factIds) assert.ok(targetMemoryFacts.has(factId), factId);
  }
  for (const card of fixture.cards) {
    const linkedFacts = new Set(card.sourceMemories.flatMap(id => {
      const memory = byId.get(id);
      assert.ok(memory && 'createdAtMs' in memory && memory.group === card.group, id);
      assert.ok(memory.createdAtMs <= card.date, id);
      return memory.factIds;
    }));
    assert.ok(card.factIds.filter(id => linkedFacts.has(id)).length > card.factIds.length / 2);
  }
  for (const { id, relevantIds } of fixture.queries) {
    assert.ok(relevantIds.length > 0, id);
    const expected = id === 'Q4' ? target.filter(item => item.meetingDate === '2026-10-09') : target;
    assert.deepEqual(new Set(relevantIds), new Set(expected.map(item => item.id)), id);
  }
});

test('label integrity: partial card coverage leaves memory-only facts', () => {
  const cardFacts = new Set(fixture.cards.flatMap(card => card.factIds));
  const partiallyCoveredMemories = [
    't-memory-owner-column', 't-memory-demo-estimate', 't-memory-export-format',
    't-memory-region-required', 't-memory-region-optional', 't-memory-acceptance-date',
    't-memory-sample-cutoff', 't-memory-handover-state', 't-memory-handover-location',
    'o-memory-intern-index', 'o-memory-intern-permission', 'o-memory-intern-questions',
    'o-memory-intern-review', 'o-memory-intern-return', 's-memory-inventory-scope',
    'u-memory-research-log', 'u-memory-research-split', 'u-memory-fundraising-calendar',
    'u-memory-ci-cache',
  ];
  const memoryFacts = new Map(fixture.memories.map(memory => [memory.id, memory.factIds]));
  assert.deepEqual(partiallyCoveredMemories.filter(id =>
    !memoryFacts.get(id)?.some(factId => !cardFacts.has(factId))), []);
});

test('label integrity: group names, dates and two alias-only memories', () => {
  const itemTime = item => item.createdAtMs ?? item.date;
  const latestTargetTime = Math.max(...target.map(itemTime));
  for (const item of items.filter(item => item.group === 'O')) {
    assert.match(item.body, /Oskar/);
    assert.doesNotMatch(`${item.title ?? ''}\n${item.body}`, /Tessaly/i);
  }
  for (const item of items.filter(item => item.group === 'S')) {
    assert.doesNotMatch(`${item.title ?? ''}\n${item.body}`, /Tessaly|Oskar/i);
  }
  for (const item of items.filter(item => item.group === 'U')) {
    assert.ok(itemTime(item) > latestTargetTime, item.id);
  }
  const aliasOnly = fixture.memories.filter(item => item.group === 'T' && !/Tessaly/i.test(item.body));
  assert.equal(aliasOnly.length, 2);
  for (const { body } of aliasOnly) assert.match(body, /T 案/);
});

test('label integrity: filler is deterministic and shares generic query vocabulary', () => {
  const seed = 0x94caf831;
  const vocabulary = ['會議', '報表', '欄位', '決定', '交接', '進度', '里程碑', '驗收', '談到', '哪裡'];
  for (const count of [300, 1000]) {
    const filler = generateFiller(count, seed);
    assert.equal(filler.length, count);
    assert.deepEqual(filler, generateFiller(count, seed));
    const seen = new Set();
    for (const { id, body } of filler) {
      assert.doesNotMatch(body, /Tessaly|Oskar|T 案|[a-z]案/i);
      const terms = vocabulary.filter(term => body.includes(term));
      assert.ok(terms.length > 0, id);
      for (const term of terms) seen.add(term);
    }
    if (count === 300) assert.deepEqual(seen, new Set(vocabulary));
  }
});

test('duplicate rate requires all memory facts on returned cards', () => {
  const factsById = new Map([
    ['memory-complete', ['schedule', 'owner']],
    ['memory-partial', ['schedule', 'location']],
    ['memory-hidden', ['approval']],
    ['card-visible', ['schedule', 'owner']],
    ['card-hidden', ['approval']],
  ]);
  const relevantIds = ['memory-complete', 'memory-partial', 'memory-hidden'];
  const card = ['card-visible'];
  const duplicateRate = memory => queryMetrics({ memory, card }, relevantIds, factsById).crossLayerDuplicateRate;

  assert.deepEqual(duplicateRate(['memory-complete']), { rate: 1, numerator: 1, denominator: 1 });
  assert.deepEqual(duplicateRate(['memory-partial']), { rate: 0, numerator: 0, denominator: 1 });
  assert.deepEqual(duplicateRate(['memory-hidden']), { rate: 0, numerator: 0, denominator: 1 });
  assert.deepEqual(duplicateRate([]), { rate: null, numerator: 0, denominator: 0 });
});

test('client projection keeps only client fields and preserves item order', () => {
  const memory = {
    id: 'memory-2', text: 'Meeting notes', kind: 'fact', createdAtMs: 1000, updatedAtMs: 2000,
    embedding: { model: 'fixture', vector: new Float32Array([1, 0]) },
    textHash: 'fixture-hash', scope: { owner: 'fixture', namespace: null }, updatedAtUs: 2000000n,
  };
  const cards = [{ type: 'card', id: 'card-1', title: 'Meeting', date: 2000, excerpt: 'Notes', truncated: false }];
  const projection = clientProjection({
    memories: [memory, { ...memory, id: 'memory-1', text: 'Schedule' }],
    cards,
    raw: [],
    layers: { memory: { cursor: 'fixture-cursor' } },
  });

  assert.deepEqual(projection, {
    memories: [
      { type: 'memory', id: 'memory-2', text: 'Meeting notes', kind: 'fact', createdAtMs: 1000, updatedAtMs: 2000 },
      { type: 'memory', id: 'memory-1', text: 'Schedule', kind: 'fact', createdAtMs: 1000, updatedAtMs: 2000 },
    ],
    cards,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(projection)), projection);
});

function assertRate(value, allowNull = true) {
  assert.ok((allowNull && value === null) || (typeof value === 'number' && value >= 0 && value <= 1));
}

function assertCount(value, integer) {
  assert.ok(Number.isFinite(value) && value >= 0);
  if (integer) assert.ok(Number.isInteger(value));
}

function assertMetricShape(metrics, integerCounts) {
  for (const layer of ['memory', 'card']) {
    assertCount(metrics.returned[layer], integerCounts);
    for (const k of ['at5', 'at10']) {
      assertRate(metrics.precision[layer][k]);
      assert.equal(metrics.precision[layer][k] === null, metrics.returned[layer] === 0);
    }
  }
  assertRate(metrics.precision.all);
  assert.equal(metrics.precision.all === null, metrics.returned.memory + metrics.returned.card === 0);
  assertRate(metrics.recallAt15, false);

  const { rate, numerator, denominator } = metrics.crossLayerDuplicateRate;
  assertRate(rate);
  assertCount(numerator, integerCounts);
  assertCount(denominator, integerCounts);
  assert.ok(numerator <= denominator);
  assert.equal(denominator, metrics.returned.memory);
  assert.equal(rate === null, denominator === 0);

  assertCount(metrics.tokens.find, integerCounts);
  assertCount(metrics.tokens.findPlusReadCards, integerCounts);
  assertCount(metrics.tokens.findRawService, integerCounts);
  assert.ok(metrics.tokens.findPlusReadCards >= metrics.tokens.find);
}

function assertResultShape(result, filler, arm, embedderModel) {
  assert.equal(result.version, 1);
  assert.equal(result.arm, arm);
  assert.equal(result.embedderModel, embedderModel);
  assert.equal(result.filler, filler);
  assert.equal(result.counter, 'o200k_base-v1');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(result.queries.map(({ id, query }) => ({ id, query })),
    fixture.queries.map(({ id, query }) => ({ id, query })));
  for (const query of result.queries) {
    assertMetricShape(query, true);
    for (const layer of ['memory', 'card']) {
      const ids = query.returnedIds[layer];
      assert.ok(Array.isArray(ids) && ids.every(id => typeof id === 'string'));
      assert.equal(ids.length, query.returned[layer]);
    }
  }
  for (const layer of ['memory', 'card']) {
    const { ids, count } = result.crossQuery[layer];
    assert.ok(Array.isArray(ids) && ids.every(id => typeof id === 'string'));
    assertCount(count, true);
    assert.equal(count, ids.length);
  }
  assertMetricShape(result.summary.mean, false);
}

test('lexical runner completes at filler 0 and 300 and is deterministic', async () => {
  assertResultShape(await runContinuationCase({ filler: 0 }), 0, 'lexical', null);
  const first = await runContinuationCase();
  assertResultShape(first, 300, 'lexical', null);
  assert.deepEqual(await runContinuationCase({ filler: 300 }), first);
});

test('semantic runner embeds every corpus item and every query', async () => {
  const calls = [];
  const embedder = {
    model: 'fixture-bigrams',
    dimensions: 64,
    async embed(texts) {
      calls.push([...texts]);
      return texts.map(text => {
        const points = [...text].map(point => point.codePointAt(0));
        const counts = new Float32Array(this.dimensions);
        for (let index = 0; index < points.length; index++) {
          const hash = Math.imul(points[index], 31) + (points[index + 1] ?? 0);
          counts[hash % counts.length]++;
        }
        const norm = Math.hypot(...counts);
        return counts.map(value => value / norm);
      });
    },
  };
  assertResultShape(await runContinuationCase({ embedder }), 300, 'semantic', embedder.model);
  const queryCount = fixture.queries.length;
  const itemBatches = calls.slice(0, -queryCount);
  assert.ok(itemBatches.every(batch => batch.length > 0 && batch.length <= 64));
  assert.deepEqual(itemBatches.flat(), [
    ...fixture.memories.map(item => item.body), ...fixture.cards.map(documentCardSearchText),
  ]);
  assert.deepEqual(calls.slice(-queryCount), fixture.queries.map(({ query }) => [normalizeForHash(prepareCoreText(query))]));
});

test('semantic runner rejects a query whose embedding throws', async () => {
  const queryTexts = fixture.queries.map(({ query }) => normalizeForHash(prepareCoreText(query)));
  for (const firstFailingQuery of [0, 1]) {
    const failingTexts = new Set(queryTexts.slice(firstFailingQuery));
    const embedder = {
      model: 'fixture-query-failure',
      dimensions: 2,
      async embed(texts) {
        if (texts.some(text => failingTexts.has(text))) throw new Error('query embedding failed');
        return texts.map(() => new Float32Array([1, 0]));
      },
    };
    const { id } = fixture.queries[firstFailingQuery];
    await assert.rejects(runContinuationCase({ filler: 0, embedder }), new RegExp(`${id} .*query embedding`));
  }
});
