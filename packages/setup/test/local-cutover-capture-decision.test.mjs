import assert from 'node:assert/strict';
import test from 'node:test';
import { orders, run } from './capture-decision-model.mjs';

test('conversation saving follows the user across local installer commands',
  { skip: process.platform !== 'linux', timeout: 900000 }, async () => {
    const selection = orders({ ci: true });
    console.log('Orders generated and checked against tables: ' + selection.length);
    assert.equal(await run(selection, { minutes: 14 }), 0);
  });
