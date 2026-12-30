// A cloud session is a new computer every time, and setup cannot be run there.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { computer } from './missing-token-harness.mjs';

test('nothing is said about a missing token in a cloud session', async t => {
  for (const used of [false, true]) {
    const f = await computer(t, { used }), cloud = { CLAUDE_CODE_REMOTE: 'true' };
    assert.equal(await f.start(cloud), '');
    assert.equal(await f.run('hook.mjs', ['recall'], { ...cloud, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }), '');
    assert.equal((await readdir(f.data)).includes('automatic-memory-reminder'), false);
    assert.notEqual(await f.start({}), '', 'the person\'s own computer still says it');
  }
});
