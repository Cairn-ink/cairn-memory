// The local reader keeps the text of a message in private temporary files. A
// process can be stopped at any point, so no such file may have a name while it
// holds text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFixture, claude, codex } from './fixtures/raw-fixtures.mjs';

const TEXT = 'synthetic-private-words '.repeat(4096);

async function files(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
    if (!entry.isDirectory()) found.push(join(entry.parentPath ?? entry.path, entry.name));
  return found;
}

// Prepares one record in a process of its own. "read" stops it in the middle of
// the source, "held" when the whole message is ready to be sent.
async function stopped(t, client, at) {
  const f = await recordFixture(t, client, (client === 'codex' ? codex : claude)(TEXT));
  const temporary = join(f.workspace.path, 'temporary');
  await mkdir(temporary, { mode: 0o700 });
  const { source, ...input } = f.input;
  await writeFile(join(f.workspace.path, 'input.json'), JSON.stringify(input));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { open, readFile } from 'node:fs/promises';
    import { prepareRawRecord } from ${JSON.stringify(new URL('../raw/index.mjs', import.meta.url).href)};
    const input = JSON.parse(await readFile(${JSON.stringify(join(f.workspace.path, 'input.json'))}, 'utf8'));
    const file = await open(${JSON.stringify(f.path)}, 'r');
    const middle = input.range.start + (input.range.end - input.range.start) / 2;
    const hold = point => { process.stdout.write(point); return new Promise(() => setInterval(() => {}, 1000)); };
    const source = { async read(buffer, offset, length, position) {
      if (${JSON.stringify(at)} === 'read' && position >= middle) await hold('read');
      return file.read(buffer, offset, length, position);
    } };
    const selected = await prepareRawRecord({ ...input, source }, { identityKey: Buffer.alloc(32, 0x31) });
    if (selected.disposition === 'selected') await hold('held');
  `], { env: { PATH: process.env.PATH, TMPDIR: temporary, TMP: temporary, TEMP: temporary }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  assert.equal(String(await Promise.race([new Promise(resolve => child.stdout.once('data', resolve)),
    exited.then(result => assert.fail(`${JSON.stringify(result)} ${stderr}`))])), at);
  return { temporary, child, exited };
}

for (const client of ['claude-code', 'codex']) for (const at of ['read', 'held'])
  test(`${client}: a process stopped at "${at}" leaves no text behind`, { timeout: 60_000 }, async t => {
    const { temporary, child, exited } = await stopped(t, client, at);
    assert.equal((await readdir(temporary)).length, 1, 'the reader is at work');
    assert.deepEqual(await files(temporary), [], 'no file has a name while it holds text');
    child.kill('SIGKILL');
    assert.equal((await exited).signal, 'SIGKILL');
    assert.deepEqual(await files(temporary), []);
  });
