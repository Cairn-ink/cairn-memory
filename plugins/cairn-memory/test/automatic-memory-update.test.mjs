// An update that could not save the option gives automatic memory back once to
// people who used it before, and never to anyone who chose or never had it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { computer, on, token } from './missing-token-harness.mjs';

test('an update that found no token turns automatic memory back on once the token returns', async t => {
  const f = await computer(t, { used: true });
  await f.start();
  assert.ok(existsSync(join(f.data, 'automatic-memory-off')), 'the update found no token');
  assert.deepEqual(await f.calls(), []);
  await f.start(token);
  assert.equal((await f.options()).automatic_memory, 'true');
  await f.start(token);
  assert.equal((await f.calls()).filter(call => call.args.includes('--values-stdin')).length, 1, 'once');
  assert.equal((await f.calls()).some(call => call.token), false, 'the token is not handed on');
});

test('that never overrides a choice', async t => {
  const f = await computer(t, { used: true, saved: { automatic_memory: 'false' } });
  await f.start(); await f.start(token); await f.start(token);
  assert.equal((await f.options()).automatic_memory, 'false');
});

test('someone who had it on with the option and turned it off is never turned on again', async t => {
  const f = await computer(t, { used: true });
  await f.start({ ...on, ...token });
  // Off again, and nothing says that it was a choice.
  for (let start = 0; start < 3; start += 1) await f.start(start === 1 ? {} : token);
  assert.deepEqual(await f.calls(), []);
  assert.deepEqual(await f.options(), {});
});

for (const onPath of [true, false]) {
  const how = onPath ? '' : ', also through the session\'s own program';
  const own = f => onPath ? {} : f.program();
  for (const used of [false, 'key']) test(`a new install that was never turned on stays off${used ? ' beside another client' : ''}${how}`, async t => {
    const f = await computer(t, { onPath, used });
    await f.start(await own(f)); // Its first start, before there is a token.
    for (let start = 0; start < 2; start += 1) await f.start({ ...token, ...await own(f) });
    assert.deepEqual(await f.calls(), []);
    assert.deepEqual(await f.options(), {});
  });
  test(`someone who turned it off keeps it off${how}`, async t => {
    const f = await computer(t, { used: true, saved: { automatic_memory: 'false' }, onPath });
    for (let start = 0; start < 3; start += 1) await f.start({ ...token, ...await own(f) });
    assert.equal((await f.options()).automatic_memory, 'false');
    assert.equal((await f.calls()).filter(call => call.args.includes('--json') && call.args[1] === 'configure').length, 1, 'asked once');
  });
  test(`someone who had it on before the option existed gets it back once${how}`, async t => {
    const f = await computer(t, { used: true, saved: { api_token: 'saved' }, onPath });
    for (let start = 0; start < 3; start += 1) await f.start({ ...token, ...await own(f) });
    assert.equal((await f.options()).automatic_memory, 'true');
    assert.equal((await f.calls()).filter(call => call.args.includes('--values-stdin')).length, 1);
    // Turning it off afterwards is final, whatever the option list says.
    await writeFile(join(f.bin, 'options.json'), '{}');
    await f.start({ ...token, ...await own(f) });
    assert.deepEqual(await f.options(), {});
  });
}

test('without a claude command on the path the session\'s own program saves the option', async t => {
  const f = await computer(t, { used: true, onPath: false });
  // A project file with the name of the first argument must never run.
  await writeFile(join(f.project, 'plugin.js'), 'require("node:fs").writeFileSync("ran", "");');
  for (const pid of [undefined, '', '0', '-1', '1; true', String(2 ** 31 - 2)])
    await f.start({ ...token, SYNTHETIC_CLAUDE: f.bin, ...(pid === undefined ? {} : { CLAUDE_PID: pid }) });
  const { CLAUDE_PID } = await f.program();
  await rename(join(f.data, 'plugin.js'), join(f.bin, 'plugin.js'));
  await f.start({ ...token, CLAUDE_PID });
  assert.deepEqual(await f.calls(), []);
  assert.deepEqual(await readdir(f.project), ['plugin.js']);
  assert.ok(existsSync(join(f.data, 'automatic-memory-pending')), 'it is tried again');
  await f.start({ ...token, ...await f.program() });
  assert.equal((await f.options()).automatic_memory, 'true');
  assert.equal((await f.calls()).at(-1).cwd, await realpath(f.data));
  assert.equal((await f.calls()).some(call => call.token), false, 'the token is not handed on');
});

test('someone who turned automatic memory off is not told that nothing is saved', async t => {
  const f = await computer(t, { used: true });
  await f.start({ ...on, ...token });
  assert.equal(await f.start(), '');
  assert.match((await f.start(on)).systemMessage, /^Cairn's sign-in on this computer is gone/u, 'only while it is on');
});
