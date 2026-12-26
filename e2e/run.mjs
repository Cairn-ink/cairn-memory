// From the packed installer to what is saved: real setup, real Codex, a stand-in model and (for cloud) a stand-in memory service.
// Usage: node run.mjs <packed installer.tgz> <local|upgrade|next|cloud|cloud-next> <Codex launcher> <out.json> [<label>=<another Codex program> ...]
// upgrade, next: local mode, set up by an earlier installer (PROBE_EARLIER) first: one with the former engine, one with the current engine.
// PROBE_SHORT: only the cases that depend on how the computer was set up before.
// PROBE_CLAUDE (with next): the real Claude Code, used in a terminal beside Codex, without an account.
// The programs after the launcher are started like the editor extension starts its own one. No account, no key, synthetic words only.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import * as standIn from './servers.mjs';
const [tgz, asked, launcher, out, ...others] = process.argv.slice(2), mode = { upgrade: 'local', next: 'local', 'cloud-next': 'cloud' }[asked] ?? asked, mac = process.platform === 'darwin', here = dirname(fileURLToPath(import.meta.url)), sleep = ms => new Promise(done => setTimeout(done, ms));
const root = mkdtempSync(join(realpathSync(process.env.PROBE_BASE ?? '/var/tmp'), 'codex-e2e.')), at = name => join(root, name);
const home = at('home'), codexHome = join(home, '.codex'), work = at('work'), spaced = join(work, 'some one'), bin = at('bin'), config = join(codexHome, 'config.toml');
for (const path of [home, codexHome, work, spaced, bin, at('tmp')]) mkdirSync(path, { recursive: true, mode: 0o700 });
symlinkSync(launcher, join(bin, 'codex'));
if (spawnSync('tar', ['-xzf', tgz, '-C', root]).status !== 0) throw new Error('the installer does not unpack');
const memory = at('package/bin/memory.mjs'), report = { mode: asked, platform: process.platform, arch: process.arch, node: process.version, steps: [], cases: [] };
const model = await standIn.model(), service = mode === 'cloud' ? await standIn.cairn() : undefined;
// PROBE_CARE: Node lies where Homebrew puts it: a folder for each version, and links to the present one.
const care = process.env.PROBE_CARE, cellar = version => at('brew/Cellar/node/' + version);
const link = version => { mkdirSync(at('brew/bin'), { recursive: true }); for (const name of ['node', 'npm', 'npx']) { rmSync(at('brew/bin/' + name), { force: true }); symlinkSync('../Cellar/node/' + version + '/bin/' + name, at('brew/bin/' + name)); } };
if (care) { const from = dirname(dirname(realpathSync(process.execPath))); mkdirSync(cellar('1'), { recursive: true }); for (const name of ['bin/node', 'bin/npm', 'bin/npx', 'lib/node_modules/npm']) cpSync(join(from, name), join(cellar('1'), name), { recursive: true, verbatimSymlinks: true }); link('1'); }
const nodeOf = care ? at('brew/bin/node') : process.execPath;
const env = { HOME: home, CODEX_HOME: codexHome, PATH: [bin, dirname(nodeOf), '/usr/bin', '/bin', '/usr/sbin'].join(':'), TMPDIR: at('tmp'), LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8', TERM: 'xterm-256color',
  // Whoever closes the terminal while the last reply is still being saved waits about five minutes for the rest of
  // that conversation, on every system (PROBE_CUT shows it). A small Mac needs more than six seconds for one turn.
  ...(process.platform === 'darwin' ? { TALK_PAUSE: '14' } : {}),
  npm_config_update_notifier: 'false', npm_config_cache: at('tmp/npm'),
  ...Object.fromEntries(['CAIRN_SETUP_NPM_CACHE', 'CAIRN_SETUP_NPM_OFFLINE'].filter(name => process.env[name]).map(name => [name, process.env[name]])) };
