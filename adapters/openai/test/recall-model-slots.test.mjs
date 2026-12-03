import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';
import { main as liveMain } from '../../../examples/openai-live.mjs';
import { main as semanticMain } from '../../../examples/semantic-evaluation.mjs';
import { createOpenAIModel } from '../index.mjs';
import { createBudgetedFetch } from '../live-harness.mjs';
import { DEFAULT_MODEL, EXPERIMENTAL_EXTRACTION_MODEL, LUNA_EXTRACTION_MODEL, modelProfile } from '../profiles.mjs';

const experimental = EXPERIMENTAL_EXTRACTION_MODEL;
const apiKey = 'synthetic-slot-key';
const memory = { id: 'source', revision: 1, content: 'Cobalt telescope', date: '2026-01-01T00:00:00.000Z', currentness: 'current' };
const requests = {
  select: { maps: [{ namespaceIndex: 0, items: [{ type: 'unfiled', ref: { memoryId: memory.id, revision: memory.revision } }] }], maxRefs: 1 },
  rank: { candidates: [{ namespaceIndex: 0, memory }], limit: 1 },
  classify: { memories: [memory], map: [], mapExhausted: true },
  consolidate: { memories: [memory], rawSpans: [] },
};
const request = input => ({ input, system: 'Work with synthetic evidence.', maxOutputTokens: 1024, signal: new AbortController().signal });

const outputs = {
  extract: input => ({ items: input.messages.slice(0, 5).map(message => ({ content: message.content,
    sourceIndices: [message.index], kind: 'preference', confidence: 0.9 })) }),
  select: input => ({ refs: input.maps.flatMap(({ namespaceIndex, items }) => items.flatMap(item => {
    if (item.type === 'unfiled') return [{ namespaceIndex, ...item.ref }];
    if (item.type === 'ref' && item.ref.childType === 'memory') return [{ namespaceIndex,
      memoryId: item.ref.childId, revision: item.ref.childRevision }];
    return [];
  })).slice(0, input.maxRefs) }),
  rank: input => ({ refs: input.candidates.slice(0, input.limit).map(({ namespaceIndex, memory }) => ({
    namespaceIndex, memoryId: memory.id, revision: memory.revision })) }),
  classify: input => ({ items: input.memories.map(memory => ({ memoryId: memory.id, parentIds: [] })) }),
  consolidate: input => ({ currentState: [{ text: 'ok', memoryIds: [input.memories.at(-1).id] }], timeline: [], contradictions: [] }),
};

function transport(calls, responseModel) {
  return async (url, options) => {
    const body = JSON.parse(options.body);
    const method = body.text.format.name.replace(/^cairn_/, '');
    const endpoint = url.endsWith('/input_tokens') ? 'count' : 'generate';
    calls.push({ endpoint, method, model: body.model, reasoning: body.reasoning });
    if (endpoint === 'count') return Response.json({ object: 'response.input_tokens', input_tokens: 100 });
    const output = outputs[method](JSON.parse(body.input[0].content[0].text));
    return Response.json({ object: 'response', model: responseModel ?? body.model, status: 'completed', error: null,
      incomplete_details: null, usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 },
      output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(output) }] }] });
  };
}

test('legacy defaults are unchanged and all three slots can be configured independently', async () => {
  const calls = [];
  for (const config of [{}, { selectModel: experimental }, { rankModel: experimental }, { classifyModel: experimental }]) {
    const profile = modelProfile(undefined, undefined, undefined, config);
    const model = createOpenAIModel({ apiKey, fetchImpl: transport(calls), ...config });
    for (const [method, input] of Object.entries(requests)) {
      const slot = method === 'consolidate' ? 'classify' : method;
      const id = config[`${slot}Model`] ?? DEFAULT_MODEL;
      assert.equal(profile[slot].model, id);
      await model[method](request(input));
      assert.deepEqual(calls.splice(0), ['count', 'generate'].map(endpoint => ({ endpoint, method, model: id,
        reasoning: id === experimental ? { effort: 'none' } : undefined })));
    }
    for (const method of ['extract', 'qualify', 'qualifyCandidates', 'relate', 'reviewBasis', 'reconcile']) {
      assert.equal(profile[method].model, DEFAULT_MODEL);
    }
  }
});

