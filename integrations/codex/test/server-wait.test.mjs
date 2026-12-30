// On Windows a hook gets nine seconds, because finding Codex can need them. A server that does not answer gets three.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { binaryIdentity, qualifyBinary } from '../qualification.mjs';
import { writeCredential } from '../installed-state.mjs';
import { runInstalled } from '../installed.mjs';
import { privateWrite } from '../../client/private-state.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';

const fixtures = new URL('./fixtures/', import.meta.url);
const evidence = JSON.parse(await readFile(new URL('binary-0.178.0/format.json', fixtures)));
const header = (await readFile(new URL('answer-0.179.0-sequence.jsonl', fixtures), 'utf8')).split('\n')[0];

async function machine(t, silent) {
  const { path } = createTestWorkspace(t), home = join(path, 'home'), root = join(home, '.cairn-memory');
  const config = join(home, 'installation.json'), codex = join(path, 'codex'), transcript = join(path, 'session.jsonl'), asked = [];
  const server = createServer((request, response) => {
    request.resume(); const route = request.url.split('/').pop(); asked.push(route);
    if (silent.includes(route)) return;
    response.writeHead(200, { 'content-type': 'application/json', 'x-cairn-context-read': '1' }).end(JSON.stringify(route === 'pause-state' ? { paused: false, generation: 0, enforced: true } : { memories: [] }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  await mkdir(root, { recursive: true, mode: 0o700 });
  await privateWrite(config, JSON.stringify({ version: 1, enabled: true, hostVersion: '0.179.0', codex, node: process.execPath, home, root, pairingRecord: null,
    usesClaude: false, endpoint, runtime: fileURLToPath(new URL('../../../', import.meta.url)), dailyCap: 200, captureExec: false }));
  await writeCredential(config, endpoint, 'synthetic');
  await privateWrite(policyPath(root, endpoint), JSON.stringify({ version: 1, dailyCap: 200, concurrency: 2 }));
  await writeFile(codex, 'synthetic', { mode: 0o700 });
  const host = { binaryPath: codex, kind: 'cli', identity: await binaryIdentity(codex) };
  assert.equal((await qualifyBinary(config, host, { collect: async () => ({ version: '0.179.0', evidence, binarySha256: createHash('sha256').update('synthetic').digest('hex') }) })).status, 'qualified');
  await writeFile(transcript, header + '\n', { mode: 0o600 });
  // How long the hook goes on once the server has the first question.
  const hook = async (event, limit, serverMs) => {
    const input = { hook_event_name: event, session_id: JSON.parse(header).payload.id, cwd: home, transcript_path: transcript,
      ...(event === 'SessionStart' ? { source: 'startup' } : { prompt: 'Synthetic question about lanterns?' }) };
    const end = new AbortController(), timer = setTimeout(() => end.abort(), limit), began = performance.now(); let output;
    try { output = await runInstalled(config, event, Readable.from([Buffer.from(JSON.stringify(input))]), { signal: end.signal, recallDeadline: began + limit, serverMs, detectHost: async () => host, launch: async () => {} }); }
    catch { output = ''; } finally { clearTimeout(timer); }
    return { output, took: performance.now() - began, asked };
  };
  return hook;
}

const quiet = { skip: process.platform === 'win32' && 'the real hook is measured there' };
const cases = [
  ['the first question', ['pause-state', 'recall', 'context-read'], 'UserPromptSubmit', ['pause-state']],
  ['the search', ['recall', 'context-read'], 'UserPromptSubmit', ['pause-state', 'recall']],
  ['the start of a conversation', ['pause-state'], 'SessionStart', ['pause-state']],
];
for (const [name, silent, event, routes] of cases) test(`a server that does not answer ${name} gets its own short time`, quiet, async t => {
  const bounded = await (await machine(t, silent))(event, 6000, 700);
  assert.equal(bounded.output, ''); assert.deepEqual(bounded.asked, routes);
  assert.ok(bounded.took >= 600 && bounded.took < 2300, `took ${Math.round(bounded.took)} ms`);
});

test('the short form without an answer stays inside that time, and is not followed by a second search', quiet, async t => {
  const silent = [], hook = await machine(t, silent), { asked } = await hook('UserPromptSubmit', 9000, 3000); // the server says that it knows the short form
  assert.deepEqual(asked.splice(0), ['pause-state', 'recall']); silent.push('recall', 'context-read');
  const { output, took } = await hook('UserPromptSubmit', 9000, 3000);
  assert.equal(output, ''); assert.deepEqual(asked.filter(route => route !== 'pause-state'), ['context-read']);
  assert.ok(took < 3900, `took ${Math.round(took)} ms`);
});

test('without a time of its own the server gets what the hook has, as on Linux and macOS', quiet, async t => {
  const { took } = await (await machine(t, ['pause-state']))('UserPromptSubmit', 2500);
  assert.ok(took >= 2400, `took ${Math.round(took)} ms`);
});

test('the installed entry gives the server that time on Windows only', async t => {
  const { path } = createTestWorkspace(t);
  await copyFile(new URL('../entry.mjs', import.meta.url), join(path, 'entry.mjs'));
  await writeFile(join(path, 'installed.mjs'), 'export const runInstalled = async (_path, _event, _input, { serverMs, recallDeadline }) => JSON.stringify([serverMs ?? null, recallDeadline]);');
  const said = event => JSON.parse(spawnSync(process.execPath, [join(path, 'entry.mjs'), 'x', event], { encoding: 'utf8', input: '' }).stdout);
  const windows = process.platform === 'win32';
  assert.deepEqual(said('UserPromptSubmit'), windows ? [3000, 8950] : [null, 2950]);
  assert.deepEqual(said('SessionStart'), windows ? [3000, 8950] : [null, 1950]);
});