const clean = text => String(text ?? '').replaceAll(root, '$ROOT').replace(/synthetic-token-[a-f0-9]+/gu, '$TOKEN');
writeFileSync(config, ['model = "synthetic-offline"', 'model_provider = "offline"', 'approval_policy = "never"', 'sandbox_mode = "read-only"', 'check_for_update_on_startup = false',
  '[model_providers.offline]', 'name = "Offline"', `base_url = "http://127.0.0.1:${model.port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
  '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', ...[work, spaced].flatMap(path => [`[projects.${JSON.stringify(path)}]`, 'trust_level = "trusted"']), ''].join('\n'), { mode: 0o600 });

const claudeCode = asked === 'next' && process.env.PROBE_CLAUDE;
if (claudeCode) {
  const key = 'not-a-real-key-000000000000'; symlinkSync(process.env.PROBE_CLAUDE, join(bin, 'claude'));
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }), { mode: 0o600 });
  Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`, ANTHROPIC_API_KEY: key, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
}

const run = (file, args, { extra = {}, timeout = 400000, cwd = work } = {}) => new Promise(done => {
  const child = spawn(file, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { text += part; });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  child.on('error', error => { text += error.code; }); child.on('close', code => { clearTimeout(timer); done({ code, text: clean(text) }); });
});
// From 0.8.1 on, setup in a terminal waits up to 5 minutes for the first words to Claude Code. With CI it does not. PROBE_WAIT=1 leaves that in.
async function setup(...args) {
  const { program = memory, no } = typeof args[0] === 'object' ? args.shift() : {};
  const began = Date.now(), { code, text } = await run(python, [join(here, 'answer.py'), nodeOf, program, ...args], { extra: { ...(process.env.PROBE_WAIT ? {} : { CI: '1' }), ...(no ? { ANSWER_NO_TO: no } : {}) } });
  report.steps.push({ args: clean(args.join(' ')), code, ms: Date.now() - began, text: text.slice(-3500) });
  return { code, text: text.replace(/\s+/gu, ' ') };
}

// A stand-in for a codex exec whose tool starts another program: node under the name codex, with a script file called exec.
const script = at('script'); mkdirSync(script); copyFileSync(process.execPath, join(script, 'codex')); chmodSync(join(script, 'codex'), 0o755);
writeFileSync(join(script, 'exec'), "const [file, ...args] = JSON.parse(process.env.STARTS);\nrequire('node:child_process').spawn(file, args, { cwd: process.env.STARTS_IN, stdio: 'inherit' }).on('close', code => process.exit(code ?? 1));\n");
const scripted = command => [join(script, 'codex'), ['exec'], { STARTS: JSON.stringify(command), STARTS_IN: work }];

const hookTimes = [];
// What the editor extension does: the same arguments, variable and client name, one server for a conversation.
async function server(program, work_, { byScript = false } = {}) {
  const command = [program, '-c', 'features.code_mode_host=true', '-c', 'features.windows_sandbox_service=true', 'app-server', '--analytics-default-enabled'];
  const [file, args, extra] = byScript ? scripted(command) : [program, command.slice(1), {}];
  const child = spawn(file, args,
    { cwd: byScript ? script : work, stdio: ['pipe', 'pipe', 'ignore'], env: { ...env, ...extra, RUST_LOG: 'warn', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_vscode' } });
  const pending = new Map(), notes = [], exit = new Promise(done => child.once('close', done)); let next = 0, buffer = '';
  child.on('error', () => {});
  child.stdout.on('data', part => { buffer += part; for (let n; (n = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(n + 1)) { const row = JSON.parse(buffer.slice(0, n)); if (pending.has(row.id)) { pending.get(row.id)(row); pending.delete(row.id); } else { notes.push(row); if (row.method === 'hook/completed') hookTimes.push([row.params.run?.eventName, row.params.run?.status, Number(row.params.run?.durationMs)]); } } });
  const call = (method, params) => new Promise((done, fail) => { const id = ++next, timer = setTimeout(() => fail(new Error('no answer: ' + method)), 60000);
    pending.set(id, row => { clearTimeout(timer); row.error ? fail(new Error(method + ' ' + JSON.stringify(row.error))) : done(row.result); }); child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); });
  const wait = async (method, match) => { for (const end = Date.now() + 90000; Date.now() < end; await sleep(20)) { const i = notes.findIndex(note => note.method === method && match(note.params)); if (i >= 0) return notes.splice(i, 1)[0].params; } throw new Error('no notification: ' + method); };
  try { await call('initialize', { clientInfo: { name: 'VS Code', title: 'Codex Extension', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }); child.stdin.write('{"method":"initialized"}\n'); return await work_({ call, wait }); }
  finally { child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 8000).unref(); await exit; }
}
// A person approves the hooks once, in /hooks. This writes the same approval.
async function approve(program) {
  const base = readFileSync(config, 'utf8').replace(/\n\[hooks\.state\.[\s\S]*$/u, '\n'); writeFileSync(config, base, { mode: 0o600 });
  const hooks = await server(program, async api => (await api.call('hooks/list', { cwds: [work] })).data.flatMap(entry => entry.hooks));
  writeFileSync(config, base + hooks.map(hook => `\n[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = ${JSON.stringify(hook.currentHash)}\n`).join(''), { mode: 0o600 });
  return hooks.length;
}

const files = (folder, found = []) => { for (const entry of existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : []) { const path = join(folder, entry.name); if (entry.isDirectory()) files(path, found); else if (/\.(sqlite|db)$/u.test(entry.name)) found.push(path); } return found; };
function holds(file, word) {
  let db; try { db = new DatabaseSync(file, { readOnly: true });
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all()) for (const column of db.prepare(`PRAGMA table_info("${name}")`).all())
      if (db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE CAST("${column.name}" AS TEXT) LIKE ?`).get('%' + word + '%').n) return true;
  } catch { /* a file that something else is using */ } finally { db?.close(); }
  return false;
}
const store = join(home, '.cairn-memory'), saved = word => service ? service.saved.some(text => text.includes(word)) : files(store).some(file => holds(file, word));
// Which of the local stores has it.
const kept = word => files(store).filter(file => holds(file, word)).map(file => file.slice(store.length + 1));
async function wait(words, seconds) { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) if (words.every(saved)) return true; return false; }
// The Codex programs that the hooks saw last. Codex runs a terminal conversation in a background server with its own copy of the program.
function seen(folder = home, depth = 0, found = []) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) { const path = join(folder, entry.name);
    if (entry.isDirectory()) { if (depth < 6 && !['packages', 'node_modules', 'engine', 'sessions', 'cutover'].includes(entry.name)) seen(path, depth + 1, found); }
    else if (/^observed-.*\.json$/u.test(entry.name)) { try { const { binaryPath, kind, execSession, unclear } = JSON.parse(readFileSync(path, 'utf8')); found.push([kind, clean(binaryPath), execSession === true, unclear === true]); } catch { /* being written */ } } }
  return found;
}
let serial = 0;
const word = () => 'lantern' + 'abcdefghijklmnopqrstuvwxyz'[serial % 26] + 'x'.repeat(1 + Math.floor(serial / 26)) + 'word' + String(++serial).padStart(3, '0');
async function check(label, expected, action) {
  // Without an expectation the case only records what happened.
  const measured = expected === null, row = { label, expected }; report.cases.push(row);
  try { Object.assign(row, await action()); } catch (error) { row.error = clean(error.stack).slice(0, 1600); }
  await wait((row.words ?? []).filter((_, i) => measured || expected[i]), 25); await sleep(1500);
  row.actual = (row.words ?? []).map(saved); row.hosts = seen(); row.ok = !row.error && (measured || JSON.stringify(row.actual) === JSON.stringify(expected));
  console.log(`CASE ${row.ok ? measured ? 'note' : 'ok  ' : 'DIFF'} ${mode} ${label} | wanted ${measured ? '-' : expected.map(Number).join('')} | saved ${row.actual.map(Number).join('')} ${row.note ?? ''}${row.error ? ' | ' + row.error.split('\n')[0] : ''}`);
  if (!row.ok) try { console.log('POSITION ' + JSON.stringify(position()).slice(0, 6000)); } catch (error) { console.log('POSITION ' + clean(error.message)); }
}
// After a wrong case: where saving stands in the conversation that was written last, and what kinds of records follow. No text of it.
const under = (folder, match, found = []) => { for (const entry of existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : []) { const path = join(folder, entry.name); if (entry.isDirectory()) under(path, match, found); else if (match.test(entry.name)) found.push(path); } return found.sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs); };
function position() {
  const [conversation] = under(join(codexHome, 'sessions'), /^rollout-.*\.jsonl$/u); if (!conversation) return 'no conversation';
  const cursors = under(home, /\.json$/u).flatMap(path => { try { const row = JSON.parse(readFileSync(path, 'utf8')); return /cursor/u.test(row.version) ? [row] : []; } catch { return []; } });
  const text = readFileSync(conversation), kinds = []; let at = 0;
  for (const line of text.toString('latin1').split('\n')) { const start = at; at += line.length + 1; if (!line) continue;
    let row = {}; try { row = JSON.parse(Buffer.from(line, 'latin1').toString()); } catch { row = { type: 'NOT JSON' }; }
    const { type, payload = {} } = row; kinds.push([start, [type, payload.type, payload.role, payload.item?.type, payload.turn_attribution?.turn_trigger, payload.turn_id?.slice(-4)].filter(Boolean).join('.'), /lantern[a-zx]*word\d{3}/u.exec(line)?.[0]].filter(value => value !== undefined)); }
  const [cursor] = cursors, from = cursor ? cursor.offset : 0;
  return { size: text.length, cursors: cursors.slice(0, 3).map(({ offset, issuedOrdinal, pending, blockedReason, suppressReplies }) => ({ offset, issuedOrdinal, blockedReason, suppressReplies, pending: pending && { state: pending.state, attempts: pending.attempts, waits: Math.round((pending.nextEligibleAt - Date.now()) / 1000), range: pending.projection?.range } })), records: kinds.filter(([start]) => start >= from - 3000).slice(0, 60) };
}
const python = process.env.PROBE_PYTHON ?? 'python3';
async function talk(count, options = [], { typed = false, between, program = join(bin, 'codex'), begin = 'The synthetic lantern is', ending = 'please exec nothing', byScript = false } = {}) {
  const words = Array.from({ length: count }, word), questions = words.map(value => `${begin} ${value}, ${ending}.`);
  const command = [python, join(here, 'talk.py'), JSON.stringify(questions), program, ...options, ...(typed ? [] : [questions[0]])];
  const [file, args, more] = byScript ? scripted(command) : [python, command.slice(1), {}];
  const { code, text } = await run(file, args, { cwd: byScript ? script : work, extra: { ...more, ...(typed ? { TALK_TYPED: '1' } : {}), ...(between ? { TALK_BETWEEN: between } : {}) } });
  const last = text.trim().split('\n').pop(); let told; try { told = JSON.parse(last); } catch { throw new Error('the terminal run ended early: ' + code + ' ' + text.slice(-600)); }
  if (told.answered !== count) throw new Error('not every question was answered: ' + last.slice(0, 1200));
  return { words };
}
async function single(options = [], command = 'exec', program = join(bin, 'codex'), more = []) {
  const words = [word()], { code, text } = await run(program, [...options, command, '--skip-git-repo-check', ...more, `The synthetic lantern is ${words[0]}.`], { timeout: 120000 });
  if (code !== 0) throw new Error('codex exec ended with ' + code + ' ' + text.slice(-600));
  return { words };
}
const editor = (program, count) => server(program, async api => {
  const { thread } = await api.call('thread/start', { cwd: work, approvalPolicy: 'never', sandbox: 'read-only', threadSource: 'user' }), words = Array.from({ length: count }, word);
  for (const value of words) { const { turn } = await api.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: `The synthetic lantern is ${value}.`, text_elements: [] }] }); await api.wait('turn/completed', params => params.turn.id === turn.id); await sleep(4000); }
  return { words };
});

// After Codex its background program keeps the store open for a while. Setup says so, and asks to try again in a minute or two.
const BUSY = /store is in use|legacy daemon is still running|legacy store changed during verification/u;
async function patient(again, who) {
  let last = await again(); const began = Date.now();
  if (last.code === 2 && BUSY.test(last.text)) console.log(`${who} busy: ${last.text.slice(-420)}`);
  while (last.code === 2 && BUSY.test(last.text) && Date.now() - began < 300000) { await sleep(20000); last = await again(); }
  if (Date.now() - began > 1000) console.log(`${who} waited ${Math.round((Date.now() - began) / 1000)} s, then exit ${last.code}`);
  return last;
}
// Codex's own background servers of this run, with their managers.
const servers = () => spawnSync('/bin/ps', ['-A', '-ww', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\n').filter(line => line.includes(codexHome) && line.includes(' app-server ')).map(line => Number(line.trim().split(' ')[0]));
async function stopServers() {
  const old = servers(); for (const pid of old) try { process.kill(pid, 'SIGTERM'); } catch { /* it ended with its parent */ }
  for (const end = Date.now() + 15000; Date.now() < end && servers().length; await sleep(200));
  return old.length;
}
// PROBE_DISK=<command>: the same files on a disk with another number, as after a restart. It moves the whole home.
async function otherNumber() {
  await stopServers(); if (!service) await stopCairn(); await sleep(8000);
  const old = statSync(home).dev, { code, text } = await run('/bin/bash', [process.env.PROBE_DISK], { cwd: '/' });
  console.log(`DISK ${old} -> ${statSync(home).dev} exit ${code} ${text.trim().slice(-600)}`);
  if (code !== 0 || old === statSync(home).dev) throw new Error('the number did not change');
}
// A restart ends every program of the person.
async function stopCairn() {
  const mine = () => spawnSync('/bin/ps', ['-A', '-ww', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\n').filter(line => line.includes(home) && !line.includes('run.mjs')).map(line => Number(line.trim().split(' ')[0]));
  for (const signal of ['SIGTERM', 'SIGKILL']) { for (const pid of mine()) try { process.kill(pid, signal); } catch { /* it ended */ } for (const end = Date.now() + 10000; Date.now() < end && mine().length; await sleep(300)); }
}
// How often a sentence is in the table of the conversations.
const times = value => files(store).reduce((sum, file) => { let db; try { db = new DatabaseSync(file, { readOnly: true }); return sum + db.prepare('PRAGMA table_info(cairn_raw_messages)').all().filter(({ type }) => /TEXT|BLOB|^$/iu.test(type)).reduce((most, { name }) => Math.max(most, db.prepare(`SELECT count(*) AS n FROM cairn_raw_messages WHERE CAST("${name}" AS TEXT) LIKE ?`).get('%' + value + '%').n), 0); } catch { return sum; } finally { db?.close(); } }, 0);
const last = { Codex: () => JSON.parse(readFileSync(under(join(codexHome, 'sessions'), /^rollout-.*\.jsonl$/u)[0], 'utf8').split('\n', 1)[0]).payload.id,
  'Claude Code': () => under(join(home, '.claude/projects'), /^[0-9a-f-]{36}\.jsonl$/u)[0].split('/').pop().slice(0, -6) };
const say = { Codex: (count, id) => id ? talk(count, ['resume', id], { typed: true }) : talk(count), 'Claude Code': (count, id) => talk(count, id ? ['--resume', id] : [], { program: join(bin, 'claude') }) };
// What a person meets between two releases (PROBE_CARE). "choice": saving was turned off and on again with the earlier installer, and nobody
// went back to the conversations from before. "entries": Cairn's entries are gone from the settings of Claude Code when the upgrade comes.
const older = {}, settings = { 'Claude Code': join(home, '.claude/settings.json'), Codex: join(codexHome, 'hooks.json') }, option = { 'Claude Code': 'claude', Codex: 'codex' };
const mark = (label, ok, note = '') => { report.cases.push({ label, ok: Boolean(ok) }); console.log(`CASE ${ok ? 'ok  ' : 'DIFF'} ${label}${ok ? '' : ' | ' + note.slice(-1500)}`); };
const withoutCairn = who => { const { hooks, ...rest } = JSON.parse(readFileSync(settings[who], 'utf8')); console.log(`GONE ${who}: ${Object.keys(hooks ?? {}).length} events`); writeFileSync(settings[who], JSON.stringify(rest, null, 2) + '\n', { mode: 0o600 }); };
// The commands that the screen names, one after the other, as they stand there.
const named = text => { const from = text.indexOf('To repair this, run these commands in this order.'); return from < 0 ? [] : [...text.slice(from).matchAll(/npx @cairn-ink\/memory ((?:uninstall|setup|local-cutover)(?: --(?:local|capture|no-capture|abort|confirm|client (?:claude|codex))\b)+)/gu)].map(match => match[1]); };
async function follow(steps) { let row; for (const step of steps) { row = await patient(() => setup(...step.split(' '), '--lang', 'en'), 'STEP'); console.log(`STEP ${step}: exit ${row.code} ${row.text.slice(-500)}`); mark('the printed command: ' + step, row.code === 0, row.text); } return row; }
async function checked(program) { const about = async () => (await setup(...(program ? [{ program }] : []), 'status', '--lang', 'en')).text; for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await about()); await sleep(3000)); await sleep(5000); }
const flags = mode === 'cloud' ? ['--cloud', '--endpoint', service.url, '--no-browser', '--client', 'codex'] : ['--local'];
let early; const before = [], earlyIds = {};
if (['upgrade', 'next'].includes(asked) || (mode === 'cloud' && mac && process.env.PROBE_EARLIER)) {
  // A released installer: with it, a Mac saves nothing from Codex.
  const question = 'Turn on automatic memory for Codex?', folder = at('earlier'); mkdirSync(folder);
  if (spawnSync('tar', ['-xzf', process.env.PROBE_EARLIER, '-C', folder]).status !== 0) throw new Error('the earlier installer does not unpack');
  const old = { program: join(folder, 'package/bin/memory.mjs') };
  // PROBE_LATE: which tools the person had there. "both"; "no": Codex refused at its question; "flag": --client claude, as that release says itself on a Mac.
  const late = process.env.PROBE_LATE, had = late === 'flag' ? ['--client', 'claude'] : []; if (late === 'no') old.no = 'Connect Codex';
  const earlier = await setup({ ...old }, 'setup', ...flags, ...had, '--lang', 'en');
  console.log(`EARLIER exit ${earlier.code}, hooks ${await approve(launcher).catch(error => clean(error.message))}`);
  if (earlier.code !== 0 || asked === 'next') console.log('EARLIER says ' + earlier.text.slice(-2600));
  if (asked === 'next') {
    // What a person reads there, and what is true: both tools, after the first run and after what it leads to.
    const look = async label => {
      const from = report.cases.length;
      if (claudeCode) await check(`Claude Code ${label}`, [true, true], () => talk(2, [], { program: join(bin, 'claude') }));
      await check(`Codex ${label}`, mac ? [false] : null, () => talk(1));
      const { text } = await setup({ ...old }, 'status', '--lang', 'en'); console.log(`EARLIER status ${label}: ${text.slice(0, 2000)}`);
      for (const row of report.cases.slice(from)) for (const value of row.words ?? []) console.log(`EARLIER kept ${row.label}: ${value} ${JSON.stringify(kept(value))}`);
      return text;
    };
    const told = await look('after the first run of the earlier installer');
    if (!told.includes('Local cutover active') && !process.env.PROBE_ONCE) {
      // The first run can stay on the former engine. This is what a person does then.
      const again = await patient(() => setup({ ...old }, 'setup', ...flags, ...had, '--lang', 'en'), 'EARLIER'); console.log(`EARLIER second run: exit ${again.code} ${again.text.slice(-1800)}`);
      if (again.text.includes('local-cutover --confirm')) { const last = await setup({ ...old }, 'local-cutover', '--confirm', '--lang', 'en'); console.log(`EARLIER confirm: exit ${last.code} ${last.text.slice(0, 1200)}`); }
      console.log('EARLIER hooks now ' + await approve(launcher).catch(error => clean(error.message)));
      await look('after the second run of the earlier installer');
    }
    if (care === 'choice') {
      const those = mac ? ['Claude Code'] : ['Codex', 'Claude Code'];
      if (!mac) await checked(old.program);
      for (const who of those) { older[who] = {}; for (const kind of ['quiet', 'spoke']) { await check(`${who}, a conversation from before (${kind})`, [true], () => say[who](1)); older[who][kind] = last[who](); } }
      const off = await setup({ ...old }, 'config', '--local-capture', 'off', '--lang', 'en'); console.log(`CHOICE off: exit ${off.code} ${off.text.slice(-300)}`);
      for (const who of those) await check(`${who}, said while saving was off`, [false], () => say[who](1, older[who].spoke));
      const on = await setup({ ...old }, 'config', '--local-capture', 'on', '--lang', 'en'); console.log(`CHOICE on: exit ${on.code} ${on.text.slice(-300)}`); mark('saving is turned off and on with the earlier installer', off.code === 0 && on.code === 0, off.text + on.text);
      console.log('EARLIER hooks again ' + await approve(launcher).catch(error => clean(error.message)));
    }
    if (care === 'entries') { older['Claude Code'] = { quiet: last['Claude Code']() }; withoutCairn('Claude Code'); }
    if (process.env.PROBE_DISK === undefined || service) { /* no other number */ } else {
      for (const who of ['Codex', 'Claude Code']) earlyIds[who] = last[who]();
      await otherNumber();
      const { code, text } = await setup({ ...old }, 'status', '--lang', 'en'); console.log(`EARLIER status on the other number: exit ${code} ${text.slice(0, 1200)}`);
      for (const who of ['Codex', 'Claude Code']) await check(`${who} with the earlier version on the other number`, null, () => say[who](1)), await check(`${who} with the earlier version on the other number, the same conversation`, null, () => say[who](1, earlyIds[who]));
      await stopServers(); await stopCairn();
    }
  } else await check('set up by an earlier installer', mac ? [false] : null, () => talk(1));
  early = JSON.parse(readFileSync(under(join(codexHome, 'sessions'), /^rollout-.*\.jsonl$/u)[0], 'utf8').split('\n', 1)[0]).payload.id;
  if (mode === 'cloud') {
    // In cloud mode the new one asks before that changes, however it is run, and a no keeps it.
    // Codex from npm got no hooks from the earlier one, only the memory tools.
    for (const [how, ...args] of [['with --client codex', ...flags], ['without --client', ...flags.slice(0, flags.indexOf('--client'))]]) await check('the question answered with no, ' + how, [false], async () => {
      const told = (await setup('status', '--lang', 'en')).text, refused = await setup({ no: question }, 'setup', ...args, '--lang', 'en');
      if (!/Automatic memory is not installed|automatic memory now works on macOS, but it is not on here yet/u.test(told)) throw new Error('status says ' + told.slice(-600));
      if (refused.code !== 0 || !refused.text.includes(question) || !refused.text.toLowerCase().includes('nothing was changed')) throw new Error('setup says ' + refused.text.slice(-900));
      return talk(1);
    });
  }
  before.push(...report.cases.filter(row => !row.label.startsWith('Claude Code')).flatMap(row => row.words ?? []));
}
// Every program of this run, with its parent.
const tree = () => spawnSync('/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,etime=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\n').filter(line => line.includes(root) && !line.includes('run.mjs')).map(line => '  ' + clean(line.trim()).slice(0, 230)).join('\n');

// Local mode without --client: with it, a first install gets the former engine.
const newer = () => setup('setup', ...flags, '--lang', 'en');
let printed;
if (care === 'entries') {
  // Nothing starts: the screen says which file, and what to do. The other tool goes on.
  await check('Claude Code, its entries are gone', [false], () => talk(1, [], { program: join(bin, 'claude') }));
  const { code, text } = await patient(newer, 'CARE'), steps = named(text); console.log(`CARE exit ${code} ${text.slice(-1700)}`); console.log('PRINTED ' + (steps.join(' ; ') || 'nothing'));
  // On the former engine nothing starts, and the file is named. The other engine takes its new version, and Codex has to be approved again.
  const former = steps.at(-1) === 'setup --local'; if (!former) console.log('HOOKS beside it ' + await approve(launcher).catch(error => clean(error.message)));
  mark('setup says that Claude Code is not saved, and names the commands', former === Boolean(process.env.PROBE_ONCE) && code === 2 && steps.length === (former ? 3 : 2) && !text.includes('local-cutover --confirm') && (former ? text.includes('/.claude/settings.json') : text.includes('Claude Code: conversation saving is OFF')), text);
  await check('Codex, while the upgrade does not start', mac ? [false] : null, () => talk(1));
  const done = await follow(steps); if (steps.at(-1) === 'setup --local') printed = done;
}
if (process.env.PROBE_FIRST === 'printed') {
  // Exactly the commands that the new installer prints when a tool would be left out, one after the other.
  const { code, text } = await patient(newer, 'FIRST'); console.log(`FIRST exit ${code} ${text.slice(-1500)}`);
  const from = text.search(/is not connected to local memory/u), steps = from < 0 ? [] : [...text.slice(from).matchAll(/npx @cairn-ink\/memory ((?:local-cutover|setup)(?: --(?:abort|local|client (?:codex|claude))\b)+)/gu)].slice(0, 3).map(match => match[1]);
  console.log('PRINTED ' + (steps.join(' ; ') || 'nothing')); if (steps.length !== 3) { report.cases.push({ label: 'three commands are printed', ok: false }); console.log('CASE DIFF three commands are printed'); }
  // Between the first run and these commands the person goes on working. The screen says that this is not saved, and it must not come later.
  if (!text.includes('are not saved until the upgrade is finished')) { report.cases.push({ label: 'the pause is told', ok: false }); console.log('CASE DIFF the screen does not say that nothing is saved now'); }
  await check('Claude Code, while the upgrade waits', [false, false], () => talk(2, [], { program: join(bin, 'claude') }));
  for (const step of steps) { printed = await patient(() => setup(...step.split(' '), '--lang', 'en'), 'STEP'); console.log(`STEP ${step}: exit ${printed.code} ${printed.text.slice(-700)}`); }
} else if (process.env.PROBE_FIRST) {
  // The new installer connects Codex by itself first, while the person is still on the former engine. Only then comes the upgrade.
  const { code, text } = await patient(() => setup('setup', ...flags, '--client', 'codex', '--lang', 'en'), 'FIRST'); console.log(`FIRST exit ${code} ${text.slice(-1100)}`);
  // "quiet": nothing approved and nothing said before the upgrade.
  if (process.env.PROBE_FIRST !== 'quiet') console.log('FIRST hooks ' + await approve(launcher).catch(error => clean(error.message))), await check('Codex, connected before the upgrade', null, () => talk(2));
}
let first = printed ?? (asked === 'next' ? await patient(newer, 'NOW') : await newer());
if (asked === 'next') console.log('NOW says ' + first.text.slice(-2600));
if (asked === 'upgrade' && first.code === 2 && /Local cutover paused/u.test(first.text)) {
  // The terminal is closed. Its background server goes on, and with it the memory tools of the earlier engine.
  console.log('BUSY ' + first.text.slice(0, 260) + '\n' + tree());
  const began = Date.now(), minutes = Number(process.env.PROBE_BUSY_MINUTES ?? 1);
  while (first.code === 2 && Date.now() - began < minutes * 60000) { await sleep(20000); first = await setup('setup', ...flags, '--lang', 'en'); }
  console.log(`FREE by itself: ${first.code !== 2}, after ${Math.round((Date.now() - began) / 1000)} s`);
  if (first.code === 2) {
    // Codex's own command for it.
    const { code, text } = await run(join(bin, 'codex'), ['app-server', 'daemon', 'stop']); console.log(`STOPPED by Codex's command: exit ${code} ${text.replace(/\s+/gu, ' ').slice(0, 200)}`);
    await sleep(2000); console.log(tree()); first = await setup('setup', ...flags, '--lang', 'en'); console.log(`THEN exit ${first.code} ${first.text.slice(0, 200)}`);
  }
}
// An upgrade of the local engine is prepared first. The person confirms it with a command that setup names.
if (['upgrade', 'next'].includes(asked) && first.code === 0 && first.text.includes('local-cutover --confirm')) { first = await patient(() => setup('local-cutover', '--confirm', '--lang', 'en'), 'CONFIRM'); console.log(`CONFIRM exit ${first.code} ${first.text.slice(0, 700)}`); }
report.setup = first.code; console.log(`SETUP ${mode} exit ${first.code}`); if (first.code !== 0 && process.env.PROBE_DISK) { console.log('CASE DIFF setup after the other number'); console.log(first.text.slice(-1800)); process.exit(1); } if (first.code !== 0) console.log(first.text.slice(-1800));
if (mode === 'local') { report.engine = first.text.includes('ready on the current local engine') || (await setup('status', '--lang', 'en')).text.includes('Local cutover active') ? 'current' : 'former'; console.log('ENGINE', report.engine); if (report.engine === 'former') console.log(first.text.slice(-1500)); }
report.hooks = await approve(launcher).catch(error => clean(error.message)); console.log('HOOKS', report.hooks);
const status = async () => { const { text } = await setup('status', '--lang', 'en'); return text; };
const unclear = text => Number(/Codex conversations not saved in the last 30 days: (\d+)/u.exec(text)?.[1] ?? 0);
// Only macOS cannot tell some of them apart. Status then counts the conversation, in cloud mode a moment later.
async function counted(action) {
  const before = unclear(await status()), row = await action(); let after;
  for (const end = Date.now() + 15000; (after = unclear(await status())) === before && mac && Date.now() < end;) await sleep(1000);
  if (after !== before + Number(mac)) throw new Error(`status counted ${before}, then ${after}`);
  return { ...row, note: `(counted ${before}, then ${after})` };
}
if (process.env.PROBE_CUT) {
  // A terminal that is closed while the last reply is still being saved, after so many seconds. Then the person goes on in the editor.
  await check('the first conversation', null, () => talk(1, ['--no-daemon']));
  for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await status()); await sleep(3000)); await sleep(5000);
  for (const pause of process.env.PROBE_CUT.split(',')) {
    process.env.TALK_PAUSE = env.TALK_PAUSE = pause;
    await check(`closed after ${pause} s`, null, () => talk(1, ['--no-daemon']));
    const cut = position(); console.log(`CUT ${pause} ` + JSON.stringify(cut.cursors?.[0]));
    if (!cut.cursors?.[0]?.pending) continue;
    delete env.TALK_PAUSE; const now = () => { const id = under(join(codexHome, 'sessions'), /^rollout-.*\.jsonl$/u)[0]; return JSON.parse(readFileSync(id, 'utf8').split('\n', 1)[0]).payload.id; };
    const next = () => server(join(bin, 'codex'), async api => {
      const threadId = now(), value = word(); await api.call('thread/resume', { threadId, cwd: work, approvalPolicy: 'never', sandbox: 'read-only' });
      const { turn } = await api.call('turn/start', { threadId, input: [{ type: 'text', text: `The synthetic lantern is ${value}.`, text_elements: [] }] });
      await api.wait('turn/completed', note => note.turn.id === turn.id); await sleep(4000); return { words: [value] };
    });
    let first; await check('the next turn, at once', null, async () => first = await next());
    console.log('THEN ' + JSON.stringify(position().cursors?.[0]));
    await sleep(285000);
    await check('the next turn, five minutes later', [true], next);
    console.log(`LATER ${asked} the turn that waited is ${saved(first.words[0]) ? 'saved now' : 'not saved'}`);
    break;
  }
  process.exit(0);
}
// The service has a memory: the model gets it with the question, letter by letter, in both forms of the service, and it is not saved again as something that was said.
// Once the service has said that it knows the short form, that stays: the long one comes first, and once.
async function remembered(who, turns, forms = [['in the long form', false, 1], ['in the short form', true, 2]]) {
  for (const [form, short, count] of forms) {
    service.remember(true, short); const from = model.given.length, asked = service.routes.length;
    await check(`${who}, with a memory ${form}`, Array.from({ length: count }, () => true), () => turns(count));
    const got = model.given.slice(from), used = service.routes.slice(asked).some(route => route.endsWith('/context-read')), again = service.saved.some(text => text.includes('café'));
    const ok = got.filter(list => list.length).length >= count && got.flat().every(text => text === standIn.REMEMBERED) && used === short && !again; report.cases.push({ label: `${who}: the model got the memory ${form}`, ok });
    console.log(`CASE ${ok ? 'ok  ' : 'DIFF'} ${who}: the model got the memory ${form} | requests ${got.length} | with it ${got.filter(list => list.length).length} | newer way ${used} | saved again ${again}${ok ? '' : ' | ' + JSON.stringify(got).slice(0, 600)}`);
  }
  service.remember(false);
}
if (process.env.PROBE_MEMORY && mode === 'cloud') {
  // Only this: does a saved memory reach the model, in the terminal and through the editor's server?
  await check('the first conversation', null, () => talk(1));
  for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await status()); await sleep(3000)); await sleep(5000);
  await remembered('terminal', count => talk(count)); await remembered('editor', count => editor(join(bin, 'codex'), count), [['in the short form', true, 2]]);
  service.remember(true); service.pause({ paused: true, generation: 1, enforced: true }); const from = model.given.length;
  await check('paused on the website, with a memory', [false], () => talk(1)); const kept = model.given.slice(from).flat().length === 0; report.cases.push({ label: 'paused: the model gets no memory', ok: kept });
  console.log(`CASE ${kept ? 'ok  ' : 'DIFF'} paused on the website: the model gets no memory`);
  writeFileSync(out, JSON.stringify(report, null, 2)); model.close(); service?.close(); process.exit(report.cases.every(row => row.ok) ? 0 : 1);
}
if (process.env.PROBE_TIME) {
  // How long the hooks take, and the look at the running programs alone. Every hook of every turn, through the editor's server.
  const count = Number(process.env.PROBE_TIME), native = process.env.PROBE_NATIVE, many = Array.from({ length: count }, () => true);
  const tell = (label, all) => { const row = all.toSorted((a, b) => a - b), at = share => row[Math.min(row.length - 1, Math.ceil(row.length * share) - 1)]; console.log(`TIME ${label}: ${row.length} times, middle ${at(.5)} ms, 95 % within ${at(.95)} ms, longest ${row.at(-1)} ms`); };
  await check('the first conversation', null, () => talk(1, ['--no-daemon'], { program: native }));
  for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await status()); await sleep(3000)); await sleep(5000);
  symlinkSync(native, join(bin, 'cx'));
  await check('the program through a link with another name, cx', null, () => talk(1, ['--no-daemon'], { program: join(bin, 'cx') }));
  console.log('STATUS after cx ' + (await status()).slice(0, 1500));
  hookTimes.length = 0; await check(`${count} turns in the editor`, many, () => editor(native, count));
  for (const event of new Set(hookTimes.map(([name]) => name))) tell(event + ' ' + [...new Set(hookTimes.filter(([name]) => name === event).map(([, state]) => state))].join('/'), hookTimes.filter(([name]) => name === event).map(([, , ms]) => ms));
  const { runtime } = JSON.parse(readFileSync(join(codexHome, 'cairn/installation.json'), 'utf8')), told = at('look.jsonl');
  writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', timeout: 30, command: [process.execPath, join(here, 'look-time.mjs'), join(runtime, 'integrations/codex/qualification.mjs'), told].map(value => `'${value.replaceAll("'", "'\\''")}'`).join(' ') }] }] } }), { mode: 0o600 });
  await approve(native); await check(`${count} turns, only the look`, many.map(() => false), () => editor(native, count));
  const looks = readFileSync(told, 'utf8').trim().split('\n').map(line => JSON.parse(line)); tell(`the look alone, found ${looks.filter(([, found]) => found).length}`, looks.map(([ms]) => ms));
  writeFileSync(out, JSON.stringify(report, null, 2)); model.close(); service?.close(); process.exit(report.cases.every(row => row.ok) ? 0 : 1);
}
if (care) {
  const tools = ['Codex', 'Claude Code'], statusOf = async label => { const { code, text } = await setup('status', '--lang', 'en'); console.log(`STATUS ${label}: exit ${code} ${text.slice(0, 1900)}`); return text; };
  const both = async (label, expected, count = 1) => { for (const who of tools) await check(`${who}, ${label}`, expected && Array.from({ length: count }, () => expected[0]), () => say[who](count)); };
  await check('Codex, the first conversation', null, () => talk(2)); await checked();
  let text = await statusOf('after the upgrade'); mark('status has nothing to repair', !/run these commands|Node: missing|stopped and do not continue/u.test(text), text);
  // What was there before the upgrade goes on.
  for (const who of tools) for (const [kind, id] of Object.entries(older[who] ?? {})) for (const nth of care === 'choice' ? ['first', 'second'] : ['first']) await check(`${who}, a conversation from before the upgrade (${kind}), its ${nth} turn`, care === 'choice' ? [true] : null, () => say[who](1, id));
  await both('two turns after the upgrade', [true], 2);

  // This release turns saving off and on again. What is said in between never comes.
  const resting = {}; for (const who of tools) { await check(`${who}, before saving is turned off`, [true], () => say[who](1)); resting[who] = last[who](); }
  let turned = await setup('config', '--local-capture', 'off', '--lang', 'en'); mark('saving is turned off', turned.code === 0, turned.text);
  for (const who of tools) await check(`${who}, said while saving is off`, [false], () => say[who](1, resting[who]));
  text = await statusOf('while saving is off'); mark('status says that it is off', tools.every(who => text.includes(`${who} local capture: off (off).`)), text);
  turned = await setup('config', '--local-capture', 'on', '--lang', 'en'); console.log(`CHOICE on: exit ${turned.code} ${turned.text.slice(-400)}`); mark('saving is turned on again', turned.code === 0, turned.text);
  console.log('HOOKS after that ' + await approve(launcher).catch(error => clean(error.message)));
  for (const who of tools) await check(`${who}, the same conversation, saving is on again`, [true], () => say[who](1, resting[who]));

  // The entries of both tools are gone.
  const gap = {}; for (const who of tools) withoutCairn(who);
  for (const who of tools) { await check(`${who}, without its entries`, [false], () => say[who](1)); gap[who] = last[who](); }
  text = await statusOf('without the entries'); let steps = named(text); console.log('PRINTED ' + (steps.join(' ; ') || 'nothing'));
  mark('status names both files and the commands', text.includes('/.claude/settings.json') && text.includes('/.codex/hooks.json') && tools.every(who => steps.includes(`uninstall --local --client ${option[who]}`) && steps.includes(`setup --local --capture --client ${option[who]}`)), text);
  await follow(steps); console.log('HOOKS again ' + await approve(launcher).catch(error => clean(error.message)));
  await both('after the printed commands', [true]); for (const who of tools) await check(`${who}, the conversation of that gap goes on`, null, () => say[who](1, gap[who]));
  text = await statusOf('with the entries again'); mark('status has nothing to repair any more', !/run these commands|Node: missing/u.test(text), text);

  // Homebrew takes a new version of Node: the folder of the old one is gone.
  renameSync(cellar('1'), cellar('2')); link('2'); await stopServers();
  for (const who of tools) { await check(`${who}, the Node of the hooks is gone`, [false], () => say[who](1)); gap[who] = last[who](); }
  text = await statusOf('without that Node'); mark('status says that Node is missing, and what to do', text.includes('Node: missing, rerun setup --local'), text);
  const again = await patient(newer, 'NODE'); console.log(`NODE setup again: exit ${again.code} ${again.text.slice(-900)}`); mark('setup again, with the new Node', again.code === 0, again.text);
  console.log('HOOKS with the new Node ' + await approve(launcher).catch(error => clean(error.message)));
  await both('with the new Node', [true]); for (const who of tools) await check(`${who}, the conversation from that time goes on`, null, () => say[who](1, gap[who]));
  text = await statusOf('with the new Node'); mark('status finds Node again', !text.includes('Node: missing'), text);

  // A conversation of Claude Code that stopped, as a full disk leaves it.
  await check('Claude Code, before it stops', [true], () => say['Claude Code'](1)); const id = last['Claude Code']();
  const [position_] = under(store, /^[0-9a-f]{64}\.json$/u).filter(path => path.includes('/capture/claude/')); writeFileSync(position_, JSON.stringify({ ...JSON.parse(readFileSync(position_, 'utf8')), blockedReason: 'capture_refused' }), { mode: 0o600 });
  await check('Claude Code, the conversation that stopped', [false], () => say['Claude Code'](1, id));
  text = await statusOf('with a stopped conversation'); mark('status counts it, and says what to do', text.includes('Claude Code: 1 conversations stopped and do not continue. To go on, open a new conversation.'), text);
  await check('Claude Code, a new conversation after that', [true], () => say['Claude Code'](1));

  // Codex takes a new version.
  if (process.env.PROBE_NEWER) {
    await stopServers(); rmSync(join(bin, 'codex')); symlinkSync(process.env.PROBE_NEWER, join(bin, 'codex'));
    await check('Codex, the first conversation of a newer version', null, () => talk(2)); await statusOf('with a newer Codex'); await checked();
    await check('Codex, the newer version', [true, true], () => talk(2)); await statusOf('with the newer Codex, checked');
  }
  for (const row of report.cases) for (const [i, value] of (row.words ?? []).entries()) { const n = times(value), wrong = row.expected && (row.expected[i] ? n !== 1 : n !== 0); console.log(`TIMES ${row.label} ${value}: ${n}${wrong ? ' WRONG' : ''}`); if (wrong && row.ok) mark('exactly once: ' + row.label, false, value + ' ' + n); }
  const end = await patient(newer, 'AGAIN'); console.log(`AGAIN exit ${end.code} ${end.text.slice(-500)}`); mark('setup again', end.code === 0, end.text);
  writeFileSync(out, JSON.stringify(report, null, 2)); await stopServers(); await stopCairn(); model.close(); process.exit(report.cases.every(row => row.ok) ? 0 : 1);
}
if (process.env.PROBE_DISK && !service) {
  const tools = ['Codex', 'Claude Code'], ids = {}, text = async label => { const { code, text } = await setup('status', '--lang', 'en'); console.log(`STATUS ${label}: exit ${code} ${text.slice(0, 1500)}`); };
  await check('Codex, the first conversation', null, () => talk(2));
  for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await status()); await sleep(3000)); await sleep(5000);
  for (const who of tools) if (earlyIds[who]) await check(`${who}, a conversation from before the update`, [true], () => say[who](1, earlyIds[who]));
  for (const who of tools) { await check(`${who}, two turns before`, [true, true], () => say[who](2)); ids[who] = last[who](); }
  await text('before');
  for (const round of ['the other number', 'the next number']) {
    await otherNumber(); await text('on ' + round);
    for (const who of tools) { await check(`${who}, the same conversation on ${round}`, [true], () => say[who](1, ids[who])); await check(`${who}, a new conversation on ${round}`, [true, true], () => say[who](2)); }
  }
  for (const row of report.cases) for (const [i, value] of (row.words ?? []).entries()) { const n = times(value), wrong = row.expected && (row.expected[i] ? n !== 1 : n !== 0); console.log(`TIMES ${row.label} ${value}: ${n}${wrong ? ' WRONG' : ''}`); if (wrong && row.ok) { report.cases.push({ label: 'once: ' + value, ok: false }); console.log('CASE DIFF not exactly once: ' + row.label); } }
  const again = await patient(newer, 'AGAIN'); console.log(`AGAIN exit ${again.code} ${again.text.slice(-500)}`); if (again.code !== 0) { report.cases.push({ label: 'setup again', ok: false }); console.log('CASE DIFF setup again'); }
  await text('at the end'); await stopServers(); await stopCairn(); model.close(); process.exit(report.cases.every(row => row.ok) ? 0 : 1);
}
if (process.env.PROBE_DISK) {
  // The same files on a disk with another number, as after a restart: the command moves the whole home and Codex itself.
  const device = () => statSync(home).dev, times = value => service.saved.filter(text => text.includes(value)).length, last = () => JSON.parse(readFileSync(under(join(codexHome, 'sessions'), /^rollout-.*\.jsonl$/u)[0], 'utf8').split('\n', 1)[0]).payload.id;
  const move = async () => { await stopServers(); await sleep(8000); const old = device(), { code, text } = await run('/bin/bash', [process.env.PROBE_DISK], { cwd: '/' }); console.log(`DISK ${old} -> ${device()} exit ${code} ${text.trim().slice(-600)}`); if (code !== 0 || old === device()) throw new Error('the number did not change'); };
  await check('the first conversation', null, () => talk(2));
  for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await status()); await sleep(3000)); await sleep(5000);
  await check('before, two turns', [true, true], () => talk(2)); const id = last(), said = report.cases.at(-1).words;
  if (process.env.PROBE_OFF) {
    // Cairn's hooks are off for one turn of that conversation. It must never come later.
    const on = readFileSync(config, 'utf8'); writeFileSync(config, on.replace(/\n\[hooks\.state\.[\s\S]*$/u, '\n'), { mode: 0o600 });
    await check('said while the hooks were off', [false], () => talk(1, ['resume', id], { typed: true })); said.push(...report.cases.at(-1).words); await stopServers(); writeFileSync(config, on, { mode: 0o600 });
  }
  await move();
  await check('the same conversation on the other number', [true], () => talk(1, ['resume', id], { typed: true }));
  await check('and once more', [true], () => talk(1, ['resume', id], { typed: true }));
  await check('a new conversation on the other number', [true, true], () => talk(2));
  for (const row of report.cases) for (const value of row.words ?? []) console.log(`TIMES ${row.label} ${value}: ${times(value)}`);
  if (report.cases.some(row => (row.words ?? []).some(value => times(value) > 1))) { console.log('CASE DIFF something was sent twice'); report.cases.push({ label: 'nothing twice', ok: false }); }
  console.log('STATUS disk ' + (await status()).slice(0, 1200)); await stopServers(); model.close(); service?.close(); process.exit(report.cases.every(row => row.ok) ? 0 : 1);
}
if (process.env.PROBE_LATE) {
  // After the upgrade: is what is said to each tool in the database, and in which table of which file?
  const where = value => files(store).flatMap(file => { let db; try { db = new DatabaseSync(file, { readOnly: true });
    return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().filter(({ name }) => db.prepare(`PRAGMA table_info("${name}")`).all().some(({ name: column }) => db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE CAST("${column}" AS TEXT) LIKE ?`).get('%' + value + '%').n)).map(({ name }) => file.slice(store.length + 1).replace(/[0-9a-f-]{30,}/gu, '#') + ' ' + name);
  } catch { return []; } finally { db?.close(); } });
  const tell = label => { for (const row of report.cases.filter(row => row.label === label)) for (const value of row.words ?? []) console.log(`WHERE ${label} ${value}: ${where(value).join(', ') || 'nowhere'}`); };
  await check('Codex, the first conversation', null, () => talk(2));
  for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await status()); await sleep(3000)); await sleep(5000);
  const keeps = !process.env.PROBE_NEVER; await check('Codex, two turns', [keeps, keeps], () => talk(2)); tell('Codex, two turns');
  await check('Claude Code, two turns', [true, true], () => talk(2, [], { program: join(bin, 'claude') })); tell('Claude Code, two turns'); tell('Claude Code, while the upgrade waits');
  console.log('STATUS late ' + (await status()).slice(0, 1800)); console.log('STATUS verbose ' + (await setup('status', '--verbose', '--lang', 'en')).text.slice(0, 2500));
  console.log('AGAIN ' + (await patient(newer, 'AGAIN')).text.slice(-900));
  await run(process.execPath, [memory, 'daemon', 'stop', '--local']); model.close(); service?.close(); process.exit(report.cases.every(row => row.ok) ? 0 : 1);
}
// The first conversation starts Codex's background server, whose program has to pass its check first.
await check('the very first conversation', null, () => talk(2));
for (const end = Date.now() + 60000; Date.now() < end && !/qualification: qualified/u.test(await status()); await sleep(3000)); await sleep(5000);
await check('terminal, two turns', [true, true], () => talk(2));
// What was said while Cairn told this person that Codex is not saved must not come later, also not when that conversation goes on.
if (early) {
  await check('a conversation from before the update, opened again', [true], () => talk(1, ['resume', early], { typed: true }));
  await check('what was said before the update', mac ? before.map(() => false) : null, async () => ({ words: before }));
}
if (claudeCode) await check('Claude Code, two turns', [true, true], () => talk(2, [], { program: join(bin, 'claude') }));
await check('terminal, first question typed', [true], () => talk(1, [], { typed: true }));
await check('codex exec', [false], () => single());
await check('codex e', [false], () => single([], 'e'));
if (process.env.PROBE_SHORT) {
  await check('codex exec resume', [false], async () => { await stopServers(); return single([], 'exec', join(bin, 'codex'), ['resume', '--last']); });
  report.status = await status(); console.log(`STATUS ${asked} ` + report.status.slice(0, 1800)); writeFileSync(out, JSON.stringify(report, null, 2));
  if (mode === 'local') await run(process.execPath, [memory, 'daemon', 'stop', '--local']);
  model.close(); service?.close(); process.exit(report.cases.every(row => row.ok) ? 0 : 1);
}
await check('one-word setting', [true], () => talk(1, ['-c', 'model_reasoning_effort=high']));
await check('resumed in the terminal', [true], () => talk(1, ['resume', '--last'], { typed: true }));
// A program continues the conversation of a person. Its header still says that a person began it.
// Codex refuses that for as long as its background server has the conversation open.
let program;
await check('codex exec resume', [false], async () => { await stopServers(); return program = await single([], 'exec', join(bin, 'codex'), ['resume', '--last']); });
await check('the next turn of the person', [true], () => talk(1, ['resume', '--last'], { typed: true }));
if (program) console.log(`LATER ${asked} the turn of the program is ${saved(program.words[0]) ? 'saved with the next turn of the person' : 'not saved'}`);
await check('a folder with a space in its name', [true], () => talk(1, ['--no-daemon', '-C', spaced]));
const command = { begin: 'exec format error in the synthetic lantern' };
await check('a question that begins with exec', [true], () => talk(1, ['--no-daemon'], command));
// The background server and its manager are children of the program that starts them, and every conversation in the server has it above.
for (const [label, begin] of [['the same question starts the background server', command.begin], ['a question that reads like exec resume starts it', 'exec format error, resume the synthetic lantern']]) {
  await check(label, [true, true], async () => {
    const old = await stopServers(), told = at('tree.json'), row = await talk(2, [], { begin, between: `'${process.execPath}' '${join(here, 'tree.mjs')}' '${codexHome}' '${told}'` });
    const text = readFileSync(told, 'utf8'), { server, manager } = JSON.parse(text);
    if (server.length !== 1 || manager.length !== 1 || [...server, ...manager].some(({ program, word }) => program !== 'codex' || word !== 'exec')) throw new Error('that terminal did not start the server and the manager: ' + text);
    return { ...row, note: `(servers ${old}, then ${servers().length}, started by ${text})` };
  });
}
await check('codex exec starts no background server', [false], async () => {
  await stopServers(); const row = await single();
  if (servers().length) throw new Error('codex exec has started a background server');
  return row;
});
// Without the background server the hooks belong to the program that the person started, with its arguments.
await check('without the background server, two turns', [true, true], () => talk(2, ['--no-daemon']));
const both = { ending: 'please exec nothing and resume nothing' };
await check('both words behind an option without a value', [true], () => talk(1, ['--no-daemon'], both));
await check('both words behind an option with a value', [!mac], () => counted(() => talk(1, ['--no-daemon', '-C', work], both)));
await check('a question that reads like exec resume', [!mac], () => counted(() => talk(1, ['--no-daemon'], { begin: 'exec format error, resume the synthetic lantern' })));
// A tool of codex exec goes on with the conversation of a person, in a terminal or in a server of its own.
// Status counts a conversation once, so each of these needs a new one.
const mine = label => check('a new conversation, ' + label, [true], () => talk(1, ['--no-daemon']));
await mine('for the next case');
await check('a terminal that a program started', [false], () => counted(() => talk(1, ['--no-daemon', 'resume', '--last'], { typed: true, byScript: true })));
const known = () => {
  const list = (folder, found = []) => { for (const entry of readdirSync(folder, { withFileTypes: true })) { const path = join(folder, entry.name); if (entry.isDirectory()) list(path, found); else if (/^rollout-.*\.jsonl$/u.test(entry.name)) found.push(path); } return found; };
  const people = list(join(codexHome, 'sessions')).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).map(path => JSON.parse(readFileSync(path, 'utf8').split('\n', 1)[0]).payload).filter(({ source }) => source === 'cli');
  return people[0].id;
};
const goesOn = options => server(join(bin, 'codex'), async api => {
  const threadId = known(), value = word();
  await api.call('thread/resume', { threadId, cwd: work, approvalPolicy: 'never', sandbox: 'read-only' });
  const { turn } = await api.call('turn/start', { threadId, input: [{ type: 'text', text: `The synthetic lantern is ${value}.`, text_elements: [] }] });
  await api.wait('turn/completed', note => note.turn.id === turn.id); await sleep(4000);
  return { words: [value] };
}, options);
await mine('for the server');
let other;
await check('a server that a program started', [false], () => counted(async () => { const row = await goesOn({ byScript: true }); [other] = row.words; return row; }));
await check('the same server without that program', [true], () => goesOn());
console.log('LATER what that program had asked: saved ' + Number(Boolean(other) && saved(other)));
for (const [label, program] of others.map(value => [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)])) {
  if (!existsSync(program)) { console.log('SKIP', label); continue; }
  await check(label + ' like the editor, two turns', [true, true], () => editor(program, 2));
  await check(label + ' in the terminal', [true], () => talk(1, [], { program }));
  await check(label + ' exec', [false], () => single([], 'exec', program));
}
if (mode === 'cloud') {
  service.pause({ paused: true, generation: 1, enforced: true });
  await check('paused on the website', [false], () => talk(1));
  service.pause({ paused: false, generation: 1, enforced: true });
  await check('resumed on the website', [true], () => talk(1));
}
if (process.env.PROBE_NATIVE) {
  // Codex replaces its own program while a conversation is open. What was not saved then comes with the next start.
  const native = process.env.PROBE_NATIVE, copy = native + '.new';
  copyFileSync(native, copy); chmodSync(copy, 0o755);
  let words;
  await check('program replaced, background server', [true, true], () => talk(2, [], { between: `cp '${copy}' '${copy}2' && mv '${copy}2' '${native}'` }));
  // The new program gets its check first, so that the next case is about the replacement alone.
  await check('the new program, first conversation', null, () => talk(1, ['--no-daemon'])); await sleep(12000);
  await check('program replaced during the conversation', mac ? [true, false] : [true, true], async () => {
    // With a background server open, a terminal does not have to run the hooks itself.
    await stopServers(); const told = at('status.txt');
    const row = await talk(2, ['--no-daemon'], { between: `mv '${copy}' '${native}' && '${process.execPath}' '${memory}' status --lang en > '${told}' 2>&1` }); ({ words } = row);
    const open = Number(/still run the version from before an update: (\d+)/u.exec(readFileSync(told, 'utf8').replace(/\s+/gu, ' '))?.[1] ?? 0);
    if (open !== Number(mac)) throw new Error('status named ' + open + ' programs from before the update: ' + clean(readFileSync(told, 'utf8')).slice(-900));
    return { ...row, note: `(status named ${open})` };
  });
  await sleep(25000);
  await check('the same conversation, opened again', [true], () => talk(1, ['resume', '--last'], { typed: true }));
  if (words) console.log(`LATER ${mode} the turn after the replacement is ${saved(words[1]) ? 'saved now' : 'not saved'}`);
}
if (mode === 'local') {
  await setup('config', '--local-capture', 'off', '--client', 'codex', '--lang', 'en');
  await check('saving turned off', [false], () => talk(1));
}
if (mac) {
  // How ps shows arguments with several lines, a tab and other languages. Synthetic words only.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', 'one\ntwo\tthree 四 é'], { stdio: 'ignore' }); await sleep(800);
  const { stdout } = spawnSync('/bin/ps', ['-ww', '-o', 'pid=,lstart=,args=', '-p', String(child.pid)], { encoding: 'utf8', env: { LC_CTYPE: 'en_US.UTF-8', LC_TIME: 'C' } });
  console.log('PS ' + JSON.stringify(stdout.slice(stdout.indexOf('20000)') + 7))); child.kill();
}
report.status = await status();
report.unclear = unclear(report.status); report.routes = service && [...new Set(service.routes)];
console.log(`STATUS ${mode} ` + report.status.slice(0, 1800));
console.log(`SEEN ${mode} ` + JSON.stringify(seen()));
writeFileSync(out, JSON.stringify(report, null, 2));
if (mode === 'local') await run(process.execPath, [memory, 'daemon', 'stop', '--local']);
model.close(); service?.close();
process.exit(report.cases.every(row => row.ok) ? 0 : 1);
