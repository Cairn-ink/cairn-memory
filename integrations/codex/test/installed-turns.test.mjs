// Turns that were lost although nothing said so. A Stop hook writes how far its
// worker may read, and Codex ends the hook after one second: when the hook cannot
// write in that time, the worker does it. And Codex can run a program that Cairn is
// still checking: its first turn has a boundary all the same, and the worker waits
// for the check.
// These tests run the installed hook as Codex does: under a native-looking
// program that ends it after its second. Every clock of the hook runs four times
// slower, so that a busy test computer does not decide the result. What needs no
// disk that stands still runs in this process, with an even slower clock.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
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
import { finishedQualification, markFailedCheck, noFailedCheck, recordQualificationAttempt, writePromptRecall } from '../installed-state.mjs';
import { currentHost, runInstalled } from '../installed.mjs';
import { FORMAT } from '../parser.mjs';
import { binaryIdentity, canonical, KNOWN_FORMATS } from '../qualification.mjs';
import { withSourceReadObserver } from '../source.mjs';
import { seenSource } from '../worker.mjs';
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
  return { codex, parent, clock, stall, runtime: await copyRuntime(runtime) };
}

async function installation(t, { codex, parent, clock, stall: stallDisk, runtime }, { checked = true, prompted = true } = {}) {
  const ws = createTestWorkspace(t, { prefix: 'codex-slow-disk-' }), { path } = ws;
  const home = join(path, 'home'), directory = join(home, 'codex/cairn'), root = join(home, 'codex/cairn-standalone');
  for (const name of [root, join(directory, 'qualification')]) await mkdir(name, { recursive: true, mode: 0o700 });

  const captured = [], held = [], remote = { paused: false, generation: 0, enforced: true };
  let hold = '';
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const name = request.url.split('/').at(-1);
    assert.ok(['capture', 'pause-state'].includes(name), request.url);
    if (name === 'capture') captured.push(body);
    const reply = () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(name === 'capture' ? { duplicate: false, memoryCount: 1 } : remote));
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
  const host = async () => ({ binaryPath: codex, identity: await binaryIdentity(codex), kind: 'cli' });
  // The check of the Codex program that is there now. The program of these tests cannot pass
  // the real check, so they start it and give its result themselves.
  const qualification = async end => join(directory, 'qualification', (await host()).identity + end);
  const checking = async () => writeFile(await qualification('.pending'), '', { mode: 0o600 });
  const check = async (status = 'qualified') => {
    if (status !== 'no result') await put(await qualification('.json'), { identity: (await host()).identity, version, status,
      policy: createHash('sha256').update(canonical(KNOWN_FORMATS)).digest('hex'), fingerprint: KNOWN_FORMATS[0] });
    if (status !== 'qualified') await markFailedCheck(config, await host());
    await rm(await qualification('.pending'), { force: true });
  };
  // A check that was killed leaves its marker. Ten minutes later the screen says that memory is
  // paused, and the next hook starts another check.
  const givenUp = async () => {
    await utimes(await qualification('.pending'), new Date(), new Date(Date.now() - 600000));
    const { pendingNotice } = await currentHost(config, { detect: host, launch: async () => {} });
    assert.equal(pendingNotice, true);
  };
  if (checked) await check(); else await checking();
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
  // The installed program in this process.
  const run = (event, content, options) => runInstalled(config, event, Readable.from([Buffer.from(JSON.stringify(content))]),
    { signal: AbortSignal.timeout(60000), detectHost: host, ...options });
  // A Stop hook that has no time left for its own write, but goes on. Returns what its worker was given.
  async function lateStop(extra) {
    const start = Date.now(), began = performance.now(), { now } = performance, date = Date.now, { setTimeout } = globalThis;
    const clocks = [t.mock.method(Date, 'now', () => start + (date() - start) / 50),
      t.mock.method(performance, 'now', () => began + (now.call(performance) - began) / 50),
      t.mock.method(globalThis, 'setTimeout', (work, ms, ...rest) => setTimeout(work, ms * 50, ...rest))];
    const launched = [];
    try {
      assert.equal(await run('Stop', { ...input('Stop'), ...extra }, { slowAt: performance.now(),
        launch: async (_config, _installed, content) => { launched.push(JSON.parse(content)); } }), '{}');
    } finally { for (const clock of clocks) clock.mock.restore(); }
    assert.equal(launched.length, 1);
    return launched[0];
  }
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
  if (prompted) {
    await hook('UserPromptSubmit');
    assert.equal((await readCursor(cursor)).offset, (await stat(rollout)).size);
  }
  const place = () => readFile(cursor, 'utf8').catch(error => { assert.equal(error.code, 'ENOENT'); });
  return { root, config, installed, put, host, check, checking, givenUp, workers, remote, rollout, cursor, place, input, run, lateStop, hook, say, captured, idle, holding,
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

  await t.test('a slow hook goes on with its own write and starts one worker', { timeout: 60000 }, async t => {
    const f = await installation(t, shared);
    await f.say('ONCE');
    const control = await readControlState(f.root), { size, file } = await seenSource(f.rollout);
    const { parser, ...handoff } = await f.lateStop();
    assert.deepEqual(handoff, { client: 'codex', sessionId: session, path: f.rollout, cwd: f.input('Stop').cwd,
      generation: control.generation, byteEnd: size, endIntent: false, release: file, host: await f.host() });
    assert.equal((await readCursor(f.cursor)).pending.end, size);
    // Only a hook can move the conversation to another file.
    const other = f.rollout + '.other';
    await copyFile(f.rollout, other);
    await f.lateStop({ transcript_path: other });
    assert.equal((await readCursor(f.cursor)).file, (await seenSource(other)).file);
    assert.equal(f.captured.length, 0);
  });

  await t.test('a late worker reads nothing after Cairn was turned off', { timeout: 60000 }, async t => {
    const f = await installation(t, shared);
    await f.say('KEPT');
    const handoff = await f.lateStop(), before = await f.place();
    await f.put(f.config, { ...f.installed, enabled: false });
    await f.run('worker', handoff);
    assert.equal(f.captured.length, 0);
    assert.equal(await f.place(), before);
    // Nothing else had changed.
    await f.put(f.config, f.installed);
    await f.run('worker', handoff);
    assert.equal(f.sent('KEPT_ANSWER'), 1);
  });

  await t.test('a late worker releases nothing of a file that its hook did not see', { timeout: 60000 }, async t => {
    const f = await installation(t, shared), start = await readFile(f.rollout);
    await f.say('LONG'.repeat(100));
    const handoff = await f.lateStop();
    await writeFile(f.rollout + '.next', start, { mode: 0o600 });
    await rename(f.rollout + '.next', f.rollout);
    await f.lateStop();
    await f.say('UNSEEN');
    await f.run('worker', handoff);
    assert.equal(f.captured.length, 0);
  });

  await t.test('the first turn of a program that is being checked is saved', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { checked: false });
    await f.say('FIRST');
    // The turn ends before the check does. Its worker waits.
    await f.hook('Stop');
    await delay(500);
    assert.deepEqual([f.workers().length, f.captured.length], [1, 0]);
    await f.check();
    await until(() => f.sent('FIRST_ANSWER'), 'the first turn');
    await f.idle();
    await f.hook('UserPromptSubmit');
    await f.say('SECOND');
    await f.hook('Stop');
    await until(() => f.sent('SECOND_ANSWER'), 'the second turn');
    await f.idle();
    for (const word of ['FIRST_QUESTION', 'FIRST_ANSWER', 'SECOND_QUESTION']) assert.equal(f.sent(word), 1);
  });

  await t.test('a first turn whose end was missed is saved with the next turn', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { checked: false });
    await f.say('FIRST');
    await f.check();
    // The conversation is resumed.
    await f.hook('SessionStart');
    await f.hook('UserPromptSubmit');
    await f.say('SECOND');
    await f.hook('Stop');
    await until(() => f.sent('SECOND_ANSWER'), 'both turns');
    await f.idle();
    for (const word of ['FIRST_QUESTION', 'FIRST_ANSWER', 'SECOND_QUESTION']) assert.equal(f.sent(word), 1);
  });

  for (const [name, stop, start] of [
    ['a check that fails', f => f.check('changed'), () => utimes(shared.codex, new Date(), new Date())],
    ['a check without a result', f => f.check('no result'), () => {}],
    ['a check that was given up', f => f.givenUp(), () => {}],
    ['a pause', f => setPaused(f.root, true), f => setPaused(f.root, false)],
    ['a pause on the website', f => { f.remote.paused = true; f.remote.generation = 1; }, f => { f.remote.paused = false; }],
    ['turning Cairn off', f => f.put(f.config, { ...f.installed, enabled: false }),
      async f => { await rotateAutomaticBoundary(f.root); await f.put(f.config, f.installed); }],
  ]) await t.test(`after ${name} during the first check, the turn of that time is not sent`, { timeout: 90000 }, async t => {
    const f = await installation(t, shared, { checked: false });
    await f.say('WAITING');
    await f.hook('Stop');
    await stop(f);
    await f.say('STOPPED');
    await start(f);
    // Codex may have updated itself: this is the check of the program that is there now.
    await f.check();
    await f.idle();
    for (const word of ['RESUMED', 'AGAIN']) {
      await f.hook('UserPromptSubmit');
      await f.say(word);
      await f.hook('Stop');
      await f.idle();
    }
    assert.deepEqual(['WAITING', 'STOPPED', 'RESUMED_QUESTION', 'RESUMED_ANSWER', 'AGAIN_ANSWER'].map(f.sent), [0, 0, 1, 1, 1]);
  });

  await t.test('before the check has passed, a hook reads nothing of the conversation', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { checked: false, prompted: false }), launched = [];
    const readsOf = async work => {
      const reads = [];
      await withSourceReadObserver(({ start, end }) => reads.push([start, end]), work);
      return reads;
    };
    await f.say('PRIVATE');
    const { size, file } = await seenSource(f.rollout);
    // The boundary looks at the last byte: is the last line complete?
    assert.deepEqual(await readsOf(() => f.run('UserPromptSubmit', f.input('UserPromptSubmit'))), [[size - 1, size]]);
    assert.equal((await readCursor(f.cursor)).observedEnd, size);
    assert.deepEqual(await readsOf(() => f.run('Stop', f.input('Stop'), { slowAt: performance.now() + 60000,
      launch: async (_config, _installed, content) => { launched.push(JSON.parse(content)); } })), []);
    const [{ generation, ...handoff }] = launched;
    assert.equal(generation, (await readControlState(f.root)).generation);
    assert.deepEqual(handoff, { client: 'codex', parser: FORMAT, sessionId: session, path: f.rollout, cwd: f.input('Stop').cwd,
      byteEnd: size, endIntent: false, release: file, host: await f.host() });
  });

  await t.test('a worker that waits for the check reads nothing after Cairn was turned off', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { checked: false }), launched = [], reads = [], { setTimeout } = globalThis;
    await f.say('WAITING');
    await f.run('Stop', f.input('Stop'), { slowAt: performance.now() + 60000,
      launch: async (_config, _installed, content) => { launched.push(JSON.parse(content)); } });
    const before = await f.place();
    let looks = 0;
    t.mock.method(globalThis, 'setTimeout', (work, ms, ...rest) => { looks += ms === 100; return setTimeout(work, ms, ...rest); });
    const worker = withSourceReadObserver(read => reads.push(read), () => f.run('worker', launched[0]));
    await until(() => looks > 1, 'the worker to wait');
    await f.put(f.config, { ...f.installed, enabled: false });
    await f.check();
    await worker;
    assert.deepEqual([reads, f.captured.length, await f.place()], [[], 0, before]);
  });

  await t.test('a worker waits only while the check is running, and not for ever', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { checked: false, prompted: false }), began = performance.now();
    assert.equal((await finishedQualification(f.config, await f.host(), { waitMs: 300 })).status, 'pending');
    assert.ok(performance.now() - began >= 300);
    // Without another limit it is 30 seconds.
    const host = await f.host(), start = performance.now();
    let passed = 0, ended = false;
    const clock = t.mock.method(performance, 'now', () => start + passed);
    const waiting = finishedQualification(f.config, host).finally(() => { ended = true; });
    passed = 29999;
    await delay(500);
    assert.equal(ended, false);
    passed = 30000;
    assert.equal((await waiting).status, 'pending');
    clock.mock.restore();
    await f.check('no result');
    const again = performance.now();
    assert.equal((await finishedQualification(f.config, await f.host(), { waitMs: 60000 })).status, 'pending');
    assert.ok(performance.now() - again < 30000);
  });

  await t.test('only a check that did not pass is kept', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { prompted: false }), history = join(dirname(f.config), 'codex-qualification-attempt.json');
    await f.run('qualify', await f.host());
    await assert.rejects(stat(history), { code: 'ENOENT' });
    assert.equal(await noFailedCheck(f.config, await f.host()), true);
    await rm(join(dirname(f.config), 'qualification', (await f.host()).identity + '.json'));
    await f.run('qualify', await f.host());
    assert.equal(JSON.parse(await readFile(history)).identity, (await f.host()).identity);
    assert.equal(await noFailedCheck(f.config, await f.host()), false);
  });

  await t.test('a program that is being checked does nothing for an exec run or after a failed check', { timeout: 60000 }, async t => {
    const f = await installation(t, shared, { checked: false, prompted: false });
    await f.put(f.config, { ...f.installed, captureExec: false });
    const turn = async options => {
      const launched = [];
      await f.run('UserPromptSubmit', f.input('UserPromptSubmit'), options);
      await f.run('Stop', f.input('Stop'), { ...options, slowAt: performance.now() + 60000, launch: async () => { launched.push(1); } });
      return [await f.place(), launched.length];
    };
    assert.deepEqual(await turn({ detectHost: async () => ({ ...await f.host(), execSession: true }) }), [undefined, 0]);
    // The screen says from now on that memory is paused.
    await f.check('no result');
    await f.checking();
    assert.deepEqual(await turn(), [undefined, 0]);
  });
});
