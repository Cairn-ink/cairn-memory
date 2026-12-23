// A version can be released from its own branch. Its number must reach this
// list too, or people who installed that version cannot take the upgrade.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isLegacyCutoverInstaller } from '../lib/local-cutover-eligibility.mjs';

test('the upgrade of local storage accepts every released installer since 0.6.11', () => {
  const changelog = readFileSync(new URL('../../../CHANGELOG.md', import.meta.url), 'utf8');
  const released = [...changelog.matchAll(/^## 0\.(\d+)\.(\d+) \u2014 \d{4}-\d{2}-\d{2}$/gmu)]
    .map(([, minor, patch]) => [Number(minor), Number(patch)])
    .filter(([minor, patch]) => minor > 6 || minor === 6 && patch >= 11)
    .map(([minor, patch]) => `0.${minor}.${patch}`);
  assert.ok(released.includes('0.6.11') && released.includes('0.7.7'));
  // 0.7.8 comes from its own branch, and its notes reach this file later.
  released.push('0.7.8');
  assert.deepEqual(released.filter(version => !isLegacyCutoverInstaller(version)), []);
});
