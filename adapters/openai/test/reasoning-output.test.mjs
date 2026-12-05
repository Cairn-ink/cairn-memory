import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenAIModel } from '../index.mjs';
import { LUNA_EXTRACTION_MODEL } from '../profiles.mjs';

const memory = { id: 'source', revision: 1, content: 'Cobalt telescope',
  date: '2026-01-01T00:00:00.000Z', currentness: 'current' };
const maxOutputTokens = 1024;
const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Reasoning summary.' }],
  content: [{ type: 'reasoning_text', text: 'Reasoning content.' }] };

function fixture({ items = [reasoning], includeMessage = true, outputTokens = 180 } = {}) {
  const diagnostics = [];
  const model = createOpenAIModel({
    apiKey: 'synthetic-test-value',
    classifyModel: LUNA_EXTRACTION_MODEL,
    onDiagnostic: event => diagnostics.push(event),
    fetchImpl: async (url, { body }) => {
      if (url.endsWith('/input_tokens')) {
        return Response.json({ object: 'response.input_tokens', input_tokens: 100 });
      }
      const payload = JSON.parse(body);
      const input = JSON.parse(payload.input[0].content[0].text);
      const value = payload.text.format.name === 'cairn_classify'
        ? { items: [{ memoryId: input.memories[0].id, parentIds: [] }] }
        : { currentState: [{ text: memory.content, memoryIds: [memory.id] }], timeline: [], contradictions: [] };
      const output = [...items];
      if (includeMessage) {
        output.push({ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(value) }] });
      }
      return Response.json({ object: 'response', model: LUNA_EXTRACTION_MODEL, status: 'completed',
        error: null, incomplete_details: null, output,
        usage: { input_tokens: 100, output_tokens: outputTokens, total_tokens: 100 + outputTokens,
          output_tokens_details: { reasoning_tokens: outputTokens - 25 } } });
    },
  });
  const request = { system: 'Work with synthetic evidence.', maxOutputTokens, signal: new AbortController().signal };
  return {
    classify: () => model.classify({ ...request, input: { memories: [memory], map: [], mapExhausted: true } }),
    consolidate: () => model.consolidate({ ...request, input: { memories: [memory], rawSpans: [] } }),
    diagnostics,
  };
}

test('classify parses the assistant message after a reasoning item', async () => {
  assert.deepEqual(await fixture().classify(), { items: [{ memoryId: memory.id, parentIds: [] }] });
});

test('consolidate parses the assistant message after a reasoning item', async () => {
  assert.deepEqual(await fixture().consolidate(), {
    currentState: [{ text: memory.content, memoryIds: [memory.id] }], timeline: [], contradictions: [],
  });
});

test('reasoning without an assistant message rejects response_content', async () => {
  const { classify, diagnostics } = fixture({ includeMessage: false });
  await assert.rejects(classify(), { code: 'invalid_model_output' });
  assert.deepEqual(diagnostics.map(event => event.reason), ['response_content']);
});

test('an unknown item still rejects response_message', async () => {
  const { classify, diagnostics } = fixture({ items: [{ type: 'web_search_call' }, reasoning] });
  await assert.rejects(classify(), { code: 'invalid_model_output' });
  assert.deepEqual(diagnostics.map(event => event.reason), ['response_message']);
});

test('reasoning output tokens above the cap still reject response_usage', async () => {
  const { classify, diagnostics } = fixture({ outputTokens: maxOutputTokens + 1 });
  await assert.rejects(classify(), { code: 'invalid_model_output' });
  assert.deepEqual(diagnostics.map(event => event.reason), ['response_usage']);
});
