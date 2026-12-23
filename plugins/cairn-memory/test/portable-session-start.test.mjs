// A new conversation on native Windows is saved from its first turn, and only then.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setPaused } from '../lib/control-state.mjs';
import { harness, oldTime, row } from './capture-window-harness.mjs';

const active = { paused: false, generation: 0, enforced: true };
const hook = process.env.CAIRN_CAPTURE_TEST_HOOK ?? fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url));
const preload = fileURLToPath(new URL('./fixtures/pause-native-preload.mjs', import.meta.url));
const now = () => new Date().toISOString();
const ids = f => f.captures.flatMap(body => body.messages.map(message => message.id));
const reads = f => f.requests.filter(request => request.url.endsWith('/pause-state')).length;
const seenPath = f => join(f.dataDir, 'hosted-pause-seen.json');
const missing = promise => assert.rejects(promise, { code: 'ENOENT' });

// An earlier session on this computer leaves the pause generation it last saw.
async function computer(t, options = {}) {
  const f = await harness(t, { portable: true, ...options });
  const earlier = join(f.workspace.path, 'earlier.jsonl');
  await writeFile(earlier, row('earlier', now()));
  await f.run('capture', { session_id: 'synthetic-earlier', transcript_path: earlier });
  assert.deepEqual(ids(f), [], 'an unknown range is still skipped');
  return f;
}
// The same hooks with other plugin settings, such as a second account.
async function runWith(f, action, environment, extra = {}) {
  const pause = f.requests.find(request => request.url.endsWith('/pause-state'));
  const host = pause.headers[pause.headers.findIndex(name => name.toLowerCase() === 'host') + 1];
  const child = spawn(process.execPath, ['--import', preload, hook, action], {
    env: { PATH: process.env.PATH, HOME: f.workspace.path, CLAUDE_PLUGIN_DATA: f.dataDir,
      CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://${host}`, CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'true',
      CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token', CLAUDE_PLUGIN_OPTION_TELEMETRY: 'false', ...environment },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk);
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ session_id: f.sessionId, transcript_path: f.transcript, cwd: '/synthetic/project',
    source: 'startup', ...extra }));
  assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }), 0);
  assert.equal(output, '');
}
const otherAccount = { CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-other-token' };

for (const source of ['startup', 'clear']) test(`a new conversation (${source}) is saved from its first turn`, async t => {
  const f = await computer(t);
  const before = reads(f);
  await f.run('start-boundary', { source });
  assert.equal(reads(f), before, 'a known pause generation needs no request');
  const start = await f.state();
  assert.equal(start.startPending, true);
  assert.equal(start.startHostedGeneration, 0);
  assert.match(start.hostedAccount, /^[a-f0-9]{64}$/u);
  assert.equal(Object.hasOwn(start, 'offset'), false, 'the start itself grants no range');
  await f.run('recall');
  await f.write(row('first-user', now()) + row('first-answer', now(), { type: 'assistant' }));
  await f.run('capture');
  assert.deepEqual(ids(f), ['first-user', 'first-answer']);
  assert.equal(f.captures.at(-1).window.initial, true);
  const saved = await f.state();
  for (const name of ['startPending', 'startGeneration', 'startHostedGeneration'])
    assert.equal(Object.hasOwn(saved, name), false, `${name} is spent by the first save`);
  assert.equal(saved.hostedAccount, start.hostedAccount);
  await appendFile(f.transcript, row('second-user', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), ['first-user', 'first-answer', 'second-user'], 'each turn once');
});

test('the very first conversation asks for the pause state once and is saved too', async t => {
  const f = await harness(t, { portable: true });
  await f.run('start-boundary');
  assert.equal(reads(f), 1);
  assert.equal(JSON.parse(await readFile(seenPath(f), 'utf8')).generation, 0);
  await f.write(row('first-user', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), ['first-user']);
  const before = reads(f);
  await unlink(f.transcript);
  await f.run('start-boundary', { session_id: 'synthetic-second' });
  assert.equal(reads(f), before, 'asked only once');
});

test('a slow prompt step does not lose the first turn', async t => {
  const f = await computer(t);
  await f.run('start-boundary');
  await f.write(row('first-user', now())); // No recall finished for this turn.
  await f.run('capture');
  assert.deepEqual(ids(f), ['first-user']);
});

test('a first prompt that is seen late keeps a start that still holds', async t => {
  const f = await computer(t);
  await f.run('start-boundary');
  await f.write(row('first-user', now())); // Neither its prompt hook nor its save finished.
  await f.run('recall');
  assert.equal((await f.state()).startPending, true);
  await appendFile(f.transcript, row('second-user', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), ['first-user', 'second-user']);
});

test('a first prompt takes over from a start that no longer holds', async t => {
  let remote = active;
  const f = await computer(t, { pauseState: () => remote });
  await f.run('start-boundary');
  await f.write(row('typed-around-the-pause', now()));
  remote = { ...active, generation: 1 };
  await f.run('recall');
  await appendFile(f.transcript, row('typed-after-it', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), ['typed-after-it']);
});

test('a file that appears while the start is being recorded grants nothing', async t => {
  const f = await computer(t, { mutateRuntime(source) {
    const needle = '    // Checked last, so nothing in the file can be older than what is recorded.\n';
    assert.equal(source.split(needle).length, 2);
    return source.replace(needle, () => `${needle}    await writeFile(transcriptPath, ${JSON.stringify(row('copied-old-text', now()))});\n`);
  } });
  await f.run('start-boundary');
  await missing(f.state());
  await f.run('capture');
  assert.deepEqual(ids(f), []);
});

test('a missed first save is made up by the next turn', async t => {
  let down = true;
  const f = await computer(t, { fail: () => down });
  await f.run('start-boundary');
  await f.write(row('first-user', now()));
  await f.run('capture');
  down = false; f.captures.length = 0;
  await appendFile(f.transcript, row('second-user', now()));
  await f.run('capture'); await f.run('capture');
  assert.deepEqual(ids(f), ['first-user', 'second-user']);
});

for (const source of ['resume', 'fork', 'compact', 'unknown', undefined])
  test(`a session start from ${source} never starts at the first byte`, async t => {
    const f = await computer(t);
    await f.run('start-boundary', { source });
    await missing(f.state());
    await f.write(row('old-text', oldTime) + row('old-text-without-time', undefined) + row('new-text', now()));
    await f.run('capture');
    assert.deepEqual(ids(f), []);
    await appendFile(f.transcript, row('next-turn', now()));
    await f.run('capture');
    assert.deepEqual(ids(f), ['next-turn'], 'later turns are saved as before');
  });

test('a run that a program starts still skips its first turn', async t => {
  const f = await computer(t);
  for (const entry of ['sdk-cli', 'sdk-ts', 'sdk-py']) {
    await runWith(f, 'start-boundary', { CLAUDE_CODE_ENTRYPOINT: entry });
    await missing(f.state());
  }
  await f.write(row('asked-by-a-program', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), []);
  await appendFile(f.transcript, row('asked-after-a-resume', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), ['asked-after-a-resume'], 'later turns are saved as before');
  for (const entry of ['cli', 'claude-vscode']) {
    const session_id = `synthetic-${entry}`, transcript_path = join(f.workspace.path, `${entry}.jsonl`);
    await runWith(f, 'start-boundary', { CLAUDE_CODE_ENTRYPOINT: entry }, { session_id, transcript_path });
    await writeFile(transcript_path, row(`typed-in-${entry}`, now()));
    await f.run('capture', { session_id, transcript_path });
  }
  assert.deepEqual(ids(f).slice(1), ['typed-in-cli', 'typed-in-claude-vscode'], 'a person typed these');
});

for (const source of ['startup', 'clear']) test(`a file that is already there keeps today's rule (${source})`, async t => {
  const f = await computer(t);
  await f.write(row('already-there', now()));
  await f.run('start-boundary', { source });
  assert.equal((await f.state()).startPending, undefined);
  await appendFile(f.transcript, row('after-start', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), []);
});

test('a website pause and resume before the first save sends nothing typed before or during it', async t => {
  let remote = active;
  const f = await computer(t, { pauseState: () => remote });
  await f.run('start-boundary');
  await f.run('recall');
  await f.write(row('before-pause', now()));
  remote = { ...active, paused: true, generation: 1 };
  await f.run('capture');
  await appendFile(f.transcript, row('during-pause', now()));
  await f.run('recall'); await f.run('capture');
  remote = { ...active, generation: 1 };
  await f.run('capture');
  assert.deepEqual(ids(f), []);
  await appendFile(f.transcript, row('after-resume', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), ['after-resume']);
});

test('a website pause that no hook saw is still noticed at the first save', async t => {
  let remote = active;
  const f = await computer(t, { pauseState: () => remote });
  await f.run('start-boundary');
  await f.write(row('typed-while-paused', now()));
  remote = { ...active, generation: 1 }; // Paused and resumed with no hook in between.
  await f.run('capture');
  assert.deepEqual(ids(f), []);
});

test('a start while the website is paused grants nothing, also when it is the first use', async t => {
  let remote = { ...active, paused: true, generation: 3 };
  const f = await harness(t, { portable: true, pauseState: () => remote });
  await f.run('start-boundary');
  await missing(f.state()); await missing(readFile(seenPath(f)));
  await f.write(row('typed-while-paused', now()));
  remote = { ...remote, paused: false }; // A resume keeps the generation.
  await f.run('capture');
  assert.deepEqual(ids(f), []);
});

test('a pause seen only by an earlier session is not carried into a new start', async t => {
  let remote = active;
  const f = await computer(t, { pauseState: () => remote });
  remote = { ...active, paused: true, generation: 1 };
  await f.run('start-boundary'); // The last generation seen active is still 0.
  await f.write(row('typed-while-paused', now()));
  remote = { ...active, generation: 1 };
  await f.run('capture');
  assert.deepEqual(ids(f), []);
});

test('a local pause and resume before the first save sends nothing typed before or during it', async t => {
  const f = await computer(t);
  await f.run('start-boundary');
  await f.write(row('before-pause', now()));
  await setPaused(f.dataDir, true);
  await f.run('capture');
  await appendFile(f.transcript, row('during-pause', now()));
  await setPaused(f.dataDir, false);
  await f.run('capture');
  assert.deepEqual(ids(f), []);
  await appendFile(f.transcript, row('after-resume', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), ['after-resume']);
});

test('a start while paused locally grants nothing', async t => {
  const f = await computer(t);
  await setPaused(f.dataDir, true);
  await f.run('start-boundary');
  await missing(f.state());
});

test('the first turn of one account is never sent to another account', async t => {
  const f = await computer(t);
  await f.run('start-boundary');
  await f.write(row('typed-under-first-account', now()));
  await runWith(f, 'capture', otherAccount);
  assert.deepEqual(ids(f), []);
  await appendFile(f.transcript, row('typed-under-second-account', now()));
  await runWith(f, 'capture', otherAccount);
  assert.deepEqual(ids(f), ['typed-under-second-account']);
});

test('a first save that failed half way is not finished by another account', async t => {
  let down = true;
  const f = await computer(t, { fail: () => down });
  await f.run('start-boundary');
  await f.write(row('typed-under-first-account', now()));
  await f.run('capture');
  assert.equal(typeof (await f.state()).pendingEnd, 'number', 'the window is frozen');
  down = false; f.captures.length = 0;
  await runWith(f, 'capture', otherAccount);
  assert.deepEqual(ids(f), []);
});

test('the pause generation last seen belongs to one account', async t => {
  const f = await computer(t);
  const before = reads(f);
  await runWith(f, 'start-boundary', otherAccount);
  assert.equal(reads(f), before + 1, 'another account is asked for');
  await f.write(row('first-user', now()));
  await runWith(f, 'capture', otherAccount);
  assert.deepEqual(ids(f), ['first-user']);
});

for (const [name, environment] of [
  ['automatic memory is off', { CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' }],
  ['capture is off for the session', { CAIRN_MEMORY_CAPTURE: 'off' }],
  ['there is no token', { CLAUDE_PLUGIN_OPTION_API_TOKEN: undefined }],
]) test(`no start is left while ${name}`, async t => {
  const f = await computer(t);
  const env = { ...environment };
  if (env.CLAUDE_PLUGIN_OPTION_API_TOKEN === undefined && 'CLAUDE_PLUGIN_OPTION_API_TOKEN' in env)
    env.CLAUDE_PLUGIN_OPTION_API_TOKEN = '';
  await runWith(f, 'start-boundary', env).catch(error => {
    // A missing token prints its own notice; only the state matters here.
    if (env.CLAUDE_PLUGIN_OPTION_API_TOKEN !== '' || error.code !== 'ERR_ASSERTION') throw error;
  });
  await missing(f.state());
  await f.write(row('typed-while-off', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), []);
});

for (const [name, damage] of [
  ['another account', { hostedAccount: 'f'.repeat(64) }], ['no account', { hostedAccount: undefined }],
  ['no pause generation', { startHostedGeneration: undefined }], ['a lower pause generation', { startHostedGeneration: -1 }],
  ['a text pause generation', { startHostedGeneration: '0' }], ['no local generation', { startGeneration: undefined }],
  ['another local generation', { startGeneration: '11111111-1111-4111-8111-111111111111' }],
]) test(`a start with ${name} grants nothing`, async t => {
  const f = await computer(t);
  await f.run('start-boundary');
  await writeFile(f.statePath, JSON.stringify({ ...await f.state(), ...damage }));
  await f.write(row('first-user', now()));
  await f.run('capture');
  assert.deepEqual(ids(f), []);
});

test('an unreachable website leaves the very first start unknown and costs less than its budget', async t => {
  const f = await harness(t, { portable: true, holdPause: () => new Promise(() => {}) });
  const { wallMs } = await f.run('start-boundary');
  assert.ok(wallMs < 1500, `start took ${wallMs.toFixed(0)} ms`);
  await missing(f.state());
});

test('Linux and macOS keep their own start rule', async t => {
  const f = await harness(t);
  await f.run('recall', { session_id: 'synthetic-observer' });
  await f.run('start-boundary', { source: 'fork' });
  const state = await f.state();
  assert.equal(state.startPending, true);
  assert.equal(Object.hasOwn(state, 'startHostedGeneration'), false);
  assert.equal(Object.hasOwn(state, 'hostedAccount'), false);
  await missing(readFile(seenPath(f)));
});
