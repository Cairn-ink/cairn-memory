import assert from 'node:assert/strict';
import test from 'node:test';
import { standsWithout } from '../src/privacy/shared-words.mjs';

const user = content => ({ role: 'user', content }), assistant = content => ({ role: 'assistant', content });
const newsletter = 'The newsletter goes out through Resend.';
const party = 'The opening party is on the first Friday of March.';

for (const [name, expected, memory, withheld, sources] of [
  ['nothing in common with the withheld message', true, party, [newsletter], [user(party)]],
  ['a word that another source has', true, 'Resend invoices go to Lin.', [newsletter], [assistant('Resend is connected.'), user('Send its invoices to Lin.')]],
  ['a word that only the withheld message has', false, 'Resend invoices go to Lin.', [newsletter], [assistant('Connected.'), user('Send its invoices to Lin.')]],
  ['a word that only one of two withheld texts has', false, 'Resend invoices go to Lin.', ['It goes out on Fridays.', newsletter], [user('Send its invoices to Lin.')]],
  ['a word of its own that no message has', true, 'The user wants a party in March.', [newsletter], [user('Let us have the party in March.')]],
  ['only words that every message has', false, 'It is for you.', ['It was theirs.'], [user('This is for you.')]],
  ['nothing in common with what the person said', false, 'The opening party is in March.', [newsletter], [user('Yes, do that.'), assistant(party)]],
  ['only an answer left', false, party, [newsletter], [assistant(party)]],
  ['no other source', false, party, [newsletter], []],
  ['an empty source', false, party, [newsletter], [user('')]],
  ['another language than its sources', false, party, ['電子報用鴿子郵局寄。'], [user('開幕派對在三月第一個星期五。')]],
  ['Chinese pairs in both', true, '開幕派對訂在三月。', ['電子報用鴿子郵局寄。'], [user('開幕派對在三月第一個星期五。')]],
  ['a Chinese name only the withheld message has', false, '鴿子郵局的帳單寄給小林。', ['電子報用鴿子郵局寄。'], [user('帳單寄給小林。')]],
  ['one character that stands alone', false, '大家喝茶。', ['茶!'], [user('大家喝水。')]],
  ['case', false, 'RESEND invoices go to Lin.', [newsletter], [user('Send its invoices to Lin.')]],
  ['an option named A', false, 'A party in March, option A.', ['A or B?'], [user('Give a party in March.')]],
  // NFKC writes the sign as a letter or a digit next to the word.
  ['a sign joined to the word in the withheld message', false, 'Bravo invoices go to Lin.', ['Choose \u2460Bravo.'], [user('Send its invoices to Lin.')]],
  ['a sign joined to the word in the memory', false, 'Bravo\u2122 invoices go to Lin.', ['Choose Bravo.'], [user('Send its invoices to Lin.')]],
  ['a sign joined to the only word in common', false, 'Bravo\u2122', ['Nothing here.'], [user('Bravo')]],
]) {
  test(`${name}: ${expected ? 'stands' : 'does not stand'}`, () => {
    assert.equal(standsWithout(memory, withheld, sources), expected);
  });
}
