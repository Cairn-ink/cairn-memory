// The plugin reads its own small files where Node gives every path device number 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, row } from './capture-window-harness.mjs';
import { sameFile } from '../lib/private-state.mjs';

const preload = new URL('./fixtures/device-zero-preload.mjs', import.meta.url).href;
const now = () => new Date().toISOString();

test('a conversation is saved and memories come back', async t => {
  const f = await harness(t, { portable: true, mutateRuntime: source => `${source}\nimport ${JSON.stringify(preload)};\n` });
  await f.run('start-boundary');
  let conversation = '';
  for (const turn of ['first', 'second']) {
    await f.run('recall');
    await f.write(conversation += row(`${turn}-user`, now()) + row(`${turn}-answer`, now(), { type: 'assistant' }));
    await f.run('capture');
  }
  assert.equal(f.recalls.length, 2);
  assert.deepEqual(f.captures.flatMap(body => body.messages.map(message => message.id)),
    ['first-user', 'first-answer', 'second-user', 'second-answer']);
});

test('another file is still another file', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const file = { ino: 7, dev: 3 };
  for (const [system, named, same] of [
    ['win32', { ino: 7, dev: 3 }, true], ['win32', { ino: 7, dev: 0 }, true],
    ['win32', { ino: 8, dev: 0 }, false], ['win32', { ino: 7, dev: 4 }, false],
    ['linux', { ino: 7, dev: 3 }, true], ['linux', { ino: 7, dev: 0 }, false], ['darwin', { ino: 7, dev: 0 }, false],
  ]) {
    Object.defineProperty(process, 'platform', { ...platform, value: system });
    assert.equal(sameFile(named, file), same, `${system} ${JSON.stringify(named)}`);
  }
});