test('generation response model equality follows every configured slot', async () => {
  for (const [method, input] of Object.entries(requests)) {
    const calls = [];
    const key = `${method === 'consolidate' ? 'classify' : method}Model`;
    const model = createOpenAIModel({ apiKey, fetchImpl: transport(calls, DEFAULT_MODEL), [key]: experimental });
    await assert.rejects(model[method](request(input)), { code: 'invalid_model_output' });
    assert.deepEqual(calls.map(call => call.model), [experimental, experimental]);
  }
});

test('the evaluation guard accepts configured slots and refuses unknown models before transport', async () => {
  for (const slot of ['selectModel', 'rankModel', 'classifyModel']) {
    const rejected = ['unknown-slot-model', null];
    if (slot !== 'classifyModel') rejected.push(LUNA_EXTRACTION_MODEL);
    for (const id of rejected) {
      assert.throws(() => modelProfile(undefined, undefined, undefined, { [slot]: id }), /invalid_openai_configuration/);
      assert.throws(() => createOpenAIModel({ apiKey, [slot]: id }), /invalid_openai_configuration/);
      assert.throws(() => createBudgetedFetch({ budgetUsd: 1, [slot]: id }), /invalid_openai_configuration/);
    }
  }
  const calls = [];
  const slots = { selectModel: experimental, rankModel: DEFAULT_MODEL, classifyModel: LUNA_EXTRACTION_MODEL };
  const guard = createBudgetedFetch({ budgetUsd: 1, fetchImpl: transport(calls), ...slots });
  const model = createOpenAIModel({ apiKey, fetchImpl: guard.fetchImpl, ...slots });
  for (const [method, input] of Object.entries(requests)) await model[method](request(input));
  assert.equal(calls.length, 8);
  const reservations = [
    ['select', experimental, 9876], ['rank', DEFAULT_MODEL, 4448],
    ['classify', LUNA_EXTRACTION_MODEL, 2985], ['consolidate', LUNA_EXTRACTION_MODEL, 2985],
  ];
  assert.deepEqual(guard.snapshot().requests.map(row => [row.method, row.model, row.reservationUnits]),
    reservations.flatMap(row => [row, row]));
  for (const id of [DEFAULT_MODEL, 'unknown-slot-model']) {
    const tampered = createOpenAIModel({ apiKey, ...slots, fetchImpl: (url, options) => {
      const payload = { ...JSON.parse(options.body), model: id };
      return guard.fetchImpl(url, { ...options, body: JSON.stringify(payload) });
    } });
    await assert.rejects(tampered.select(request(requests.select)), /openai_request_failed/);
    assert.equal(guard.snapshot().rejection, 'request_rejected');
  }
  assert.equal(calls.length, 8);
});

for (const [name, main] of [['live-harness', liveMain], ['semantic-runner', semanticMain]]) {
  test(`${name} CLI offline run sends the chosen model in count and generation`, async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', transport(calls));
    const report = await main(['--live', '--budget-usd', '0.5', '--recall-model', experimental], { OPENAI_API_KEY: apiKey });
    const databases = report.results?.map(run => run.databasePath) ?? [report.databasePath];
    t.after(() => { for (const database of databases) if (database) rmSync(dirname(database), { recursive: true }); });
    assert.equal(report.model, 'mixed', JSON.stringify(report.error));
    if (name === 'live-harness') assert.equal(report.ok, true, JSON.stringify(report.stages));
    for (const method of ['select', 'rank', 'classify', 'extract']) {
      const sent = calls.filter(call => call.method === method);
      assert.deepEqual([...new Set(sent.map(call => call.endpoint))], ['count', 'generate'], method);
      const id = method === 'extract' ? DEFAULT_MODEL : experimental;
      assert.ok(sent.every(call => call.model === id));
      assert.deepEqual(sent[0].reasoning, method === 'extract' ? undefined : { effort: 'none' });
    }
    assert.doesNotMatch(JSON.stringify(report), /synthetic-slot-key/);
  });
}

