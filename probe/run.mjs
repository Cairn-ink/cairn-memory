// Runs one real Codex session in a home of its own and prints what the hooks recorded. Usage: node run.mjs <codex program> <mode exec|screen> [python] [command form for Windows: outer|plain|field|inner|amp|wrap]
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { standIn } from './model.mjs';
const [codex, mode, python = 'python3', form = 'outer'] = process.argv.slice(2), here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.env.PROBE_BASE ?? '.', (['amp', 'wrap'].includes(form) ? 'codex probe ' : 'codex-probe-') + mode + '-' + form), home = join(root, 'home'), codexHome = join(home, '.codex'), work = join(root, 'work'), out = join(root, 'facts.jsonl');
rmSync(root, { recursive: true, force: true }); for (const path of [codexHome, work]) mkdirSync(path, { recursive: true, mode: 0o700 });
const model = await standIn(), windows = process.platform === 'win32', q = value => windows ? `"${value}"` : `'${value}'`;
const quoted = value => JSON.stringify(value);
writeFileSync(join(codexHome, 'config.toml'), ['model = "synthetic-offline"', 'model_provider = "offline"', 'approval_policy = "never"', 'sandbox_mode = "read-only"', 'check_for_update_on_startup = false',
  '[model_providers.offline]', 'name = "Offline"', `base_url = "http://127.0.0.1:${model.port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
  '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', '[features]', 'hooks = true', `[projects.${quoted(work)}]`, 'trust_level = "trusted"', ''].join('\n'), { mode: 0o600 });
// cmd.exe /C removes the first and the last quote when the text starts with one: "outer" adds a pair for it to remove, "plain" has none, "field" puts the Windows text in a field of its own.
// Codex starts Windows hooks with PowerShell when it finds it: a quoted program needs "&" in front (amp). "wrap" starts a small .cmd file, which cmd.exe understands too.
const commands = parts => { const quotedParts = parts.map(q).join(' '); if (!windows) return { command: quotedParts }; const outer = '"' + quotedParts + '"';
  if (form === 'amp') return { command: '& ' + quotedParts };
  if (form === 'wrap') { const file = join(root, 'hook ' + parts.at(-1) + '.cmd'); writeFileSync(file, '@' + quotedParts + '\r\n'); return { command: `cmd.exe /d /c "${file}"` }; }
  return form === 'plain' ? { command: parts.join(' ') } : form === 'field' ? { command: 'false', command_windows: outer } : form === 'inner' ? { command: quotedParts } : { command: outer }; };
const script = windows && ['amp', 'wrap'].includes(form) ? join(root, 'hook file.mjs') : join(here, 'hook.mjs'); if (script !== join(here, 'hook.mjs')) copyFileSync(join(here, 'hook.mjs'), script);
const hooks = {}; for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) hooks[event] = [{ hooks: [{ type: 'command', timeout: 60, ...commands([process.execPath, script, out, event]) }] }];
writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks }, null, 2), { mode: 0o600 });
const keep = windows ? ['SystemRoot', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'] : ['SHELL', 'TMPDIR'];
const env = { ...Object.fromEntries(keep.filter(name => process.env[name]).map(name => [name, process.env[name]])), HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
  CODEX_HOME: codexHome, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), LANG: 'C.UTF-8', TERM: 'xterm-256color', PROBE_ROOT: root };
const facts = () => existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const command = mode === 'exec' ? [codex, 'exec', '--dangerously-bypass-hook-trust', '--skip-git-repo-check', 'Synthetic question one.'] :
  [python, join(here, 'screen.py'), out, codex, '--dangerously-bypass-hook-trust', 'Synthetic question one.'];
const t = performance.now(), child = spawn(command[0], command.slice(1), { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
let text = ''; child.stdout.on('data', d => { text += d; }); child.stderr.on('data', d => { text += d; });
const timer = setTimeout(() => child.kill(), 240000), code = await new Promise(done => { child.on('error', e => done(e.code)); child.on('close', done); }); clearTimeout(timer);
await new Promise(done => setTimeout(done, 5000));
console.log(`RESULT ${mode} ${windows ? form : ''} exit ${code} after ${Math.round(performance.now() - t)} ms; model requests ${model.seen.length}; hooks ${facts().map(f => f.event).join(',')}`);
for (const fact of facts()) console.log('FACT ' + JSON.stringify(fact));
if (facts().length < 4) console.log('OUTPUT ' + JSON.stringify(text.replaceAll(root, '$ROOT').slice(-3000)));
model.close(); process.exit(0);
