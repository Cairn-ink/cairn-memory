// Turns that were lost although nothing said so. A Stop hook writes how far its
// worker may read, and Codex ends the hook after one second: when the hook cannot
// write in that time, the worker does it. And Codex can run a program that Cairn is
// still checking: its first turn has a boundary all the same.
// These tests run the installed hook as Codex does: under a native-looking
// program that ends it after its second. Every clock of the hook runs four times
// slower, so that a busy test computer does not decide the result.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { copyRuntime } from '../../../packages/setup/lib/codex-runtime.mjs';
import { policyPath, rotateAutomaticBoundary } from '../../client/automatic-policy.mjs';
import { readControlState, setPaused } from '../../client/control-state.mjs';
import { resolveClient } from '../../client/pairing.mjs';
import { hostedTargetId } from '../../client/transport-hosted.mjs';
import { cursorPath, readCursor } from '../cursor.mjs';
import { writePromptRecall } from '../installed-state.mjs';
import { runInstalled } from '../installed.mjs';
import { binaryIdentity, canonical, KNOWN_FORMATS } from '../qualification.mjs';
import { header, item, jsonl, session } from './helpers.mjs';

const version = '0.160.1';
const until = async (ready, what) => {
  for (const end = performance.now() + 30000; performance.now() < end; await delay(25)) {
    const value = await ready();
    if (value) return value;
  }
  assert.fail('Still waiting for ' + what);
};

// The programs, once for all tests of this file.
async function programs(t) {
  const { path } = createTestWorkspace(t, { prefix: 'codex-slow-disk-programs-' });
  // A private native-shaped ancestor takes the production way to find the running Codex.
  const codex = join(path, 'codex'), runtime = join(path, 'cairn');
  await copyFile(process.execPath, codex);
  await chmod(codex, 0o700);
  await mkdir(runtime, { mode: 0o700 });
  const clock = join(path, 'clock.mjs'), stall = join(path, 'stall.mjs'), stalled = join(path, 'stalled'), parent = join(path, 'parent.mjs');
  await writeFile(clock, `const start = Date.now(), { now } = performance, date = Date.now, { uptime } = process, { setTimeout } = globalThis;
performance.now = () => now.call(performance) / 4;
Date.now = () => start + (date() - start) / 4;
process.uptime = () => uptime.call(process) / 4;
globalThis.setTimeout = (work, ms, ...rest) => setTimeout(work, ms * 4, ...rest);\n`);
  // Every sync of a stalled hook waits in the thread pool, as on a disk that does not answer.
  execFileSync('mkfifo', [stalled]);
  await writeFile(stall, `import { open } from 'node:fs/promises';
const file = await open(${JSON.stringify(stall)}), prototype = Object.getPrototypeOf(file);
await file.close();
prototype.sync = async function () { await open(${JSON.stringify(stalled)}); };\n`);
  await writeFile(parent, `import { spawn } from 'node:child_process';
const [input, ...args] = process.argv.slice(2);
const hook = spawn('env', ['-u', 'CAIRN_MCP_TOKEN', process.env.TEST_NODE, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
const timer = process.env.TEST_LIMIT && setTimeout(() => hook.kill('SIGKILL'), 4000);
hook.stdout.pipe(process.stdout);
hook.stdin.end(input);
hook.on('close', () => clearTimeout(timer));\n`);
  return { codex, parent, clock, stall, identity: await binaryIdentity(codex), runtime: await copyRuntime(runtime) };
}

