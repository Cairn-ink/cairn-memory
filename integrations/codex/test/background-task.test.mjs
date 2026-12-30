// What a hook on Windows leaves for the program that its shell starts next.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { leaveTask, takeTask, validTask } from '../installed-state.mjs';
import { trustPersonalFolder } from '../../client/private-state.mjs';

async function place(t) {
  trustPersonalFolder();
  const { path } = createTestWorkspace(t, { prefix: 'codex-task-' }), folder = join(path, 'cairn');
  await mkdir(folder, { mode: 0o700 }); await chmod(folder, 0o700);
  return { configPath: join(folder, 'installation.json'), background: join(folder, 'background') };
}

test('work is taken once, by the program that it is for', async t => {
  const { configPath, background } = await place(t), id = randomUUID();
  assert.equal(await takeTask(configPath, id, 'worker'), undefined);
  await leaveTask(configPath, id, 'worker', '{"byteEnd":7}');
  assert.equal(await takeTask(configPath, id, 'qualify'), undefined);
  assert.equal(await takeTask(configPath, randomUUID(), 'worker'), undefined);
  assert.equal(await takeTask(configPath, id, 'worker'), '{"byteEnd":7}');
  assert.equal(await takeTask(configPath, id, 'worker'), undefined);
  assert.deepEqual(await readdir(background), []);
});

test('work whose program never started goes away later, and nothing else does', async t => {
  const { configPath, background } = await place(t), [old, young, now] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [old, young, now]) await leaveTask(configPath, id, 'worker', '{}');
  await writeFile(join(background, 'other.txt'), '', { mode: 0o600 });
  const before = new Date(Date.now() - 3600000);
  await utimes(join(background, `${old}.worker`), before, before); await utimes(join(background, 'other.txt'), before, before);
  assert.equal(await takeTask(configPath, now, 'worker'), '{}');
  assert.deepEqual((await readdir(background)).sort(), [`${young}.worker`, 'other.txt'].sort());
});

test('only a name that the shell makes counts', () => {
  assert.equal(validTask(randomUUID(), 'worker'), true); assert.equal(validTask(randomUUID(), 'qualify'), true);
  for (const [id, task] of [['../installation', 'worker'], ['', 'worker'], [undefined, 'worker'], [randomUUID(), 'json'], [`${randomUUID()}/..`, 'worker']])
    assert.equal(validTask(id, task), false);
});

test('the background program keeps nothing of the environment that the shell gave it', t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-task-' }), state = pathToFileURL(fileURLToPath(new URL('../installed-state.mjs', import.meta.url))).href;
  const script = `const { onlyEnvironment } = await import(${JSON.stringify(state)}); onlyEnvironment({ HOME: 'here', PATH: 'there' }, ${JSON.stringify(path)});
    console.log(JSON.stringify([process.env.HOME, process.env.PATH, process.env.SYNTHETIC_SECRET ?? null, process.cwd() === ${JSON.stringify(path)}]));`;
  const { stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, SYNTHETIC_SECRET: 'x' } });
  assert.deepEqual(JSON.parse(stdout).slice(0, 3), ['here', 'there', null]);
  if (process.platform !== 'win32') assert.equal(JSON.parse(stdout)[3], true);
});
