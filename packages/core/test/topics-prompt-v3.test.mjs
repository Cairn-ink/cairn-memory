import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLASSIFY_PLACEMENT_PROMPT } from '../src/topics/generated/prompt.mjs';

test('the placement prompt requires placement when the map is complete', () => {
  const lines = CLASSIFY_PLACEMENT_PROMPT.split('\n');
  const i = lines.indexOf('If a memory has a clear subject and no suitable existing L1 group, propose a precise newL1 topic.');
  assert.ok(i >= 0);
  assert.deepEqual(lines.slice(i + 1, i + 3), [
    'Every memory must be placed: filed under suitable existing L1 groups, or under a proposed newL1 when none fits.',
    'Not fitting an existing group is never a reason to leave a memory unfiled while mapExhausted is true.',
  ]);
});