async function installation(t, { codex, parent, clock, stall: stallDisk, identity, runtime }, { checked = true } = {}) {
  const ws = createTestWorkspace(t, { prefix: 'codex-slow-disk-' }), { path } = ws;
  const home = join(path, 'home'), directory = join(home, 'codex/cairn'), root = join(home, 'codex/cairn-standalone');
  for (const name of [root, join(directory, 'qualification')]) await mkdir(name, { recursive: true, mode: 0o700 });

  const captured = [], held = [];
  let hold = '';
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const name = request.url.split('/').at(-1);
    assert.ok(['capture', 'pause-state'].includes(name), request.url);
    if (name === 'capture') captured.push(body);
    const reply = () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(name === 'capture' ? { duplicate: false, memoryCount: 1 } : { paused: false, generation: 0, enforced: true }));
    };
    if (hold === name) held.push(reply); else reply();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`, config = join(directory, 'installation.json');
  const put = (name, value) => writeFile(name, JSON.stringify(value), { mode: 0o600 });
  const installed = { version: 1, enabled: true, hostVersion: version, codex, node: process.execPath, home, root,
    pairingRecord: null, usesClaude: false, endpoint, runtime, dailyCap: 100, captureExec: true };
  await put(config, installed);
  await put(join(directory, 'credential.json'), { version: 1, endpoint, token: 'synthetic-token' });
  // The result of the check of this Codex program.
  const check = () => put(join(directory, 'qualification', identity + '.json'), { identity, version, status: 'qualified',
    policy: createHash('sha256').update(canonical(KNOWN_FORMATS)).digest('hex'), fingerprint: KNOWN_FORMATS[0] });
  if (checked) await check();
  await writePromptRecall(config, false);
  assert.equal((await resolveClient({ client: 'codex', home, root, usesClaude: false, isolatedCodex: true,
    initialize: true, env: { HOME: home } })).enabled, true);
  await mkdir(join(root, 'automatic-policy'), { mode: 0o700 });
  await put(policyPath(root, endpoint), { version: 1, concurrency: 2, dailyCap: 100 });

  // Workers and checks are detached. A test ends when the last one of this installation has ended.
  const workers = () => readdirSync('/proc').filter(pid => /^\d+$/u.test(pid)).filter(pid => {
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      return args.includes(config) && ['worker', 'qualify'].some(name => args.includes(name));
    } catch { return false; }
  });
  const idle = () => until(() => !workers().length, 'the workers');
  // The server keeps its answers to one kind of request until the work is done.
  const holding = async (name, work) => {
    hold = name;
    try { return await work(() => until(() => held.length, 'a request')); } finally {
      hold = '';
      for (const reply of held.splice(0)) reply();
    }
  };
  ws.defer(async () => {
    await idle();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const rollout = join(path, 'rollout.jsonl'), cursor = cursorPath(root, hostedTargetId({ endpoint }), session);
  await writeFile(rollout, header({ source: 'cli', originator: 'codex_cli', cli_version: version }), { mode: 0o600 });
  const input = event => ({ hook_event_name: event, session_id: session, cwd: path, transcript_path: rollout, prompt: 'Synthetic prompt' });
  async function hook(event, { stall = false } = {}) {
    const child = spawn(codex, [parent, JSON.stringify(input(event)), '--import', clock, ...(stall ? ['--import', stallDisk] : []),
      join(runtime, 'integrations/codex/entry.mjs'), config, event],
    { env: { HOME: home, CODEX_HOME: join(home, 'codex'), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8',
      TEST_NODE: process.execPath, ...(stall ? { TEST_LIMIT: '1' } : {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    assert.equal(await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve)), 0);
    assert.equal(errors, '');
    return output;
  }
  let number = 0;
  const say = async (word, between = '') => appendFile(rollout,
    item(word + '_QUESTION', ++number) + between + item(word + '_ANSWER', ++number, 'assistant'));
  // The time of the first prompt is the boundary of a new conversation.
  await hook('UserPromptSubmit');
  assert.equal((await readCursor(cursor)).offset, (await stat(rollout)).size);
  const place = () => readFile(cursor, 'utf8').catch(error => { assert.equal(error.code, 'ENOENT'); });
  return { root, config, installed, put, check, rollout, cursor, place, input, hook, say, captured, idle, holding, identity, codex,
    sent: word => captured.filter(body => body.includes(word)).length,
    // The worker asks for the pause state first. The answer waits until the test has done its part.
    async during(work) {
      const before = await holding('pause-state', async asked => {
        assert.equal(await hook('Stop', { stall: true }), '{}');
        await asked();
        const names = await readdir(join(root, 'codex-cursors')), before = await place();
        assert.ok(names.some(name => name.includes('.json.tmp-')), 'The hook did not stop in the middle of its write');
        await work();
        return before;
      });
      await idle();
      return before;
    } };
}
test('turns of an installed Codex', { skip: process.platform !== 'linux', timeout: 400000 }, async t => {
  const shared = await programs(t);

  await t.test('a turn is saved when the disk stands still during the hook', { timeout: 60000 }, async t => {
    const f = await installation(t, shared);
    // The worker reads 1.2 MB of tool output in two parts.
    await f.say('FIRST', jsonl({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(60_000) } }).repeat(20));
    const end = (await stat(f.rollout)).size;
    // What comes after the hook belongs to the next hook.
    await f.during(() => f.say('LATER'));
    assert.equal(f.captured.length, 2);
    for (const word of ['FIRST_QUESTION', 'FIRST_ANSWER']) assert.equal(f.sent(word), 1);
    assert.equal(f.sent('LATER'), 0);
    const cursor = await readCursor(f.cursor);
    assert.deepEqual([cursor.offset, cursor.observedEnd, cursor.pending], [end, end, null]);
    await f.hook('Stop');
    await until(() => f.sent('LATER_ANSWER'), 'the next turn');
    await f.idle();
    assert.deepEqual([f.captured.length, f.sent('FIRST_QUESTION'), f.sent('FIRST_ANSWER')], [3, 1, 1]);
  });

  for (const [name, off, on] of [
    ['pause', f => setPaused(f.root, true), f => setPaused(f.root, false)],
    ['a pause that has ended', async f => { await setPaused(f.root, true); await setPaused(f.root, false); }, () => {}],
    // As "disable" does, and setup after it.
    ['turning Cairn off', async f => { await f.put(f.config, { ...f.installed, enabled: false }); await rotateAutomaticBoundary(f.root); },
      f => f.put(f.config, f.installed)],
  ]) await t.test(`${name} while the disk stands still sends nothing of the turn, also not later`, { timeout: 60000 }, async t => {
    const f = await installation(t, shared);
    await f.say('STOPPED');
    const before = await f.during(() => off(f));
    assert.equal(f.captured.length, 0);
    assert.equal(await f.place(), before);
    await on(f);
    await f.hook('UserPromptSubmit');
    await f.say('RESUMED');
    await f.hook('Stop');
    await until(() => f.sent('RESUMED_ANSWER'), 'the turn after it');
    await f.idle();
    assert.equal(f.sent('STOPPED'), 0);
  });

  await t.test('a turn that ends while the turn before it is being sent is saved too', { timeout: 60000 }, async t => {
    const f = await installation(t, shared);
    await f.say('BEFORE');
    await f.holding('capture', async asked => {
      await f.hook('Stop');
      await asked();
      await f.say('AFTER');
      assert.equal(await f.hook('Stop'), '{}');
      assert.equal((await readCursor(f.cursor)).observedEnd < (await stat(f.rollout)).size, true);
      // This belongs to no hook yet.
      await f.say('LATER');
    });
    await until(() => f.sent('AFTER_ANSWER'), 'the second turn');
    await f.idle();
    assert.deepEqual([f.captured.length, f.sent('BEFORE'), f.sent('AFTER'), f.sent('LATER')], [2, 1, 1, 0]);
  });

  for (const [name, damage, left] of [
    ['an unreadable', f => writeFile(f.cursor, '{"version":2,'), '{"version":2,'],
    ['a missing', f => rm(f.cursor), undefined],
  ]) await t.test(`${name} place in the conversation is not read as its beginning`, { timeout: 60000 }, async t => {
    const f = await installation(t, shared);
    await f.say('UNKNOWN');
    await f.during(() => damage(f));
    assert.equal(f.captured.length, 0);
    assert.equal(await f.place(), left);
  });

  await t.test('the first turn of a program that is being checked is saved', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { checked: false });
    // The program of this test cannot pass the real check. Its result is written here.
    await f.idle();
    await f.say('FIRST');
    // The check has not ended when the first turn ends: the turn waits for the next one.
    await f.hook('Stop');
    await f.idle();
    assert.equal(f.captured.length, 0);
    await f.check();
    await f.hook('UserPromptSubmit');
    await f.say('SECOND');
    await f.hook('Stop');
    await until(() => f.sent('SECOND_ANSWER'), 'both turns');
    await f.idle();
    for (const word of ['FIRST_QUESTION', 'FIRST_ANSWER', 'SECOND_QUESTION']) assert.equal(f.sent(word), 1);
  });

  await t.test('a slow hook and its late hand-over start one worker', { timeout: 60000 }, async t => {
    const f = await installation(t, shared), launched = [];
    await f.say('ONCE');
    const control = await readControlState(f.root), host = { binaryPath: f.codex, identity: f.identity, kind: 'cli' };
    assert.equal(await runInstalled(f.config, 'Stop', Readable.from([Buffer.from(JSON.stringify(f.input('Stop')))]), {
      signal: AbortSignal.timeout(20000), detectHost: async () => host, slowAt: performance.now(),
      launch: async (_config, _installed, content) => { launched.push(JSON.parse(content)); } }), '{}');
    // The hook goes on until its process ends. It must not start a second worker.
    await until(async () => (await readCursor(f.cursor)).pending, 'the write of the slow hook');
    await delay(200);
    assert.equal(launched.length, 1);
    const { release, ...handoff } = launched[0];
    assert.equal(release, true);
    assert.deepEqual(handoff, { client: 'codex', parser: handoff.parser, sessionId: session, path: f.rollout,
      cwd: f.input('Stop').cwd, generation: control.generation, byteEnd: (await stat(f.rollout)).size, endIntent: false, host });
  });
});
