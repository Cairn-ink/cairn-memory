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
    for (const id of [LUNA_EXTRACTION_MODEL, 'unknown-slot-model', null]) {
      assert.throws(() => modelProfile(undefined, undefined, undefined, { [slot]: id }), /invalid_openai_configuration/);
      assert.throws(() => createOpenAIModel({ apiKey, [slot]: id }), /invalid_openai_configuration/);
      assert.throws(() => createBudgetedFetch({ budgetUsd: 1, [slot]: id }), /invalid_openai_configuration/);
    }
  }
  const calls = [];
  const slots = { selectModel: experimental, rankModel: DEFAULT_MODEL, classifyModel: experimental };
  const guard = createBudgetedFetch({ budgetUsd: 1, fetchImpl: transport(calls), ...slots });
  const model = createOpenAIModel({ apiKey, fetchImpl: guard.fetchImpl, ...slots });
  for (const [method, input] of Object.entries(requests)) await model[method](request(input));
  assert.equal(calls.length, 8);
  assert.deepEqual(guard.snapshot().requests.map(row => [row.method, row.model, row.reservationUnits]),
    ['select', 'rank', 'classify', 'consolidate'].flatMap(method => Array.from({ length: 2 }, () =>
      [method, method === 'rank' ? DEFAULT_MODEL : experimental, method === 'rank' ? 4448 : 9876])));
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
