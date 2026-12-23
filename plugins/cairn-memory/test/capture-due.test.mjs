// A turn that could not be saved is made up later, and nothing else is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { dueSaves, markDue, missedSaves, noteMissed, settleDue } from '../lib/capture-due.mjs';
import { setPaused } from '../lib/control-state.mjs';
import { captureCursorPath } from '../lib/capture-cursor.mjs';
import { row } from './capture-window-harness.mjs';

const plugin = process.env.CAIRN_CAPTURE_TEST_HOOK ? dirname(dirname(process.env.CAIRN_CAPTURE_TEST_HOOK)) :
  fileURLToPath(new URL('../', import.meta.url));
const preload = fileURLToPath(new URL('./fixtures/pause-native-preload.mjs', import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const now = () => new Date().toISOString();

async function computer(t, { portable = false } = {}) {
  const workspace = createTestWorkspace(t, { prefix: 'capture-due-' });
  const dataDir = join(workspace.path, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  // "refusing" fails only the saves; "offline" fails every request.
  const f = { workspace, dataDir, plugin, saved: [], server: 'up',
    website: { paused: false, generation: 0, enforced: true } };
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    response.setHeader('content-type', 'application/json');
    if (f.server === 'offline' || (f.server === 'refusing' && request.url === '/api/memory/capture')) {
      response.writeHead(503); response.end('{}'); return;
    }
    if (request.url === '/api/memory/pause-state') { response.end(JSON.stringify(f.website)); return; }
    if (request.url === '/api/memory/recall') { response.end('{"memories":[]}'); return; }
    if (request.url === '/api/memory/capture') {
      const body = JSON.parse(text);
      f.saved.push({ session: body.session_id, texts: body.messages.map(message => message.id),
        project: body.project_id, event: body.event_id, account: request.headers.authorization.split('-').at(-1) });
    }
    response.end(JSON.stringify({ duplicate: false, memoryCount: 0 }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  f.env = { PATH: process.env.PATH, HOME: workspace.path, CLAUDE_PLUGIN_DATA: dataDir,
    CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'true', CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token-one',
    CLAUDE_PLUGIN_OPTION_TELEMETRY: 'false' };
  f.texts = () => f.saved.flatMap(save => save.texts);
  // One hook process. `input` false leaves the pipe open, as a stuck host would.
  f.hook = async (script, args, input, env = {}) => {
    const child = spawn(process.execPath, [...(portable ? ['--import', preload] : []),
      join(f.plugin, 'scripts', script), ...args], { env: { ...f.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    child.stdin.on('error', () => {});
    if (input !== false) child.stdin.end(JSON.stringify(input));
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0, stderr); assert.equal(stderr, '');
    return stdout;
  };
  f.conversation = async (id, project = 'one', cwd = `/synthetic/${project}`) => {
    const directory = join(workspace.path, 'projects', project), transcript = join(directory, `${id}.jsonl`);
    const event = { session_id: id, transcript_path: transcript, cwd };
    await mkdir(directory, { recursive: true });
    return { id, transcript, event,
      start: async env => {
        await f.hook('hook.mjs', ['start-boundary'], { ...event, source: 'startup' }, env);
        await f.hook('hook.mjs', ['start'], { ...event, source: 'startup' }, env);
      },
      type: text => appendFile(transcript, row(text, now(), { cwd })),
      // What the launcher's background worker does at the end of a turn.
      save: async env => f.hook('hook.mjs', ['capture-detached'],
        { ...event, capture_generation: await f.generation() }, env),
      state: async () => JSON.parse(await readFile(captureCursorPath(dataDir, id), 'utf8')),
    };
  };
  f.generation = async () => readFile(join(dataDir, 'control.json'), 'utf8')
    .then(text => JSON.parse(text).generation, () => 'initial');
  f.due = async () => (await dueSaves(dataDir)).length;
  // Moves the time of every owed save back.
  f.age = async ms => { for (const name of await readdir(join(dataDir, 'capture-due'))) {
    const at = (Date.now() - ms) / 1000; await utimes(join(dataDir, 'capture-due', name), at, at);
  } };
  f.status = env => f.hook('hook.mjs', ['status'], {}, env);
  return f;
}
// Its last turn failed to save, and then it was closed.
async function owing(f, id = 'synthetic-first', { project, server = 'refusing' } = {}) {
  const conversation = await f.conversation(id, project);
  if (server === 'refusing') f.server = server;
  await conversation.start();
  await conversation.type(`${id}-turn`);
  f.server = server;
  await conversation.save();
  f.server = 'up';
  return conversation;
}

for (const portable of [false, true]) {
  const on = portable ? 'Windows' : 'Linux and macOS';

  for (const server of ['refusing', 'offline']) test(`${on}: the next conversation in the project makes up a turn that failed (${server})`, async t => {
    const f = await computer(t, { portable });
    const first = await owing(f, undefined, { server });
    assert.equal(await f.due(), 1);
    assert.doesNotMatch(await f.status(), /still to be saved/, 'it could still be on its way');
    await f.age(3 * 60 * 1000);
    assert.match(await f.status(), /conversations with a turn still to be saved: 1 \(saved by their next turn/);
    assert.deepEqual(f.texts(), []);
    await (await f.conversation('synthetic-second')).start();
    assert.deepEqual(f.texts(), ['synthetic-first-turn']);
    assert.equal(await f.due(), 0);
    assert.doesNotMatch(await f.status(), /still to be saved/);
    // Each turn once: neither another start nor the conversation itself repeats it.
    await (await f.conversation('synthetic-third')).start();
    await first.type('synthetic-first-later-turn');
    await first.save();
    assert.deepEqual(f.texts(), ['synthetic-first-turn', 'synthetic-first-later-turn']);
    assert.equal(new Set(f.saved.map(save => save.project)).size, 1, 'the same project');
  });

  test(`${on}: a made-up turn keeps the project of its own folder`, async t => {
    const f = await computer(t, { portable });
    const first = await owing(f);
    // Claude Code keeps /synthetic/one and /synthetic-one in the same directory.
    const other = await f.conversation('synthetic-second', 'one', '/synthetic-one');
    await other.start();
    await other.type('synthetic-second-turn');
    await other.save();
    await first.type('synthetic-first-later-turn');
    await first.save();
    assert.deepEqual(f.texts(), ['synthetic-first-turn', 'synthetic-second-turn', 'synthetic-first-later-turn']);
    const [madeUp, others, later] = f.saved.map(save => save.project);
    assert.equal(madeUp, later);
    assert.notEqual(madeUp, others);
  });

  test(`${on}: what was typed after the failed turn is never part of it`, async t => {
    const f = await computer(t, { portable });
    const first = await owing(f);
    await first.type('typed-while-capture-was-off');
    await (await f.conversation('synthetic-second')).start();
    await (await f.conversation('synthetic-third')).start();
    assert.deepEqual(f.texts(), ['synthetic-first-turn']);
    assert.equal(await f.due(), 0);
  });

  test(`${on}: the next turn finishes the failed one and itself`, async t => {
    const f = await computer(t, { portable });
    const first = await owing(f);
    await first.type('synthetic-second-turn');
    await first.save();
    assert.deepEqual(f.saved.map(save => save.texts), [['synthetic-first-turn'], ['synthetic-second-turn']]);
    assert.equal(await f.due(), 0);
  });

  test(`${on}: nothing from before a pause is made up after it`, async t => {
    const f = await computer(t, { portable });
    await owing(f);
    await setPaused(f.dataDir, true);
    await (await f.conversation('synthetic-second')).start();
    await setPaused(f.dataDir, false);
    await (await f.conversation('synthetic-third')).start();
    assert.deepEqual(f.texts(), []);
    assert.equal(await f.due(), 0);
  });

  for (const seen of [false, true]) test(`${on}: nor after a pause on the website${seen ? '' : ' that no hook saw'}`, async t => {
    const f = await computer(t, { portable });
    await owing(f);
    f.website = { ...f.website, paused: true, generation: 1 };
    if (seen) await (await f.conversation('synthetic-second')).start();
    f.website = { ...f.website, paused: false };
    await (await f.conversation('synthetic-third')).start();
    assert.deepEqual(f.texts(), []);
    assert.equal(await f.due(), 0);
  });

  test(`${on}: another account never gets the turn`, async t => {
    const f = await computer(t, { portable });
    await owing(f);
    await (await f.conversation('synthetic-second')).start({ CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token-two' });
    assert.deepEqual(f.texts(), []);
    assert.equal(await f.due(), 0);
    await (await f.conversation('synthetic-third')).start();
    assert.deepEqual(f.texts(), []);
  });
}

test('Windows: a first turn without a recorded start is not made up from the first byte', async t => {
  const f = await computer(t, { portable: true });
  const first = await f.conversation('synthetic-first');
  await first.type('nobody-saw-this-start');
  f.server = 'offline';
  await first.save();
  f.server = 'up';
  assert.equal(await f.due(), 1);
  await (await f.conversation('synthetic-second')).start();
  assert.deepEqual(f.texts(), []);
  assert.equal(await f.due(), 0);
  await assert.rejects(first.state(), { code: 'ENOENT' }, 'making up leaves no position behind');
});

test('a turn owed in another project waits for that project', async t => {
  const f = await computer(t);
  await owing(f, 'synthetic-elsewhere', { project: 'two' });
  await (await f.conversation('synthetic-second')).start();
  assert.deepEqual(f.texts(), []);
  assert.equal(await f.due(), 1);
  await (await f.conversation('synthetic-third', 'two')).start();
  assert.deepEqual(f.texts(), ['synthetic-elsewhere-turn']);
});

test('nothing is made up while saving is off, and turning it off drops what is owed', async t => {
  const f = await computer(t);
  await owing(f);
  await (await f.conversation('synthetic-second')).start({ CAIRN_MEMORY_CAPTURE: 'off' });
  assert.deepEqual(f.texts(), []);
  assert.equal(await f.due(), 1, 'one conversation without saving keeps the others');
  await (await f.conversation('synthetic-third')).start({ CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false',
    CLAUDE_PLUGIN_OPTION_API_TOKEN: '' });
  assert.equal(await f.due(), 0);
  await (await f.conversation('synthetic-fourth')).start();
  assert.deepEqual(f.texts(), []);
});

test('one start makes up at most five conversations, newest first', async t => {
  const f = await computer(t);
  for (let number = 1; number <= 7; number += 1) {
    await owing(f, `synthetic-${number}`);
    for (const name of await readdir(join(f.dataDir, 'capture-due'))) {
      const at = (Date.now() - 1000 * (7 - number)) / 1000, path = join(f.dataDir, 'capture-due', name);
      if (!(f.dated ??= new Set()).has(name)) { f.dated.add(name); await utimes(path, at, at); }
    }
  }
  assert.equal(await f.due(), 7);
  await (await f.conversation('synthetic-next')).start();
  assert.deepEqual(f.texts(), [7, 6, 5, 4, 3].map(number => `synthetic-${number}-turn`));
  assert.equal(await f.due(), 2);
  await (await f.conversation('synthetic-last')).start();
  assert.equal(await f.due(), 0);
});

test('a save whose worker never ran is made up too', async t => {
  const f = await computer(t);
  const first = await f.conversation('synthetic-first');
  await first.start();
  await first.type('synthetic-first-turn');
  // The worker ends at once, as when the computer shuts down.
  f.plugin = join(f.workspace.path, 'plugin');
  for (const directory of ['lib', 'scripts']) await cp(join(plugin, directory), join(f.plugin, directory), { recursive: true });
  await writeFile(join(f.plugin, 'scripts/hook.mjs'), 'process.exit(0);\n');
  await f.hook('launch-capture.mjs', [], { ...first.event, hook_event_name: 'Stop' });
  f.plugin = plugin;
  assert.equal(await f.due(), 1);
  await (await f.conversation('synthetic-second')).start();
  assert.deepEqual(f.texts(), ['synthetic-first-turn']);
});

test('the launcher and its worker leave nothing owed after a normal turn', async t => {
  const f = await computer(t);
  const first = await f.conversation('synthetic-first');
  await first.start();
  await first.type('synthetic-first-turn');
  await f.hook('launch-capture.mjs', [], { ...first.event, hook_event_name: 'Stop' });
  for (let tries = 0; tries < 200 && (f.saved.length === 0 || await f.due() > 0); tries += 1)
    await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(f.texts(), ['synthetic-first-turn']);
  assert.equal(await f.due(), 0);
});

test('a save that never started is counted, and the host waits long enough for the launcher', { timeout: 15_000 }, async t => {
  const f = await computer(t);
  const before = performance.now();
  await f.hook('launch-capture.mjs', [], false);
  const waited = performance.now() - before;
  assert.equal(await missedSaves(f.dataDir), 1);
  assert.match(await f.status(), /saves that could not start in the last 7 days: 1/);
  const { hooks } = JSON.parse(await readFile(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));
  for (const name of ['Stop', 'PreCompact']) {
    const [entry] = hooks[name][0].hooks;
    assert.equal(entry.async, undefined, `${name}: claude -p stops hooks that are still running in the background`);
    assert.ok(entry.timeout * 1000 > waited + 1000, `${name}: ${entry.timeout} s for ${waited.toFixed(0)} ms`);
  }
  assert.deepEqual(f.saved, []);
});

test('the records hold no text, path or session id, and foreign names are left alone', async t => {
  const f = await computer(t);
  const first = await owing(f);
  const folder = join(f.dataDir, 'capture-due'), [name] = await readdir(folder);
  assert.match(name, /^[a-f0-9]{32}\.\d+\.[a-f0-9]{32}$/u);
  assert.equal(name.includes(first.id), false);
  await mkdir(join(folder, 'somebody-elses'));
  await writeFile(join(folder, 'a-file'), 'kept');
  await (await f.conversation('synthetic-second')).start();
  assert.deepEqual((await readdir(folder)).sort(), ['a-file', 'somebody-elses']);
  assert.deepEqual(f.texts(), ['synthetic-first-turn']);
});

test('records end after their days, and a relative data folder gets none', async t => {
  const workspace = createTestWorkspace(t, { prefix: 'capture-due-unit-' });
  const root = join(workspace.path, 'data'), transcript_path = join(workspace.path, 'transcript.jsonl');
  await writeFile(transcript_path, row('text', now()));
  const event = { session_id: 'synthetic', transcript_path }, authority = 'a'.repeat(32);
  const size = await markDue(root, event, authority);
  await appendFile(transcript_path, row('more', now()));
  const larger = await markDue(root, event, authority);
  const [due] = await dueSaves(root);
  assert.equal(due.end, larger, 'the latest record of a conversation counts');
  await settleDue(root, due.session, size);
  assert.equal((await dueSaves(root)).length, 1, 'only what was reached is settled');
  assert.equal((await dueSaves(root, Date.now() + 31 * DAY)).length, 0);
  assert.deepEqual(await readdir(join(root, 'capture-due')), []);
  await noteMissed(root); await noteMissed(root);
  assert.equal(await missedSaves(root), 2);
  assert.equal(await missedSaves(root, Date.now() + 8 * DAY), 0);
  assert.deepEqual(await readdir(join(root, 'capture-missed')), []);
  const directory = process.cwd();
  process.chdir(workspace.path);
  try {
    for (const relative of ['', undefined, 'relative']) { await markDue(relative, event, authority); await noteMissed(relative); }
  } finally { process.chdir(directory); }
  assert.deepEqual((await readdir(dirname(transcript_path))).sort(), ['data', 'transcript.jsonl']);
});
