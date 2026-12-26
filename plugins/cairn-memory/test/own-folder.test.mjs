import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as nodeTest } from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { completePairing, initializePairing } from '../lib/pairing.mjs';

// An account whose new folders and files its group can write (umask 0002), the usual setting on
// Ubuntu: Claude Code makes the plugin's data folder 0775 there. Windows has no such permissions.
const test = (name, run) => nodeTest(name, { skip: process.platform === 'win32' && 'no POSIX permissions' }, run);
const hook = fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url));
const at = '2026-11-05T20:00:00.000Z';
const memory = {
  id: '12345678-1234-4234-8234-000000000001', content: 'The synthetic kettle is in the blue cabinet.', kind: 'fact',
  scope: 'personal', projectId: null, origin: 'explicit', confidence: 0.87, createdAt: at, updatedAt: at,
  receipts: [{ client: 'claude-code', sessionId: 's', eventId: 'e', role: 'user', excerpt: 'Synthetic excerpt.', createdAt: at }],
};
const mode = async (path) => (await lstat(path)).mode & 0o777;

async function account(t, { folder = 0o775, preload, parts = ['data', 'cairn-memory'], options = {}, variables = {} } = {}) {
  const workspace = createTestWorkspace(t, { prefix: 'own-folder-' });
  const parent = join(workspace.path, parts[0]), data = join(parent, parts[1]), transcript = join(workspace.path, 'transcript.jsonl');
  await mkdir(data, { recursive: true });
  await chmod(parent, 0o775); await chmod(data, folder);
  const saved = [], asked = [], every = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    every.push(request.url);
    if (request.url.endsWith('/capture')) saved.push(...JSON.parse(text).messages.map((message) => message.content));
    if (request.url.endsWith('/recall')) asked.push(JSON.parse(text).query);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url.endsWith('/pause-state') ? { paused: false, generation: 0, enforced: true }
      : request.url.endsWith('/recall') ? { memories: [memory] } : { duplicate: false, memoryCount: 1 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  let turns = 0, lines = '';
  const run = async (action, input, args = []) => {
    // Hooks get the plugin's options. A control that Claude runs with Bash gets none, only the path.
    const child = spawn('/bin/sh', ['-c', 'umask 0002; exec "$@"', 'sh', process.execPath,
      ...(preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []), hook, action, ...args], {
      env: { PATH: process.env.PATH, HOME: workspace.path, ...variables, ...(input ? { CLAUDE_PLUGIN_DATA: data,
        CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`, CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token',
        CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'true', CLAUDE_PLUGIN_OPTION_TELEMETRY: 'false', ...options } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.resume();
    child.stdin.end(input ? JSON.stringify({ session_id: 'synthetic-session', transcript_path: transcript, cwd: workspace.path, ...input }) : '');
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    return { code, stdout };
  };
  const control = (action) => run(action, undefined, ['--plugin-data', data]);
  async function start() {
    await run('start-boundary', { hook_event_name: 'SessionStart', source: 'startup' });
    await run('start', { hook_event_name: 'SessionStart', source: 'startup' });
  }
  // One turn as Claude Code has it: the prompt hook, both lines in the file, the Stop hook.
  async function turn(words, meanwhile = async () => {}) {
    const prompt_id = `prompt-${++turns}`, answer = `Answer to ${words}`;
    const recall = await run('recall', { hook_event_name: 'UserPromptSubmit', prompt: words, prompt_id });
    for (const role of ['user', 'assistant']) lines += JSON.stringify({ type: role, uuid: `${role}-${turns}`, timestamp: new Date().toISOString(),
      promptId: prompt_id, message: { role, content: role === 'user' ? words : [{ type: 'text', text: answer }] } }) + '\n';
    await writeFile(transcript, lines);
    await meanwhile();
    await run('capture', { hook_event_name: 'Stop', prompt_id, last_assistant_message: answer });
    return { brought: recall.stdout.includes(memory.content), saved: saved.includes(words) };
  }
  return { parent, data, saved, asked, every, control, start, turn };
}
// What status says. The path is written for a shell, and an account's name can hold a quote.
const quote = (path) => `'${path.replaceAll("'", "'\\''")}'`, NOT = 'Cairn automatic memory: NOT saving and not looking up memories';
const yet = `${NOT} yet, because other accounts on this computer can change its folder. Cairn changes that itself with your next ` +
  'message in Claude Code. If you still see this after that';
const open = (data) => `${yet}: 1. run /cairn-memory:pause  2. in a terminal, run: chmod go-w ${quote(data)}  ` +
  '3. run /cairn-memory:resume so that Cairn saves again';
const paused = (data) => `${yet}, in a terminal, run: chmod go-w ${quote(data)}  It is also paused`;
const foreign = (data) => `${NOT}, because its folder holds a link, or something that another account on this computer put there. ` +
  `To begin with an empty folder: 1. close Claude Code everywhere  2. in a terminal, run: mv ${quote(data)} ${quote(`${data}.old`)}  ` +
  '3. start Claude Code and, before anything else, run /cairn-memory:pause, because moving the folder also removes what Cairn knows about ' +
  'your pauses  4. run /cairn-memory:resume when Cairn should save again';
const OFF = '; automatic memory is off (turn on Automatic memory in the plugin settings, then restart Claude Code)';
const works = { brought: true, saved: true }, nothing = { brought: false, saved: false };

test('where the group can write new folders, memories come and turns are saved, also around a pause', async (t) => {
  const f = await account(t);
  await f.start();
  assert.deepEqual(await f.turn('The first synthetic turn'), works);
  assert.equal(await mode(f.data), 0o755);
  assert.equal(await mode(f.parent), 0o775, 'nothing outside the plugin\'s own folder is changed');
  assert.match((await f.control('status')).stdout, /^Cairn automatic memory: active;/u);

  assert.equal((await f.control('pause')).code, 0);
  assert.deepEqual(await f.turn('Said during the synthetic pause'), nothing);
  assert.match((await f.control('status')).stdout, /^Cairn automatic memory: paused;/u);
  assert.equal((await f.control('resume')).code, 0);
  await f.turn('The turn after the synthetic pause');
  assert.deepEqual(await f.turn('The last synthetic turn'), works);
  assert.ok(!f.saved.some((text) => text.includes('during')));

  // What the plugin made itself is private, whatever the account's setting is.
  let files = 0;
  for (const entry of await readdir(f.data, { recursive: true, withFileTypes: true })) {
    files += 1;
    assert.equal(await mode(join(entry.parentPath ?? entry.path, entry.name)) & 0o077, 0, `${entry.name} is private`);
  }
  assert.ok(files > 3);
});

test('what was said while nothing could be saved is not saved afterwards', async (t) => {
  const f = await account(t), hindrance = join(f.data, 'link');
  await symlink('/nowhere', hindrance); // The folder stays refused, as it was before this repair.
  await f.start();
  assert.deepEqual(await f.turn('Said before the synthetic update'), nothing);
  assert.deepEqual(await f.turn('Also said before the synthetic update'), nothing);
  await unlink(hindrance);
  await f.turn('The first turn after the synthetic update');
  assert.deepEqual(await f.turn('The second turn after the synthetic update'), works);
  assert.deepEqual(f.saved.filter((text) => text.includes('before')), []);
});

test('only the permission to write is taken away, and a private folder stays as it is', async (t) => {
  for (const [before, after] of [[0o770, 0o750], [0o777, 0o755], [0o722, 0o700], [0o700, 0o700], [0o755, 0o755], [0o750, 0o750]]) {
    const f = await account(t, { folder: before });
    await f.start();
    assert.equal(await mode(f.data), after, `${before.toString(8)} becomes ${after.toString(8)}`);
  }
});

const planted = {
  'a link': (f, outside) => symlink(outside, join(f.data, 'sessions')),
  'a file of another account': (f) => writeFile(join(f.data, 'planted'), '{}', { mode: 0o600 }),
};
// Files of another account cannot be made without a second account: this one looks like one.
const anotherOwner = `import fsp from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
  const { lstat } = fsp; fsp.lstat = async (path, ...rest) => { const info = await lstat(path, ...rest);
    if (String(path).endsWith('planted')) info.uid += 1; return info; }; syncBuiltinESMExports();`;
for (const [name, put] of Object.entries(planted)) test(`a folder with ${name} in it stays refused, and status says so`, async (t) => {
  const f = await account(t, { preload: anotherOwner });
  const outside = join(f.parent, 'outside.json');
  await writeFile(outside, '{}', { mode: 0o600 });
  await put(f, outside);
  await f.start();
  assert.deepEqual(await f.turn('A synthetic turn'), nothing);
  assert.equal(await mode(f.data), 0o775);
  assert.deepEqual(f.every.filter((url) => /capture|recall/u.test(url)), []);
  assert.equal((await f.control('status')).stdout, `${foreign(f.data)}.\n`);
});

test('a folder of another account is left alone', async (t) => {
  const f = await account(t, { preload: 'const { getuid } = process; process.getuid = () => getuid() + 1;' });
  await f.start();
  assert.deepEqual(await f.turn('A synthetic turn'), nothing);
  assert.equal(await mode(f.data), 0o775);
});

test('before the first conversation there is no folder, and status says what it always said', async (t) => {
  const f = await account(t);
  await rmdir(f.data);
  assert.match((await f.control('status')).stdout, /^Cairn automatic memory: active;/u);
});

test('a link in place of the folder is not followed', async (t) => {
  const f = await account(t), shared = join(f.parent, 'shared');
  await rename(f.data, shared); await symlink(shared, f.data);
  await f.start();
  assert.deepEqual(await f.turn('A synthetic turn'), nothing);
  assert.equal(await mode(shared), 0o775);
});

test('the controls do not change the folder', async (t) => {
  const f = await account(t);
  assert.equal((await f.control('status')).stdout, `${open(f.data)}.\n`);
  assert.equal((await f.control('pause')).code, 0);
  assert.equal((await f.control('status')).stdout, `${paused(f.data)}.\n`);
  assert.equal((await f.control('resume')).code, 0);
  assert.equal((await f.control('status')).stdout, `${open(f.data)}.\n`);
  assert.equal(await mode(f.data), 0o775);
});

test('a file that goes away while status looks is not taken for something of another account', async (t) => {
  const f = await account(t, { preload: `import fsp from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
const { readdir } = fsp;
fsp.readdir = async (...given) => { const names = await readdir(...given); return typeof names[0] === 'object' ? names : [...names, 'gone.lock']; };
syncBuiltinESMExports();
` });
  assert.equal((await f.control('status')).stdout, `${open(f.data)}.
`);
});

test('the path in the commands can hold a quote and a space', async (t) => {
  const f = await account(t, { parts: ["it's data", "cairn's memory"] });
  assert.equal((await f.control('status')).stdout, `${open(f.data)}.\n`);
  await symlink('/nowhere', join(f.data, 'link'));
  const { stdout } = await f.control('status');
  assert.equal(stdout, `${foreign(f.data)}.\n`);
  execFileSync('/bin/sh', ['-c', / run: (mv .*?) {2}3\. /u.exec(stdout)[1]]);
  assert.deepEqual((await readdir(f.parent)).sort(), ["cairn's memory.old"]);
});

test('status also says that saving is off for this session', async (t) => {
  const f = await account(t, { variables: { CAIRN_MEMORY_CAPTURE: 'off' } });
  const off = '; capture is off for this session (CAIRN_MEMORY_CAPTURE=off).\n';
  assert.equal((await f.control('status')).stdout, `${open(f.data)}${off}`);
  assert.equal((await f.control('pause')).code, 0);
  assert.equal((await f.control('status')).stdout, `${paused(f.data)}${off}`);
  await symlink('/nowhere', join(f.data, 'link'));
  assert.equal((await f.control('status')).stdout, `${foreign(f.data)}${off.trim()} It is also paused.\n`);
});

test('while automatic memory is off, status names that and not the folder', async (t) => {
  const options = { CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' };
  const f = await account(t, { options });
  await f.start();
  assert.deepEqual(await f.turn('Said while automatic memory is off'), nothing);
  assert.equal(await mode(f.data), 0o775);
  const { stdout } = await f.control('status');
  assert.ok(stdout.endsWith(`${OFF}.\n`) && !stdout.includes('folder'), stdout);
  options.CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY = 'true';
  await f.start();
  await f.turn('The first turn with automatic memory');
  assert.deepEqual(await f.turn('The second turn with automatic memory'), works);
  assert.deepEqual(f.saved.filter((text) => text.includes('is off')), []);
});

// The steps that status gives, for somebody who paused before: nothing typed during the pause may be sent.
async function pausedBefore(t) {
  const f = await account(t);
  await f.start();
  assert.deepEqual(await f.turn('Before the synthetic pause'), works);
  await f.control('pause');
  await f.turn('Typed during the synthetic pause');
  await f.control('resume');
  await f.turn('The first turn after the synthetic pause');
  await chmod(f.data, 0o775);
  return f;
}
// Another program has the number in a lock that was left over, so the plugin cannot change the folder.
const leftOver = (f) => writeFile(join(f.data, 'own-folder.lock'),
  JSON.stringify({ pid: process.pid, token: '22222222-2222-4222-8222-222222222222' }), { mode: 0o600 });
const typed = (f) => f.saved.filter((text) => text.includes('during'));

test('an empty folder in its place, in the order that status gives, sends nothing typed during an earlier pause', async (t) => {
  const f = await pausedBefore(t);
  await symlink('/nowhere', join(f.data, 'link'));
  assert.equal((await f.control('status')).stdout, `${foreign(f.data)}.\n`);
  await rename(f.data, `${f.data}.old`);
  await f.start();
  assert.equal((await f.turn('The turn that pauses', () => f.control('pause'))).saved, false);
  assert.equal((await f.turn('The turn that resumes', () => f.control('resume'))).saved, false);
  await f.turn('The first turn after the synthetic move');
  assert.deepEqual(await f.turn('The second turn after the synthetic move'), works);
  assert.deepEqual(typed(f), []);
});

test('chmod by hand, in the order that status gives, sends nothing from before', async (t) => {
  const f = await account(t);
  await leftOver(f);
  await f.start();
  assert.deepEqual(await f.turn('Said before the synthetic repair'), nothing);
  const { stdout } = await f.control('status');
  assert.equal(stdout, `${open(f.data)}.\n`);
  assert.equal((await f.control('pause')).code, 0);
  assert.equal((await f.control('status')).stdout, `${paused(f.data)}.\n`);
  execFileSync('/bin/sh', ['-c', / run: (chmod .*?) {2}3\. /u.exec(stdout)[1]]);
  assert.equal(await mode(f.data), 0o755);
  assert.equal((await f.control('resume')).code, 0);
  await f.start();
  await f.turn('The first turn after the synthetic repair');
  assert.deepEqual(await f.turn('The second turn after the synthetic repair'), works);
  assert.deepEqual(f.saved.filter((text) => text.includes('before')), []);
});

test('chmod by hand while paused, as status gives it: Cairn stays paused, and nothing from before is sent', async (t) => {
  const f = await account(t);
  await leftOver(f);
  await f.start();
  await f.turn('Said before the synthetic repair');
  assert.equal((await f.control('pause')).code, 0);
  const { stdout } = await f.control('status');
  assert.equal(stdout, `${paused(f.data)}.\n`);
  execFileSync('/bin/sh', ['-c', / run: (chmod .*?) {2}It is /u.exec(stdout)[1]]);
  assert.equal(await mode(f.data), 0o755);
  await f.start();
  assert.deepEqual(await f.turn('Typed while paused, before resume'), nothing);
  assert.match((await f.control('status')).stdout, /paused/u);
  assert.deepEqual(f.saved, []);
  assert.equal((await f.control('resume')).code, 0);
  await f.turn('The first turn after the synthetic repair');
  assert.deepEqual(await f.turn('The second turn after the synthetic repair'), works);
  assert.deepEqual(f.saved.filter((text) => text.includes('before')), []);
});

// Claude Code runs both start hooks at once, and stops a hook that takes too long.
test('hooks that run at the same time: the first turn has memories and is saved', async (t) => {
  for (let round = 0; round < 5; round += 1) {
    const f = await account(t);
    await Promise.all([f.start(), f.turn('The first synthetic turn')].map(async (work, index) => {
      const result = await work;
      if (index) assert.deepEqual(result, works, `round ${round}`);
    }));
    assert.equal(await mode(f.data), 0o755);
  }
});

const mark = '33333333-3333-4333-8333-333333333333';
for (const [name, after] of [['before the folder was changed', 0o775], ['after the folder was changed', 0o755]]) {
  test(`a hook that was stopped ${name}: the next one finishes, with memories, and nothing from before is sent`, async (t) => {
    const f = await account(t), hindrance = join(f.data, 'link');
    await symlink('/nowhere', hindrance);
    await f.start();
    await f.turn('Said before the synthetic repair');
    await unlink(hindrance);
    await writeFile(join(f.data, 'hosted-pause-rotation.json'), mark, { mode: 0o600 });
    await chmod(f.data, after);
    assert.equal((await f.turn('The first turn after the synthetic repair')).brought, true);
    assert.deepEqual(await f.turn('The second turn after the synthetic repair'), works);
    assert.deepEqual(f.saved.filter((text) => text.includes('before')), []);
  });
}

test('an empty mark, as a power cut can leave it, does not stop Cairn for good', async (t) => {
  const f = await account(t);
  await writeFile(join(f.data, 'hosted-pause-rotation.json'), '', { mode: 0o600 });
  await f.start();
  await f.turn('The first synthetic turn');
  assert.deepEqual(await f.turn('The second synthetic turn'), works);
});

test('what another account puts there while a hook waits is not accepted', async (t) => {
  const f = await account(t, { preload: anotherOwner }), lock = join(f.data, 'own-folder.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, token: '22222222-2222-4222-8222-222222222222' }), { mode: 0o600 });
  const started = f.start();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await writeFile(join(f.data, 'planted'), '{}', { mode: 0o600 });
  await unlink(lock);
  await started;
  assert.equal(await mode(f.data), 0o775);
  assert.deepEqual(await f.turn('A synthetic turn'), nothing);
});

test('what another account puts there at the last moment is found, and the folder stays refused', async (t) => {
  // The other account is as fast as can be: its file is there as soon as the permission is gone.
  const f = await account(t, { preload: `${anotherOwner} import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
    const file = await fsp.open(process.execPath), handle = Object.getPrototypeOf(file), { chmod } = handle; await file.close();
    handle.chmod = async function (mode) { await chmod.call(this, mode);
      if (mode === 0o755) writeFileSync(join(process.env.CLAUDE_PLUGIN_DATA, 'planted'), '{}', { mode: 0o600 }); };` });
  await f.start();
  assert.ok((await readdir(f.data)).includes('planted'));
  assert.equal(await mode(f.data), 0o775);
  assert.deepEqual(await f.turn('A synthetic turn'), nothing);
});

test('a folder of another account is left alone, also when everything in it is ours', async (t) => {
  const f = await account(t, { preload: `import fsp from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
    const { getuid } = process, { lstat } = fsp; process.getuid = () => getuid() + 1;
    fsp.lstat = async (...args) => { const info = await lstat(...args); info.uid += 1; return info; }; syncBuiltinESMExports();` });
  await f.start();
  assert.equal(await mode(f.data), 0o775);
});

test('setgid stays, as with chmod go-w', async (t) => {
  const f = await account(t, { folder: 0o2775 });
  await f.start();
  assert.equal((await lstat(f.data)).mode & 0o7777, 0o2755);
});

test('a folder that Claude Code and Codex share is left alone', async (t) => {
  const options = {}, f = await account(t, { folder: 0o700, options }), home = join(f.parent, '..');
  await chmod(home, 0o700); await chmod(f.parent, 0o755);
  const consent = { claude: true, codex: true };
  const setup = { home, temporary: home, env: { HOME: home, CLAUDE_PLUGIN_DATA: f.data }, hostsStopped: true, consent,
    standardClaudeOrigin: true, claudeProfileRoot: f.data, root: f.data };
  options.CLAUDE_PLUGIN_OPTION_PAIRING_RECORD = (await initializePairing(setup)).pairingRecord;
  await completePairing({ ...setup, configured: consent });
  await f.start();
  assert.deepEqual(await f.turn('A synthetic turn in shared memory'), works);
  await chmod(f.data, 0o775);
  await f.start();
  assert.equal(await mode(f.data), 0o775);
  assert.deepEqual(await f.turn('A synthetic turn in an open folder'), nothing);
});
