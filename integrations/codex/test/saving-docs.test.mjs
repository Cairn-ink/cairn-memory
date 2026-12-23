import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('the setup guide distinguishes Codex memory from the Cairn controls',async () => {
  const guide = await readFile(new URL('../../../docs/codex-setup.md',import.meta.url),'utf8');
  const paragraph = guide.split('\n\n').find(text => text.includes('Generate memories'));
  assert.match(paragraph,/Cairn 不看它/);
  for (const control of ['pause','disable']) assert.ok(paragraph.includes(control+' --client codex'));
});
