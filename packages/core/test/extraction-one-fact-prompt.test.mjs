import assert from 'node:assert/strict';
import test from 'node:test';
import { EXTRACT_MEMORIES_PROMPT } from '../src/extraction/generated/extract-memories-prompt.mjs';

test('the generated extraction prompt gives each distinct fact its own candidate', () => {
  const prompt = EXTRACT_MEMORIES_PROMPT.replace(/\s+/gu, ' ');
  assert.ok(prompt.includes(
    'Give each distinct user-stated fact, decision, preference or plan its own candidate, even when one message states several; ' +
    'keep names, amounts, dates and titles as stated. Never merge distinct facts into one candidate or into a summary.',
  ));
  assert.ok(!prompt.includes(
    'Give each distinct user-stated item its own candidate; keep names, amounts, dates and titles as stated. ' +
    'Do not merge distinct items into a summary.',
  ));
});