test('luna is a low-effort classify and consolidate profile with independent defaults', async () => {
  const calls = [];
  const config = { extractionModel: LUNA_EXTRACTION_MODEL, classifyModel: LUNA_EXTRACTION_MODEL };
  const profile = modelProfile(config.extractionModel, undefined, undefined, config);
  assert.ok(Object.isFrozen(profile.classify));
  assert.ok(Object.isFrozen(profile.classify.reasoning));
  assert.deepEqual(profile.classify, { ...profile.extract, reasoning: { effort: 'low' } });
  assert.deepEqual(profile.extract.reasoning, { effort: 'none' });
  const defaults = modelProfile();
  for (const slot of ['select', 'rank', 'classify']) assert.equal(defaults[slot].model, DEFAULT_MODEL);
  for (const slot of ['selectModel', 'rankModel']) {
    assert.throws(() => createOpenAIModel({ apiKey, [slot]: LUNA_EXTRACTION_MODEL }), /invalid_openai_configuration/);
  }
  const model = createOpenAIModel({ apiKey, fetchImpl: transport(calls), ...config });
  for (const [method, input] of Object.entries(requests)) {
    await model[method](request(input));
    const usesLuna = method === 'classify' || method === 'consolidate';
    assert.deepEqual(calls.splice(0), ['count', 'generate'].map(endpoint => ({ endpoint, method,
      model: usesLuna ? LUNA_EXTRACTION_MODEL : DEFAULT_MODEL, reasoning: usesLuna ? { effort: 'low' } : undefined })));
  }
});

test('the guard enforces exact model and reasoning on each slot and endpoint', async () => {
  const calls = [];
  const slots = { selectModel: experimental, rankModel: DEFAULT_MODEL, classifyModel: LUNA_EXTRACTION_MODEL };
  const guard = createBudgetedFetch({ budgetUsd: 1, fetchImpl: transport(calls), ...slots });
  assert.throws(() => createBudgetedFetch({ budgetUsd: 1, classifyModel: 'unknown-slot-model' }), /invalid_openai_configuration/);
  const model = createOpenAIModel({ apiKey, ...slots, fetchImpl: guard.fetchImpl });
  for (const [method, input] of Object.entries(requests)) await model[method](request(input));
  assert.deepEqual(guard.snapshot().requests.map(row => row.reservationUnits), [9876, 9876, 4448, 4448, 2985, 2985, 2985, 2985]);
  for (const [method, input] of Object.entries(requests)) {
    const otherModel = method === 'rank' ? experimental : DEFAULT_MODEL;
    const otherReasoning = method === 'rank' ? { effort: 'none' } : undefined;
    for (const mutation of [{ model: otherModel }, { model: 'unknown-slot-model' }, { reasoning: otherReasoning },
      { reasoning: { effort: method === 'classify' || method === 'consolidate' ? 'none' : 'low' } }]) {
      for (const endpoint of ['count', 'generate']) {
        calls.length = 0;
        const tampered = createOpenAIModel({ apiKey, ...slots, fetchImpl: (url, options) => {
          if (url.endsWith('/input_tokens') !== (endpoint === 'count')) return guard.fetchImpl(url, options);
          const payload = { ...JSON.parse(options.body), ...mutation };
          return guard.fetchImpl(url, { ...options, body: JSON.stringify(payload) });
        } });
        await assert.rejects(tampered[method](request(input)), /openai_request_failed/);
        assert.equal(guard.snapshot().rejection, 'request_rejected');
        assert.deepEqual(calls.map(call => call.endpoint), endpoint === 'count' ? [] : ['count']);
      }
    }
  }
});

