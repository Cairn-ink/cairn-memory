// A program named codex really runs here, with the hook below it, and the system is asked
// about them: /proc on Linux, ps and lsof on macOS. CI runs this file on both, so it is seen
// on a real Mac, too, that a conversation is saved.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { copyRuntime } from '../../../packages/setup/lib/codex-runtime.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';
import { resolveClient } from '../../client/pairing.mjs';
import { writePromptRecall } from '../installed-state.mjs';
import { binaryIdentity, canonical, detectRunningHost, KNOWN_FORMATS } from '../qualification.mjs';
import { countUnclearRuns } from '../unclear-runs.mjs';
import { header, item, session } from './helpers.mjs';

const mac = process.platform === 'darwin';
const skip = await detectRunningHost() && 'A Codex runs these tests, and the hook would find that one, too.';

// Codex starts a hook through env. Node runs this script as "codex parent.cjs", and as "codex exec resume".
async function programs(t) {
  const ws = createTestWorkspace(t, { prefix: 'codex-running-' }), codex = join(ws.path, 'codex');
  await copyFile(process.execPath, codex);
  await chmod(codex, 0o700);
  for (const name of ['parent.cjs', 'exec']) await writeFile(join(ws.path, name), `const { spawn } = require('node:child_process');
const [input, ...args] = process.argv.slice(process.argv[2] === 'resume' ? 3 : 2);
const hook = spawn('env', ['-u', 'CAIRN_MCP_TOKEN', process.env.TEST_NODE, ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
hook.stdin.end(input);\n`);
  return { ws, codex, async run(words, args, input = '') {
    const child = spawn(codex, [...words, input, ...args], { cwd: ws.path, stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: join(ws.path, 'home'), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TEST_NODE: process.execPath } });
    let output = '', errors = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    assert.equal(await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve)), 0, errors);
    assert.equal(errors, '');
    return output;
  } };
}
const byPerson = ['parent.cjs'], byProgram = ['exec', 'resume'];

test('the running Codex is found, and whether a program continues a conversation with it', { skip, timeout: 120000 }, async t => {
  const { ws, codex, run } = await programs(t), probe = join(ws.path, 'probe.mjs');
  // The current local engine has its own copy of this part.
  const parts = ['../qualification.mjs', '../../../packaging/core-local/capture-codex-qualification.mjs'].map(name => new URL(name, import.meta.url).href);
  await writeFile(probe, `const hosts = [];
for (const part of ${JSON.stringify(parts)}) hosts.push(await (await import(part)).detectRunningHost());
process.stdout.write(JSON.stringify(hosts));\n`);
  // The arguments cannot tell this for certain on macOS.
  for (const [words, more] of [[byPerson, {}], [byProgram, { execSession: true, ...(mac ? { unclear: true } : {}) }]]) {
    const hosts = JSON.parse(await run(words, [probe]));
    assert.equal(hosts.length, 2);
    for (const { pid, processPath, ...host } of hosts)
      assert.deepEqual(host, { identity: await binaryIdentity(codex), binaryPath: codex, kind: 'cli', ...more });
  }
});

test('a conversation in a running Codex is saved, and nothing of one that a program continues', { skip, timeout: 240000 }, async t => {
  const { ws, codex, run } = await programs(t), { path } = ws, home = join(path, 'home');
  const directory = join(home, 'codex/cairn'), root = join(home, 'codex/cairn-standalone'), config = join(directory, 'installation.json');
  for (const name of [root, join(directory, 'qualification'), join(path, 'cairn')]) await mkdir(name, { recursive: true, mode: 0o700 });
  const captured = [], server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const capture = request.url.endsWith('/capture');
    if (capture) captured.push(body);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(capture ? { duplicate: false, memoryCount: 1 } : { paused: false, generation: 0, enforced: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  ws.defer(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const runtime = await copyRuntime(join(path, 'cairn')), endpoint = `http://127.0.0.1:${server.address().port}`, version = '0.160.1';
  const put = (name, value) => writeFile(name, JSON.stringify(value), { mode: 0o600 });
  await put(config, { version: 1, enabled: true, hostVersion: version, codex, node: process.execPath, home, root,
    pairingRecord: null, usesClaude: false, endpoint, runtime, dailyCap: 100, captureExec: false });
  await put(join(directory, 'credential.json'), { version: 1, endpoint, token: 'synthetic-token' });
  // This program cannot pass the real check, so it gets the result of one that did.
  const identity = await binaryIdentity(codex);
  await put(join(directory, 'qualification', identity + '.json'), { identity, version, status: 'qualified',
    policy: createHash('sha256').update(canonical(KNOWN_FORMATS)).digest('hex'), fingerprint: KNOWN_FORMATS[0] });
  await writePromptRecall(config, false);
  assert.equal((await resolveClient({ client: 'codex', home, root, usesClaude: false, isolatedCodex: true,
    initialize: true, env: { HOME: home } })).enabled, true);
  await mkdir(join(root, 'automatic-policy'), { mode: 0o700 });
  await put(policyPath(root, endpoint), { version: 1, concurrency: 2, dailyCap: 100 });

  // The clock of a hook runs slower, so that a busy computer does not decide the result.
  const clock = join(path, 'clock.mjs');
  await writeFile(clock, `const start = Date.now(), { now } = performance, date = Date.now, { uptime } = process, { setTimeout } = globalThis;
performance.now = () => now.call(performance) / 4;
Date.now = () => start + (date() - start) / 4;
process.uptime = () => uptime.call(process) / 4;
globalThis.setTimeout = (work, ms, ...rest) => setTimeout(work, ms * 4, ...rest);\n`);
  const until = async (ready, what) => {
    for (const end = performance.now() + 60000; performance.now() < end; await delay(100)) if (await ready()) return;
    assert.fail('Still waiting for ' + what);
  };
  // What saves a conversation goes on after the hook.
  const ended = async () => !(await promisify(execFile)('ps', ['-A', '-ww', '-o', 'args='], { maxBuffer: 2 ** 25 })).stdout.includes(config);
  ws.defer(() => until(ended, 'the end of all programs of this test'));

  const another = '22222222-2222-4222-8222-222222222222';
  for (const [words, id, name] of [[byProgram, another, 'PROGRAM'], [byPerson, session, 'PERSON']]) {
    const rollout = join(path, id + '.jsonl'), say = (...message) => appendFile(rollout, item(...message).replaceAll(session, id));
    const hook = event => run(words, ['--import', clock, join(runtime, 'integrations/codex/entry.mjs'), config, event],
      JSON.stringify({ hook_event_name: event, session_id: id, cwd: path, transcript_path: rollout, prompt: 'Synthetic prompt' }));
    await writeFile(rollout, header({ session_id: id, id, source: 'cli', originator: 'codex_cli', cli_version: version }), { mode: 0o600 });
    await hook('UserPromptSubmit');
    await say(name + '_QUESTION', 1);
    await say(name + '_ANSWER', 2, 'assistant');
    assert.equal(await hook('Stop'), '{}');
  }
  await until(() => captured.length, 'the conversation');
  await until(ended, 'the end of what saves it');
  assert.equal(captured.length, 1);
  for (const word of ['PERSON_QUESTION', 'PERSON_ANSWER']) assert.ok(captured[0].includes(word), word + ' is missing');
  assert.ok(!captured[0].includes('PROGRAM'));
  // Status says how many were not saved because nobody could tell who began them.
  assert.equal(await countUnclearRuns(directory), mac ? '1' : undefined);
});
