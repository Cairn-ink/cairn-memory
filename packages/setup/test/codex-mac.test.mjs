import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { mergeHooks } from '../lib/codex-runtime.mjs';

const runtime = new URL('../runtime/integrations/codex/', import.meta.url);
function platform(t, value) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
}

for (const [name, seconds] of [['linux', 1], ['darwin', 3]]) test(`on ${name}, Codex waits ${seconds} s for the hook that ends a turn`, t => {
  platform(t, name);
  const { hooks } = JSON.parse(mergeHooks('', '/synthetic/cairn/installation.json',
    { node: process.execPath, runtime: '/synthetic/runtime' }, undefined, true));
  assert.deepEqual(Object.fromEntries(Object.entries(hooks).map(([event, [group]]) => [event, group.hooks[0].timeout])),
    { SessionStart: 3, UserPromptSubmit: 4, Stop: seconds, PreCompact: seconds });
});

// Codex ties an approval to the place of a hook in this list: a hook that moves no longer runs until somebody approves it again.
test('setup puts its own hook back where it was, so the hooks beside it keep their approval', () => {
  const own = version => ({ node: process.execPath, runtime: '/synthetic/runtime/' + version }), path = '/synthetic/cairn/installation.json';
  const setup = (list, version, previous, enabled = true) => JSON.parse(mergeHooks(JSON.stringify({ hooks: { Stop: list } }), path, own(version), previous && own(previous), enabled)).hooks.Stop;
  const other = name => ({ hooks: [{ type: 'command', command: name, timeout: 5 }] }), [first] = setup([], 'one'), [second] = setup([], 'two');
  assert.notDeepEqual(first, second);
  for (const [list, wanted] of [
    [[first, other('a'), other('b')], [second, other('a'), other('b')]],
    [[other('a'), first, other('b')], [other('a'), second, other('b')]],
    [[other('a'), other('b')], [other('a'), other('b'), second]],
    // Two of its own became one, in the first place.
    [[first, other('a'), first], [second, other('a')]],
  ]) {
    assert.deepEqual(setup(list, 'two', 'one'), wanted);
    assert.deepEqual(setup(wanted, 'two', 'two'), wanted);
    assert.deepEqual(setup(list, 'two', 'one', false), list.filter(group => group !== first));
  }
});

test('on a Mac, that hook hands its work over after 2 s, while there is still time', { timeout: 60000 }, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-mac-late-' });
  await writeFile(join(path, 'installed.mjs'), 'export const runInstalled = async (path, event, stream, { slowAt }) => { process.stderr.write(String(slowAt)); };\n');
  await writeFile(join(path, 'entry.mjs'), await readFile(new URL('entry.mjs', runtime)));
  const slowAt = (name, event) => spawnSync(process.execPath, ['--import', `data:text/javascript,Object.defineProperty(process, 'platform', { value: '${name}' });`,
    join(path, 'entry.mjs'), '/synthetic/installation.json', event], { encoding: 'utf8', timeout: 25000, input: '{}' }).stderr;
  assert.deepEqual(['linux', 'darwin'].map(name => ['Stop', 'PreCompact', 'UserPromptSubmit'].map(event => slowAt(name, event))),
    [['500', '500', 'undefined'], ['2000', '2000', 'undefined']]);
});

test('on a Mac, that hook has 2.5 s and ends by itself before Codex would stop it', { timeout: 60000 }, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-mac-limit-' });
  await writeFile(join(path, 'installed.mjs'), 'export const runInstalled = () => new Promise(resolve => setTimeout(resolve, 30000));\n');
  await writeFile(join(path, 'entry.mjs'), await readFile(new URL('entry.mjs', runtime)));
  const preload = 'data:text/javascript,' + encodeURIComponent(`Object.defineProperty(process, 'platform', { value: 'darwin' });
    process.on('exit', () => process.stderr.write(String(Math.round(process.uptime() * 1000))));`);
  const ended = spawnSync(process.execPath, ['--import', preload, join(path, 'entry.mjs'), '/synthetic/installation.json', 'Stop'],
    { encoding: 'utf8', timeout: 25000, input: '{}' });
  assert.deepEqual([ended.status, ended.stdout], [0, '{}'], ended.stderr);
  assert.ok(Number(ended.stderr) >= 2440, ended.stderr);
});
