// Codex on Windows from the packed installer to what is saved: real setup, real Codex, a stand-in model and a stand-in memory service.
// Usage: node run.mjs <packed installer.tgz> <earlier installer.tgz> <folder of npm's codex.cmd> <the package's codex.exe> <python>
// No account, no key, synthetic words only. The home is a folder in the person's own folder, with the letters that names can have.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as standIn from './servers.mjs';
const [tgz, earlier, bin, native, python] = process.argv.slice(2), here = dirname(fileURLToPath(import.meta.url)), sleep = ms => new Promise(done => setTimeout(done, ms));
const root = join(realpathSync.native(homedir()), `e2e ${Date.now()} 王 O'Brien`), home = process.env.PROBE_REAL_HOME ? realpathSync.native(homedir()) : join(root, 'home'), codexHome = join(home, '.codex'), work = join(root, 'work 工作'), config = join(codexHome, 'config.toml'), local = join(home, 'AppData/Local'), temp = join(local, 'Temp');
for (const path of [codexHome, work, temp, join(home, 'AppData/Roaming')]) mkdirSync(path, { recursive: true });
const system = process.env.SystemRoot, system32 = join(system, 'System32');
for (const [name, file] of [['new', tgz], ['old', earlier]]) { const to = join(root, name); mkdirSync(to); copyFileSync(file, join(to, 'x.tgz')); if (spawnSync(join(system32, 'tar.exe'), ['-xzf', 'x.tgz'], { cwd: to }).status !== 0) throw new Error('does not unpack: ' + name); }
const memory = join(root, 'new/package/bin/memory.mjs'), before = join(root, 'old/package/bin/memory.mjs');
// With PROBE_REAL_HOME, Codex and Cairn live in the real home of the account that runs this, whose name has the letters.
if (process.env.PROBE_REAL_HOME) console.log(`ACCOUNT home ${JSON.stringify(home.split('\\').pop())}, letters ${[...home].filter(letter => letter > '~').length}, spaces ${home.split(' ').length - 1}, quotes ${home.split("'").length - 1}`);
const model = await standIn.model(), service = await standIn.cairn();
const keep = ['SystemRoot', 'windir', 'COMSPEC', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PSModulePath', 'OS'];
const env = { ...Object.fromEntries(keep.filter(name => process.env[name]).map(name => [name, process.env[name]])), USERPROFILE: home, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: local, TEMP: temp, TMP: temp, CODEX_HOME: codexHome,
  PATH: [bin, dirname(process.execPath), system32, system, join(system32, 'WindowsPowerShell/v1.0'), ...(process.env.PROBE_SHELL === '5' ? [] : [join(process.env.ProgramFiles, 'PowerShell/7')])].join(';') };
// With PROBE_GATE nothing gets out: whatever asks for a way to the internet comes here, is written down and refused.
const outside = new Map();
if (process.env.PROBE_GATE) {
  const note = host => outside.set(host, (outside.get(host) ?? 0) + 1), gate = createServer((request, response) => { note(String(request.headers.host)); response.writeHead(403).end(); });
  gate.on('connect', (request, socket) => { note(request.url); socket.on('error', () => {}); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise(done => gate.listen(0, '127.0.0.1', done)); gate.unref(); const way = `http://127.0.0.1:${gate.address().port}`;
  Object.assign(env, { HTTPS_PROXY: way, HTTP_PROXY: way, ALL_PROXY: way, NO_PROXY: '127.0.0.1,localhost' });
}
const variants = [root, home].flatMap(path => [path, JSON.stringify(path).slice(1, -1), path.replaceAll('\\', '/')]), clean = text => variants.reduce((all, name) => all.replaceAll(name, '$ROOT'), String(text ?? '')).replace(/synthetic-token-[a-f0-9]+/gu, '$TOKEN');
writeFileSync(config, ['model = "synthetic-offline"', 'model_provider = "offline"', 'approval_policy = "never"', 'sandbox_mode = "read-only"', 'check_for_update_on_startup = false',
  '[model_providers.offline]', 'name = "Offline"', `base_url = "http://127.0.0.1:${model.port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
  '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', `[projects.${JSON.stringify(work)}]`, 'trust_level = "trusted"', ''].join('\n'));

const run = (file, args, { extra = {}, timeout = 420000, cwd = work } = {}) => new Promise(done => {
  const child = spawn(file, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); let text = '';
  for (const stream of [child.stdout, child.stderr]) { stream.setEncoding('utf8'); stream.on('data', part => { text += part; }); }
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  child.on('error', error => { text += error.code; }); child.on('close', code => { clearTimeout(timer); done({ code, text: clean(text) }); });
});
const term = (args, extra) => run(python, [join(here, 'term.py'), ...args], { extra: { ...extra, PYTHONUTF8: '1' } });
// CI: from 0.8.1 on, setup in a terminal waits up to 5 minutes for the first words to Claude Code, but not with this.
async function setup(program, args, { no, show = 1500 } = {}) {
  const began = Date.now(), { code, text } = await term(['answer', process.execPath, program, ...args, '--lang', 'en'], { CI: '1', ...(no ? { ANSWER_NO_TO: no } : {}) }), plain = text.replace(/\s+/gu, ' ');
  console.log(`\nRAN ${clean(args.join(' '))} | exit ${code} | ${Math.round((Date.now() - began) / 1000)} s\n   ${plain.slice(-show)}`);
  return { code, text: plain };
}

const hookTimes = [];
// What the editor extension does: one server for a conversation. It also tells how long each hook took.
async function server(work_) {
  const child = spawn(native, ['-c', 'features.code_mode_host=true', 'app-server', '--analytics-default-enabled'], { cwd: work, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...env, RUST_LOG: 'warn', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_vscode' } });
  const pending = new Map(), notes = [], exit = new Promise(done => child.once('close', done)); let next = 0, buffer = '';
  child.on('error', () => {}); child.stdout.setEncoding('utf8');
  child.stdout.on('data', part => { buffer += part; for (let n; (n = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(n + 1)) { const row = JSON.parse(buffer.slice(0, n)); if (pending.has(row.id)) { pending.get(row.id)(row); pending.delete(row.id); } else { notes.push(row);
    if (row.method === 'hook/completed') hookTimes.push([row.params.run?.eventName, row.params.run?.status, row.params.run?.durationMs]);
    if (row.method === 'hook/completed' && !process.env.PROBE_TIME) console.log(`   HOOK ${row.params.run?.eventName} ${row.params.run?.status} ${row.params.run?.durationMs} ms`); } } });
  const call = (method, params) => new Promise((done, fail) => { const id = ++next, timer = setTimeout(() => fail(new Error('no answer: ' + method)), 90000);
    pending.set(id, row => { clearTimeout(timer); row.error ? fail(new Error(method + ' ' + JSON.stringify(row.error))) : done(row.result); }); child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); });
  const wait = async (method, match) => { for (const end = Date.now() + 120000; Date.now() < end; await sleep(20)) { const i = notes.findIndex(note => note.method === method && match(note.params)); if (i >= 0) return notes.splice(i, 1)[0].params; } throw new Error('no notification: ' + method); };
  try { await call('initialize', { clientInfo: { name: 'VS Code', title: 'Codex Extension', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }); child.stdin.write('{"method":"initialized"}\n'); return await work_({ call, wait }); }
  finally { child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 8000).unref(); await exit; }
}
// A person approves the hooks once, in /hooks. This writes the same approval.
async function approve() {
  const base = readFileSync(config, 'utf8').replace(/\n\[hooks\.state\.[\s\S]*$/u, '\n'); writeFileSync(config, base);
  const hooks = await server(async api => (await api.call('hooks/list', { cwds: [work] })).data.flatMap(entry => entry.hooks));
  writeFileSync(config, base + hooks.map(hook => `\n[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = ${JSON.stringify(hook.currentHash)}\n`).join(''));
  return hooks.length;
}

const saved = word => service.saved.some(text => text.includes(word));
const under = (folder, match, found = []) => { for (const entry of existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : []) { const path = join(folder, entry.name); if (entry.isDirectory()) under(path, match, found); else if (match.test(entry.name)) found.push(path); } return found.sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs); };
// After a wrong case: which programs the hooks saw, and where saving stands. No text of a conversation.
function position() {
  const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; } }, own = under(join(codexHome, 'cairn'), /\.json$/u).filter(path => !/node_modules|[\\/]runtime[\\/]/u.test(path));
  return { files: own.slice(0, 25).map(path => path.slice(codexHome.length + 1)), seen: own.filter(path => /observed-/u.test(path)).map(read).map(({ binaryPath, kind, execSession, unclear }) => [kind, clean(binaryPath).slice(-60), execSession === true, unclear === true]),
    cursors: own.map(read).filter(row => /cursor/u.test(row.version)).slice(0, 3).map(({ offset, blockedReason, pending }) => ({ offset, blockedReason, pending: pending && { state: pending.state, attempts: pending.attempts } })),
    conversation: under(join(codexHome, 'sessions'), /^rollout-.*\.jsonl$/u).slice(0, 1).map(path => statSync(path).size), routes: [...new Set(service.routes)].slice(-12) };
}
let serial = 0, red = 0;
const word = () => 'lantern' + 'abcdefghijklmnopqrstuvwxyz'[serial % 26] + 'x'.repeat(1 + Math.floor(serial / 26)) + 'word' + String(++serial).padStart(3, '0');
async function check(label, expected, action) {
  let row; try { row = await action(); } catch (error) { row = { error: clean(error.stack).slice(0, 1600) }; }
  const words = row.words ?? []; for (const end = Date.now() + 30000; Date.now() < end && !words.filter((_, i) => expected?.[i] !== false).every(saved); await sleep(500)); await sleep(1500);
  const actual = words.map(saved), ok = !row.error && (expected === null || JSON.stringify(actual) === JSON.stringify(expected)); if (!ok) red += 1;
  console.log(`CASE ${ok ? expected === null ? 'note' : 'ok  ' : 'DIFF'} ${label} | wanted ${expected === null ? '-' : expected.map(Number).join('')} | saved ${actual.map(Number).join('')} ${row.note ?? ''}${row.error ? ' | ' + row.error : ''}`);
  if (!ok) console.log('   POSITION ' + JSON.stringify(position()).slice(0, 5000));
}
async function talk(count, options = [], { typed = false } = {}) {
  const words = Array.from({ length: count }, word), questions = words.map(value => `The synthetic lantern is ${value}, please exec nothing.`);
  const { code, text } = await term(['talk', JSON.stringify(questions), env.COMSPEC ?? join(system32, 'cmd.exe'), '/d', '/c', join(bin, 'codex.cmd'), ...options, ...(typed ? [] : [questions[0]])], typed ? { TALK_TYPED: '1' } : {});
  let told; try { told = JSON.parse(text.trim().split('\n').pop()); } catch { throw new Error('the terminal run ended early: ' + code + ' ' + text.slice(-600)); }
  if (told.answered !== count) throw new Error('not every question was answered: ' + JSON.stringify(told).slice(0, 1400));
  return { words, note: `(answers after ${told.seconds.join(', ')} s${told['hook lines'].length ? '; screen: ' + JSON.stringify(told['hook lines']).slice(0, 300) : ''})` };
}
async function single(options, command = 'exec') {
  const words = [word()], { code, text } = await run(native, [...options, command, '--skip-git-repo-check', `The synthetic lantern is ${words[0]}.`], { timeout: 180000 });
  if (code !== 0) throw new Error('codex exec ended with ' + code + ' ' + text.slice(-600)); return { words };
}
const editor = count => server(async api => {
  const { thread } = await api.call('thread/start', { cwd: work, approvalPolicy: 'never', sandbox: 'read-only', threadSource: 'user' }), words = Array.from({ length: count }, word);
  for (const value of words) { const { turn } = await api.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: `The synthetic lantern is ${value}.`, text_elements: [] }] }); await api.wait('turn/completed', params => params.turn.id === turn.id); await sleep(12000); }
  return { words };
});

// The service has a memory: the model gets it with the question, letter by letter, in both forms of the service, and it is not saved again as something that was said.
// Once the service has said that it knows the short form, that stays: the long one comes first, and once.
async function remembered(who, turns, forms = [['in the long form', false, 1], ['in the short form', true, 2]]) {
  for (const [form, short, count] of forms) {
    service.remember(true, short); const from = model.given.length, asked = service.routes.length;
    await check(`${who}, with a memory ${form}`, Array.from({ length: count }, () => true), () => turns(count));
    const got = model.given.slice(from), used = service.routes.slice(asked).some(route => route.endsWith('/context-read')), again = service.saved.some(text => text.includes('café'));
    const ok = got.filter(list => list.length).length >= count && got.flat().every(text => text === standIn.REMEMBERED) && used === short && !again; if (!ok) red += 1;
    console.log(`CASE ${ok ? 'ok  ' : 'DIFF'} ${who}: the model got the memory ${form} | requests ${got.length} | with it ${got.filter(list => list.length).length} | newer way ${used} | saved again ${again}${ok ? '' : ' | ' + JSON.stringify(got).slice(0, 600)}`);
  }
  service.remember(false);
}

const flags = ['setup', '--cloud', '--endpoint', service.url, '--no-browser', '--client', 'codex'];
await setup(before, flags); console.log('EARLIER hooks ' + await approve());
await check('set up by the released installer', [false], () => talk(1));
const first = await setup(memory, flags, { show: 2600 }); console.log(`SETUP exit ${first.code}, hooks ${await approve()}`);
if (first.code !== 0) { await setup(memory, [...flags, '--verbose'], { show: 6000 }); console.log('POSITION ' + JSON.stringify(position())); process.exit(1); }
// Another person of this computer, without administrator rights, tries to read what is private here.
if (process.env.PROBE_OTHER) {
  const target = under(join(codexHome, 'cairn'), /^credential\.json$/u)[0], said = spawnSync(join(system32, 'WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'other.ps1'), target, memory], { encoding: 'utf8', env: process.env, timeout: 240000 });
  console.log('OTHER ' + clean(said.stdout + said.stderr).replace(/\s+/gu, ' ').slice(0, 1500)); if (!/private: refused/u.test(said.stdout) || !/control: read/u.test(said.stdout)) red += 1;
}
if (existsSync(join(codexHome, 'hooks.json'))) console.log('COMMAND ' + clean(JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).hooks?.Stop?.[0]?.hooks?.[0]?.command));
await check('the very first conversation', null, () => talk(2));
if (process.env.PROBE_TIME) {
  // How long Codex waits for each hook, in this many turns of one conversation.
  const count = Number(process.env.PROBE_TIME); await sleep(10000); hookTimes.length = 0; await check(`${count} turns in the editor`, Array.from({ length: count }, () => true), () => editor(count));
  for (const event of new Set(hookTimes.map(([name]) => name))) { const all = hookTimes.filter(([name]) => name === event).map(([, , ms]) => ms).sort((a, b) => a - b), at = share => all[Math.min(all.length - 1, Math.ceil(all.length * share) - 1)];
    console.log(`TIME PowerShell ${process.env.PROBE_SHELL ?? '7'} ${event} ${[...new Set(hookTimes.filter(([name]) => name === event).map(([, state]) => state))].join('/')}: ${all.length} times, middle ${at(.5)} ms, 95 % within ${at(.95)} ms, longest ${at(1)} ms`); }
  // A service that takes a question and never answers: how long Codex waits then. The short form is learned again before each round.
  for (const [what, inShortForm, names] of [['nothing answers', false, ['pause-state', 'recall', 'context-read', 'capture']], ['only the search does not answer, long form', false, ['recall', 'context-read']], ['only the search does not answer, short form', true, ['recall', 'context-read']]]) {
    const all = [], asked = [];
    for (let round = 0; round < 4; round += 1) {
      for (const path of under(home, /^codex-short-recall\.json$/u)) rmSync(path);
      service.hush(); service.remember(false, inShortForm); if (inShortForm) await editor(1);
      service.hush(...names); hookTimes.length = 0; const from = service.routes.length; await check(`${what}, round ${round + 1}`, null, () => editor(1));
      all.push(...hookTimes.map(([name, state, ms]) => [name, state, ms])); asked.push(service.routes.slice(from).map(route => route.split('/').pop()).join(' '));
    }
    service.hush();
    for (const event of new Set(all.map(([name]) => name))) { const mine = all.filter(([name]) => name === event), times = mine.map(([, , ms]) => ms), ok = Math.max(...times) < 6000 && mine.every(([, state]) => state === 'completed'); if (!ok) red += 1;
      console.log(`TIME PowerShell ${process.env.PROBE_SHELL ?? '7'} ${what} | ${event} ${[...new Set(mine.map(([, state]) => state))].join('/')}: ${times.join(', ')} ms ${ok ? '' : 'WRONG'}`); }
    console.log(`TIME asked: ${[...new Set(asked)].join(' | ')}`);
  }
  console.log(`RESULT ${red} wrong`); spawnSync(join(system32, 'taskkill.exe'), ['/F', '/IM', 'codex.exe', '/FI', 'USERNAME eq ' + userInfo().username]); process.exit(red ? 1 : 0);
}
await check('terminal, two turns', [true, true], () => talk(2));
if (red) {
  const path = join(codexHome, 'hooks.json'), was = readFileSync(path, 'utf8'), value = JSON.parse(was);
  for (const groups of Object.values(value.hooks)) for (const { hooks } of groups) for (const hook of hooks) hook.command = hook.command.replace(/'(?:[^']|'')*entry\.mjs'/u, `'${join(here, 'debug-entry.mjs')}'`).replace('2>$null', `2>>'${join(codexHome, 'debug.err').replaceAll("'", "''")}'`);
  writeFileSync(path, JSON.stringify(value)); console.log('DEBUG hooks ' + await approve()); await check('one turn that writes down its steps', null, () => editor(1)); await sleep(5000);
  for (const name of ['debug.jsonl', 'debug.err']) if (existsSync(join(codexHome, name))) console.log(clean(readFileSync(join(codexHome, name), 'utf8')).split('\n').map(line => 'STEP ' + line.slice(0, 1200)).join('\n'));
  writeFileSync(path, was); await approve();
}
await check('terminal, first question typed', [true], () => talk(1, [], { typed: true }));
await check('the same conversation, opened again', [true], () => talk(1, ['resume', '--last'], { typed: true }));
await check('editor, two turns', [true, true], () => editor(2));
await remembered('terminal', count => talk(count)); await remembered('editor', count => editor(count), [['in the short form', true, 2]]);
await check('codex exec', [false], () => single([]));
await check('codex e', [false], () => single([], 'e'));
service.pause({ paused: true, generation: 1, enforced: true }); await check('paused on the website', [false], () => talk(1));
service.pause({ paused: false, generation: 1, enforced: true }); await check('resumed on the website', [true], () => talk(1));
// The same setup once more: nothing is new, so nothing asks for another approval.
const again = await setup(memory, ['setup', '--client', 'codex']), listed = await server(async api => (await api.call('hooks/list', { cwds: [work] })).data.flatMap(entry => entry.hooks));
const trust = listed.map(hook => hook.trustStatus); console.log(`AGAIN exit ${again.code}, hooks ${trust.join(' ')}`); if (again.code !== 0 || trust.length !== 4 || trust.some(value => value !== 'trusted')) red += 1;
// What a person with another code page reads: 950 is Chinese in Taiwan, 437 is American English.
for (const [name, program] of [['released', before], ['new', memory]]) for (const page of ['950', '437']) {
  const { text } = await term(['answer', join(system32, 'cmd.exe'), '/d', '/c', join(here, 'show.cmd'), page, process.execPath, program]), right = /記憶/u.test(text);
  console.log(`SCREEN ${name} ${page}: ${right ? 'right' : 'WRONG'} ${text.replace(/\s+/gu, ' ').slice(0, 160)}`); if (name === 'new' && !right) red += 1;
}
await setup(memory, ['status'], { show: 2500 }); await setup(memory, ['status', '--verbose'], { show: 3000 });
await setup(memory, ['uninstall', '--client', 'codex']); console.log('AFTER uninstall: hooks ' + await approve());
await check('after uninstall', [false], () => talk(1));
console.log('\nPOSITION at the end ' + JSON.stringify(position()).slice(0, 4000)); if (process.env.PROBE_GATE) console.log(`OUTSIDE ${[...outside.values()].reduce((sum, n) => sum + n, 0)} tries, all refused: ${[...outside].map(([host, n]) => host + ' ' + n).join(', ') || 'none'}`); console.log(`RESULT ${red} wrong`);
spawnSync(join(system32, 'taskkill.exe'), ['/F', '/IM', 'codex.exe', '/FI', 'USERNAME eq ' + userInfo().username]); process.exit(red ? 1 : 0);
