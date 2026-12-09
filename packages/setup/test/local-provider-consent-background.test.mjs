import assert from 'node:assert/strict';
import test from 'node:test';
import { translator } from '../lib/messages.mjs';

// After v2 consent, card text is sent only by a background sweep (packaging/core-local/card-vector-sweep.mjs): a few cards
// per batch, any card without a current vector, including cards built before the user agreed and cards whose text changed.
// The consent text the user agrees to must say so, and must not say card text is sent when a card is built or updated.
test('the card embedding consent says card text is sent in the background, including earlier cards, in both languages', () => {
  const en = translator('en')('local_provider_consent_v2'), zh = translator('zh')('local_provider_consent_v2');
  assert.match(en, /Cairn sends card text in the background, a few cards at a time\. This includes cards built before you agree, and a card is sent again after it changes\./u);
  assert.match(zh, /Cairn 會在背景分批傳送卡片文字，每次幾張。同意之前就建好的卡片也會送；卡片改過之後會再送一次。/u);
  assert.doesNotMatch(en, /when a card is built or updated/u);
  assert.doesNotMatch(zh, /建好或更新後才會/u);
  for (const text of [en, zh]) assert.doesNotMatch(text, /[{}\n]/u);
});
