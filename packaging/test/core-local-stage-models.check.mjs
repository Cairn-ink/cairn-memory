import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { createLocalProvider } from '../core-local/local-provider.mjs';
import { installCandidate } from './fixtures/local-host-wire-replay.mjs';

const luna = 'gpt-5.6-luna';
const mini = 'gpt-5.4-mini-2026-03-17';
const owner = 'synthetic-owner';
const input = { system: 'Synthetic instructions', input: {}, maxOutputTokens: 32 };
const message = value => ({ type: 'message', role: 'assistant',
  content: [{ type: 'output_text', text: JSON.stringify(value) }] });
const reasoning = { type: 'reasoning', content: [{ type: 'output_text', text: 'Ignored' }] };
const invalidOutput = { code: 'invalid_model_output' };

function fixture(response = {}, countTokens = () => 1, providerCount = 1) {
  const calls = [];
  const provider = {
    key: 'synthetic-key', owner, authorize() {},
    async request(url, { body }) {
      const payload = JSON.parse(body);
      calls.push({ url, payload });
      if (url.endsWith('/input_tokens')) {
        return Response.json({ object: 'response.input_tokens', input_tokens: providerCount });
      }
      assert.match(url, /\/responses$/u);
      return Response.json({ object: 'response', model: payload.model, status: 'completed',
        output: [message({ items: [] })], ...response });
    },
  };
  return { provider, calls, model: createLocalProvider({ ...provider, countTokens }).model };
}

for (const [stage, expectedModel, reserve] of [
  ['extract', luna, 4096],
  ['classify', mini, 0],
  ['qualify', mini, 0],
  ['reconcile', mini, 0],
  ['rationale', mini, 0],
  ['detectChanges', mini, 0],
  ['verifyChange', mini, 0],
  ['other', mini, 0],
]) {
  test(`${stage} uses its stage model and output budget`, async () => {
    const { model, calls } = fixture();
    const result = stage === 'detectChanges' || stage === 'verifyChange'
      ? await model[stage](input) : await model.call(stage, input);
    assert.deepEqual(result, { items: [] });
    assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), [
      '/v1/responses/input_tokens', '/v1/responses',
    ]);
    const [count, response] = calls.map(call => call.payload);
    for (const payload of [count, response]) {
      assert.equal(payload.model, expectedModel);
      if (reserve) assert.deepEqual(payload.reasoning, { effort: 'low' });
      else assert.equal(Object.hasOwn(payload, 'reasoning'), false);
    }
    assert.equal(Object.hasOwn(count, 'max_output_tokens'), false);
    assert.equal(response.max_output_tokens, input.maxOutputTokens + reserve);
  });
}

test('the context window includes the extraction reasoning reserve', async () => {
  const { model, calls } = fixture();
  const nearLimit = { ...input, maxOutputTokens: 1_050_000 - 1 };
  assert.equal(model.fits('extract', { ...input, maxOutputTokens: 1_050_000 - 4096 - 1 }), true);
  assert.equal(model.fits('extract', nearLimit), false);
  await assert.rejects(model.call('extract', nearLimit), { code: 'context_budget_exceeded' });
  assert.equal(calls.length, 0);
});

test('each stage is bounded by its own model window and the port advertises the smallest', async () => {
  const { model, calls } = fixture();
  assert.equal(model.contextWindow, 400_000);
  const miniLimit = { ...input, maxOutputTokens: 400_000 - 1 };
  const overMini = { ...input, maxOutputTokens: 400_000 };
  for (const stage of ['classify', 'qualify', 'other']) {
    assert.equal(model.fits(stage, miniLimit), true);
    assert.equal(model.fits(stage, overMini), false);
    await assert.rejects(model.call(stage, overMini), { code: 'context_budget_exceeded' });
  }
  assert.equal(model.fits('extract', overMini), true);
  assert.equal(calls.length, 0);
});

test('the provider token count is checked against the stage window before generation', async () => {
  for (const [stage, window, reserve] of [['classify', 400_000, 0], ['other', 400_000, 0], ['extract', 1_050_000, 4096]]) {
    const maxOutputTokens = window - reserve - 2;
    const { model, calls } = fixture({}, () => 1, 3);
    assert.equal(model.fits(stage, { ...input, maxOutputTokens }), true);
    await assert.rejects(model.call(stage, { ...input, maxOutputTokens }), { code: 'context_budget_exceeded' });
    assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), ['/v1/responses/input_tokens']);
    const accepted = fixture({}, () => 1, 2);
    assert.deepEqual(await accepted.model.call(stage, { ...input, maxOutputTokens }), { items: [] });
    const [count, response] = accepted.calls.map(call => call.payload);
    const { max_output_tokens: sent, store, stream, ...generated } = response;
    assert.equal(sent, maxOutputTokens + reserve);
    assert.deepEqual(generated, count);
  }
});

test('a completed Luna response skips reasoning items before the assistant message', async () => {
  const output = { items: [] };
  const { model } = fixture({ model: luna, output: [reasoning, message(output)] });
  assert.deepEqual(await model.call('extract', input), output);
});

test('a reasoning-only response is invalid model output', async () => {
  const { model } = fixture({ output: [reasoning] });
  await assert.rejects(model.call('extract', input), invalidOutput);
});

test('an unknown output item is invalid even alongside an assistant message', async () => {
  const { model } = fixture({ output: [{ type: 'reasoning_summary' }, message({ items: [] })] });
  await assert.rejects(model.call('extract', input), invalidOutput);
});

test('an extraction response from the classification model is invalid', async () => {
  const { model } = fixture({ model: mini });
  await assert.rejects(model.call('extract', input), invalidOutput);
});

test('the extraction reserve does not increase the allowed assistant text size', async () => {
  const { model } = fixture({}, text => text === '{"items":[]}' ? input.maxOutputTokens + 1 : 1);
  await assert.rejects(model.call('extract', input), invalidOutput);
});

test('an incomplete extraction records the model failure and persists no extracted memories or Cards', async t => {
  const { path } = createTestWorkspace(t);
  const bundle = join(path, 'bundle');
  const manifest = buildCoreLocalCandidate(bundle);
  const { root } = installCandidate(join(path, 'install'), join(bundle, manifest.archive.filename), manifest.package.name);
  const load = name => import(pathToFileURL(join(root, 'packaging/core-local', name)).href);
  const { openStorage } = await load('adapter-slot.mjs');
  const { dispatchCapture } = await load('capture-dispatch.mjs');
  const content = 'The notebook is beside the fern.';
  const { provider, calls } = fixture({
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [message({ items: [{ content, kind: 'fact', confidence: 1, sourceIndices: [0] }] })],
  });
  const database = join(path, 'capture.sqlite');
  const runtime = await openStorage(database, undefined, { provider });
  try {
    const scope = { owner, namespace: 'personal\0' };
    const selection = { client: 'claude-code', sessionId: 'synthetic-session', eventId: 'synthetic-event' };
    const turn = { id: 'synthetic-message', role: 'user', content, occurredAtMs: 10 };
    const outcome = await dispatchCapture(runtime.service, scope, selection, turn, new AbortController().signal, false);
    assert.deepEqual(outcome, { status: 'done', code: 'invalid_model_output' });
    assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), [
      '/v1/responses/input_tokens', '/v1/responses',
    ]);
  } finally {
    await runtime.close();
  }
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM cairn_memories').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM cairn_document_cards').get().count, 0);
    assert.equal(JSON.parse(db.prepare('SELECT content FROM cairn_raw_messages').get().content), content);
  } finally {
    db.close();
  }
});