test('luna reasoning tokens share the 1024 output token limit', async () => {
  const slots = { classifyModel: LUNA_EXTRACTION_MODEL };
  for (const method of ['classify', 'consolidate']) {
    for (const outputTokens of [1024, 1025]) {
      const mockFetch = transport([]);
      const fetchImpl = async (url, options) => {
        const response = await mockFetch(url, options);
        const payload = JSON.parse(options.body);
        if (url.endsWith('/input_tokens')) {
          assert.equal(Object.hasOwn(payload, 'max_output_tokens'), false);
          return response;
        }
        assert.equal(payload.max_output_tokens, 1024);
        const body = await response.json();
        body.usage = { input_tokens: 100, output_tokens: outputTokens, total_tokens: 100 + outputTokens,
          output_tokens_details: { reasoning_tokens: outputTokens - 25 } };
        return Response.json(body);
      };
      const guard = createBudgetedFetch({ budgetUsd: 1, ...slots, fetchImpl });
      const model = createOpenAIModel({ apiKey, ...slots, fetchImpl: guard.fetchImpl });
      if (outputTokens === 1024) {
        await model[method](request(requests[method]));
        assert.equal(guard.snapshot().observedOutputTokens, outputTokens);
      } else {
        await assert.rejects(model[method](request(requests[method])), /openai_request_failed/);
        assert.equal(guard.snapshot().requests.at(-1).outcome, 'failed');
        assert.equal(guard.snapshot().observedOutputTokens, 0);
      }
    }
  }
});

for (const [name, main] of [['live-harness', liveMain], ['semantic-runner', semanticMain]]) {
  test(`${name} CLI classify override is independent of recall options`, async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', transport(calls));
    const classify = ['--classify-model', LUNA_EXTRACTION_MODEL];
    const recall = ['--recall-model', experimental];
    const extraction = name === 'semantic-runner' ? ['--extraction-model', DEFAULT_MODEL] : [];
    for (const [options, recallId] of [[classify, DEFAULT_MODEL], [[...classify, ...recall], experimental],
      [[...recall, ...extraction, ...classify], experimental]]) {
      const report = await main(['--live', '--budget-usd', '0.5', ...options], { OPENAI_API_KEY: apiKey });
      const databases = report.results?.map(run => run.databasePath) ?? [report.databasePath];
      t.after(() => { for (const database of databases) if (database) rmSync(dirname(database), { recursive: true }); });
      assert.equal(report.model, 'mixed', JSON.stringify(report.error));
      if (name === 'live-harness') {
        assert.equal(report.ok, true, JSON.stringify(report.stages));
        assert.equal(report.classifyModel, LUNA_EXTRACTION_MODEL);
      } else {
        assert.deepEqual(report.models.classify, { model: LUNA_EXTRACTION_MODEL, reasoning: { effort: 'low' } });
      }
      for (const method of ['select', 'rank', 'classify', 'extract']) {
        const sent = calls.filter(call => call.method === method);
        assert.deepEqual([...new Set(sent.map(call => call.endpoint))], ['count', 'generate'], method);
        const id = method === 'classify' ? LUNA_EXTRACTION_MODEL : method === 'extract' ? DEFAULT_MODEL : recallId;
        const reasoning = id === LUNA_EXTRACTION_MODEL ? { effort: 'low' } : id === experimental ? { effort: 'none' } : undefined;
        for (const call of sent) {
          assert.equal(call.model, id);
          assert.deepEqual(call.reasoning, reasoning);
        }
      }
      calls.length = 0;
    }
    const invalid = await main(['--live', '--budget-usd', '0.5', ...classify, ...classify], { OPENAI_API_KEY: apiKey });
    assert.equal(invalid.ok, false);
    assert.equal(calls.length, 0);
  });
}
