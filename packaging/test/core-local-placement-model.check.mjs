import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalProvider } from '../core-local/local-provider.mjs';
import { recallModel } from '../core-local/provider-config.mjs';

const placementModel = 'gpt-5.4-mini-2026-03-17';
const input = { system: 'Summarize the input.', input: { text: 'Release checklist' }, maxOutputTokens: 100 };

function mockProvider(responseModel) {
  const requests = [];
  const { model } = createLocalProvider({
    key: 'fixture', owner: 'owner', countTokens: text => text.length, authorize: async () => {},
    request: async (url, { body }) => {
      requests.push([new URL(url).pathname, JSON.parse(body)]);
      return Response.json(url.endsWith('/input_tokens')
        ? { object: 'response.input_tokens', input_tokens: 20 }
        : { object: 'response', model: responseModel, status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"items":[]}' }] }] });
    },
  });
  return { model, requests };
}

function expectedRequests(model) {
  const body = { model, instructions: input.system,
    input: [{ role: 'user', content: [{ type: 'input_text', text: JSON.stringify(input.input) }] }],
    truncation: 'disabled' };
  return [
    ['/v1/responses/input_tokens', body],
    ['/v1/responses', { ...body, max_output_tokens: input.maxOutputTokens, store: false, stream: false }],
  ];
}

for (const [stage, expected, wrong] of [
  ['classify', placementModel, recallModel],
  ['rationale', recallModel, placementModel],
]) {
  test(`local ${stage} uses its stage model for both provider requests and response validation`, async () => {
    const accepted = mockProvider(expected);
    const rejected = mockProvider(wrong);
    assert.deepEqual(await accepted.model.call(stage, input), { items: [] });
    await assert.rejects(rejected.model.call(stage, input), { code: 'invalid_model_output' });
    assert.deepEqual(accepted.requests, expectedRequests(expected));
    assert.deepEqual(rejected.requests, expectedRequests(expected));
  });
}
