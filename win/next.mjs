// The next release on Windows, from the packed installer to what is saved: real setup, real Claude Code and Codex in a real terminal, a stand-in model and a stand-in memory service.
// Usage: node next.mjs <packed installer.tgz> <earlier installer.tgz> <folder of npm's claude.cmd and codex.cmd> <python> [old-node]
// No account, no key, synthetic words only. Each person has a home of their own.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as standIn from './servers.mjs';
const [tgz, earlier, bin, python, only] = process.argv.slice(2), here = dirname(fileURLToPath(import.meta.url)), sleep = ms => new Promise(done => setTimeout(done, ms));
const root = join(realpathSync.native(homedir()), `next ${Date.now()}`), system = process.env.SystemRoot, system32 = join(system, 'System32'), key = 'not-a-real-key-000000000000'; mkdirSync(root);
for (const [name, file] of [['new', tgz], ['old', earlier]]) { const to = join(root, name); mkdirSync(to); copyFileSync(file, join(to, 'x.tgz')); if (spawnSync(join(system32, 'tar.exe'), ['-xzf', 'x.tgz'], { cwd: to }).status !== 0) throw new Error('does not unpack: ' + name); }
const now = join(root, 'new/package/bin/memory.mjs'), before = join(root, 'old/package/bin/memory.mjs'), model = await standIn.model(), service = await standIn.cairn(), flags = ['--cloud', '--endpoint', service.url, '--no-browser'], later = ['--cloud', '--no-browser']; // The address is kept with the sign-in.
const keep = ['SystemRoot', 'windir', 'COMSPEC', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PSModulePath', 'OS'];
let serial = 0, red = 0;
const clean = text => [root, JSON.stringify(root).slice(1, -1), root.replaceAll('\\', '/')].reduce((all, name) => all.replaceAll(name, '$ROOT'), String(text ?? '')).replace(/synthetic-token-[a-f0-9]+/gu, '$TOKEN');
function person(name) {
  const home = join(root, name), work = join(home, 'work'), temp = join(home, 'AppData/Local/Temp'), codexHome = join(home, '.codex');
  for (const path of [work, temp, codexHome, join(home, 'AppData/Roaming')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: Object.fromEntries([work, work.replaceAll('\\', '/')].map(path => [path, { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true }])) }));
  writeFileSync(join(codexHome, 'config.toml'), ['model = "synthetic-offline"', 'model_provider = "offline"', 'approval_policy = "never"', 'sandbox_mode = "read-only"', 'check_for_update_on_startup = false',
    '[model_providers.offline]', 'name = "Offline"', `base_url = "http://127.0.0.1:${model.port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', `[projects.${JSON.stringify(work)}]`, 'trust_level = "trusted"', ''].join('\n'));
  const env = { ...Object.fromEntries(keep.filter(name => process.env[name]).map(name => [name, process.env[name]])), USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'), TEMP: temp, TMP: temp, CODEX_HOME: codexHome,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`, ANTHROPIC_API_KEY: key, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    PATH: [bin, dirname(process.execPath), system32, system, join(system32, 'WindowsPowerShell/v1.0'), join(process.env.ProgramFiles, 'Git/cmd'), join(process.env.ProgramFiles, 'PowerShell/7')].join(';') };
  return { name, home, work, env };
}
const run = (who, file, args, { extra = {}, timeout = 420000 } = {}) => new Promise(done => {
  const child = spawn(file, args, { cwd: who.work, env: { ...who.env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); let text = '';
  for (const stream of [child.stdout, child.stderr]) { stream.setEncoding('utf8'); stream.on('data', part => { text += part; }); }
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  child.on('error', error => { text += error.code; }); child.on('close', code => { clearTimeout(timer); done({ code, text: clean(text) }); });
});
const term = (who, args, extra) => run(who, python, [join(here, 'term.py'), ...args], { extra: { ...extra, PYTHONUTF8: '1' } });
async function setup(who, program, args, { waits = false, show = 1700 } = {}) {
  const began = Date.now(), { code, text } = await term(who, ['answer', process.execPath, program, ...args, '--lang', 'en'], { DISABLE_AUTOUPDATER: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '', ...(waits ? {} : { CI: '1' }) }), plain = text.replace(/\s+/gu, ' '), seconds = Math.round((Date.now() - began) / 1000);
  console.log(`\nRAN ${who.name} | ${program === now ? 'new' : 'old'} ${clean(args.join(' '))} | exit ${code} | ${seconds} s\n   ${plain.slice(-show)}`);
  return { code, text: plain, seconds };
}
const told = (label, ok, note = '') => { if (!ok) red += 1; console.log(`CASE ${ok ? 'ok  ' : 'DIFF'} ${label}${ok ? '' : ' | ' + String(note).slice(-1200)}`); };
const word = () => 'lantern' + 'abcdefghijklmnopqrstuvwxyz'[serial % 26] + 'word' + String(++serial).padStart(3, '0'), saved = value => service.saved.filter(text => text.includes(value)).length, spoken = [];
const under = (folder, match, found = []) => { for (const entry of existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : []) { const path = join(folder, entry.name); if (entry.isDirectory()) under(path, match, found); else if (match.test(entry.name)) found.push(path); } return found.sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs); };
async function talk(who, program, expected, label, options = []) {
  const words = expected.map(word), questions = words.map(value => `The synthetic lantern is ${value}, please exec nothing.`); spoken.push(...words.map((value, i) => [label, value, expected[i]]));
  const { code, text } = await term(who, ['talk', JSON.stringify(questions), who.env.COMSPEC ?? join(system32, 'cmd.exe'), '/d', '/c', join(bin, program + '.cmd'), ...options, ...(options.length ? [] : [questions[0]])], options.length ? { TALK_TYPED: '1' } : {});
  let answer; try { answer = JSON.parse(text.trim().split('\n').pop()); } catch { return told(label, false, `the terminal ended early: ${code} ${text.slice(-600)}`); }
  if (answer.answered !== words.length) return told(label, false, 'not every question was answered: ' + JSON.stringify(answer));
  for (const end = Date.now() + 30000; Date.now() < end && !words.every((value, i) => !expected[i] || saved(value)); await sleep(500)); await sleep(3000);
  told(`${label} | wanted ${expected.map(Number).join('')} | saved ${words.map(value => Number(saved(value) > 0)).join('')}`, words.every((value, i) => saved(value) === Number(expected[i])), JSON.stringify({ times: words.map(saved), routes: [...new Set(service.routes)].slice(-14) }));
}
const conversation = who => under(join(who.home, '.claude/projects'), /^[0-9a-f-]{36}\.jsonl$/u)[0].split('\\').pop().slice(0, -6);
const settings = who => { try { const { enabledPlugins, extraKnownMarketplaces } = JSON.parse(readFileSync(join(who.home, '.claude/settings.json'), 'utf8')); return JSON.stringify({ enabledPlugins, extraKnownMarketplaces }); } catch (error) { return error.code; } };
const status = async who => { const row = await setup(who, now, ['status']); return row.text; };
const finish = () => { model.close(); service.close(); console.log(`RESULT ${red} wrong`); process.exit(red ? 1 : 0); };

const anna = person('anna');
for (const name of ['claude', 'codex']) console.log('VERSION ' + (await run(anna, join(system32, 'cmd.exe'), ['/d', '/c', join(bin, name + '.cmd'), '--version'])).text.trim());
if (only === 'old-node') {
  const { code, text } = await setup(anna, now, ['setup', ...flags]);
  told('a Node that cannot save on this Windows is named, and nothing is installed', code !== 0 && text.includes('This Node.js version has a problem on your Windows') && !/enabledPlugins/u.test(settings(anna)), text); finish();
}
// From the published release to the next one.
const old = await setup(anna, before, ['setup', ...flags]); told('the published release is set up', old.code === 0, old.text); console.log('SETTINGS ' + settings(anna));
await talk(anna, 'claude', [true, true], 'published release, Claude Code, two turns'); const id = conversation(anna);
await talk(anna, 'codex', [false], 'published release, Codex');
const next = await setup(anna, now, ['setup', ...later], { show: 3500 }); told('the next release is set up over it', next.code === 0, next.text); console.log('SETTINGS ' + settings(anna));
told('the plugin updates by itself from now on', /"autoUpdate":true/u.test(settings(anna)), settings(anna));
await talk(anna, 'claude', [true, true], 'next release, Claude Code, two turns');
await talk(anna, 'claude', [true], 'next release, the conversation from before goes on', ['--resume', id]);
await talk(anna, 'codex', [false], 'next release, Codex: only the tools');
console.log('STATUS ' + (await status(anna)).slice(0, 2500));
const again = await setup(anna, now, ['setup', ...later]); told('setup again', again.code === 0, again.text);
// Only measured: this release names a command for the memory tools of Codex on Windows. What does it do there?
const tools = await setup(anna, now, ['setup', ...flags, '--client', 'codex'], { show: 2500, waits: true });
const list = await run(anna, join(system32, 'cmd.exe'), ['/d', '/c', join(bin, 'codex.cmd'), 'mcp', 'list']); console.log(`NOTE setup --client codex: exit ${tools.code}, Codex has the tools ${/cairn/u.test(list.text)}, names itself again ${tools.text.includes('Run directly: npx @cairn-ink/memory setup --client codex')}`);
await talk(anna, 'codex', [false], 'next release, Codex with the tools'); await talk(anna, 'claude', [true], 'after that, Claude Code');
// Local mode does not work on Windows. Without anything else on the computer, setup says so at once.
const WSL = 'Local memory does not support native Windows yet. Use WSL.', lee = person('lee');
const alone = await setup(lee, now, ['setup', '--local']); told('local mode is refused, and says what to use', alone.code !== 0 && alone.text.includes(WSL) && settings(lee) === 'ENOENT', alone.text);

// For the first time, in a home with other letters. Setup waits for the first words, and sees them.
const ming = person('王 小明'); const first = setup(ming, now, ['setup', ...flags, '--client', 'claude'], { waits: true, show: 3500 }); let done; first.then(row => { done = row; });
for (const end = Date.now() + 240000; Date.now() < end && !done && !/cairn-memory@cairn-memory":true/u.test(settings(ming)); await sleep(1000)); await sleep(40000);
told('setup is still waiting', !done, done?.text); await talk(ming, 'claude', [true], 'the first words while setup waits');
const row = await first; told(`setup says that they arrived, after ${row.seconds} s`, row.code === 0 && row.text.includes('Got it. Claude Code is connected to Cairn.'), row.text); console.log('SETTINGS ' + settings(ming));
await talk(ming, 'claude', [true, true], 'first install, two turns');
console.log('STATUS ' + (await status(ming)).slice(0, 2500));
for (const [label, value, expected] of spoken) if (saved(value) !== Number(expected)) told(`exactly once: ${label}`, false, `${value} ${saved(value)}`);
// Last, only measured: with cloud memory on the computer, what does each release say about local mode, and where does that lead?
for (const program of [before, now]) { const { text } = await setup(anna, program, ['setup', '--local']); console.log(`NOTE ${program === now ? 'new' : 'old'}: local mode beside cloud memory names WSL: ${text.includes(WSL)}, tells to remove the plugin first: ${text.includes('plugin uninstall')}`); }
finish();
