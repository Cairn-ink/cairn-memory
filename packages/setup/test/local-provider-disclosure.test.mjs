import assert from 'node:assert/strict';
import test from 'node:test';
import { showProviderDisclosure } from '../lib/local-cutover-release.mjs';
import { translator } from '../lib/messages.mjs';

const approved = {
  en: 'Queries are sent when your memories or cards have stored vectors, once per search and once more for each further page of results.',
  zh: '記憶或卡片有已存的向量時就會傳送查詢，每次搜尋一次，往下翻頁時每頁再傳一次。',
};
const previous = [
  'Queries are sent only when a usable card vector is available.',
  '有可用的卡片向量才會傳送查詢。',
  'Queries are sent when your memories have stored vectors, once per search.',
  '記憶有已存的向量時就會傳送查詢，每次搜尋一次。',
];

for (const [locale, sentence] of Object.entries(approved)) {
  test(`v2 provider disclosure states when a query is sent (${locale})`, () => {
    const output = [];
    showProviderDisclosure({ write: text => output.push(text), t: translator(locale) }, true);

    const disclosure = output.join('\n');
    assert.ok(disclosure.includes(sentence));
    for (const oldSentence of previous) assert.ok(!disclosure.includes(oldSentence));
  });
}
