import assert from 'node:assert/strict';
import test from 'node:test';
import { translator } from '../lib/messages.mjs';

// After v2 consent, a background sweep also embeds cards that were built before the user agreed
// (packaging/core-local/card-vector-sweep.mjs). The consent text the user agrees to must say so.
test('the card embedding consent says earlier cards are sent in the background, in both languages', () => {
  const en = translator('en')('local_provider_consent_v2'), zh = translator('zh')('local_provider_consent_v2');
  assert.match(en, /Cards built before you agree are sent too, a few at a time in the background\./u);
  assert.match(zh, /同意之前就建好的卡片，也會在背景分批送出。/u);
  for (const text of [en, zh]) assert.doesNotMatch(text, /[{}\n]/u);
});
