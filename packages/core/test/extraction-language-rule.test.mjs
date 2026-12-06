import assert from 'node:assert/strict';
import test from 'node:test';
import { plainExtractionSpec } from '../src/extraction/extraction.mjs';
import { EXTRACT_MEMORIES_PROMPT } from '../src/extraction/generated/extract-memories-prompt.mjs';

const languageRule = 'Write it in the language and script of the user message that supports it; ' +
  'never translate it or convert it to another script. Words the user wrote in another language stay as written.';

const collapseWhitespace = (text) => text.replace(/\s+/gu, ' ').trim();

test('the content bullet contains the language rule without naming any language', () => {
  const continuation = /^- content: [^\n]+\n((?: {2}[^\n]+\n)+)- kind:/mu.exec(EXTRACT_MEMORIES_PROMPT);
  assert.ok(continuation, 'expected a continuation of the content bullet before the kind bullet');
  assert.equal(collapseWhitespace(continuation[1]), languageRule);
});

test('ordinary and quantity extraction system prompts both contain the language rule', () => {
  const messages = [{ role: 'user', content: 'I prefer tea.' }];
  assert.ok(collapseWhitespace(plainExtractionSpec(messages).system).includes(languageRule));
  assert.ok(collapseWhitespace(plainExtractionSpec(messages, { quantities: true }).system).includes(languageRule));
});
