// Runs one real Codex conversation in a home of its own and prints what the hook recorded.
// Usage: node run.mjs <label> <program or name on PATH> <exec|screen|resume> [home of an earlier run] -- <codex options...> [prompt=...]
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { standIn } from './model.mjs';
const cut = process.argv.indexOf('--'), [label, codex, mode, earlier] = process.argv.slice(2, cut), extra = process.argv.slice(cut + 1), here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.env.PROBE_BASE, 'run-' + (earlier ?? label)), home = join(root, 'home'), codexHome = join(home, '.codex'), work = join(root, 'work'), out = join(root, `facts-${label}.jsonl`);
if (!earlier) rmSync(root, { recursive: true, force: true });
for (const path of [codexHome, work]) mkdirSync(path, { recursive: true, mode: 0o700 });
const model = await standIn(), q = value => `'${value}'`;
writeFileSync(join(codexHome, 'config.toml'), ['model = "synthetic-offline"', 'model_provider = "offline"', 'approval_policy = "never"', 'sandbox_mode = "read-only"', 'check_for_update_on_startup = false',
  '[model_providers.offline]', 'name = "Offline"', `base_url = "http://127.0.0.1:${model.port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
  '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', '[features]', 'hooks = true', `[projects.${JSON.stringify(work)}]`, 'trust_level = "trusted"', ''].join('\n'), { mode: 0o600 });
const hooks = {}; for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) hooks[event] = [{ hooks: [{ type: 'command', timeout: 60, command: [process.execPath, join(here, 'host.mjs'), out, event].map(q).join(' ') }] }];
writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks }, null, 2), { mode: 0o600 });
const env = { ...Object.fromEntries(['SHELL', 'TMPDIR', 'PROBE_BETWEEN'].filter(name => process.env[name]).map(name => [name, process.env[name]])), HOME: home, CODEX_HOME: codexHome, PATH: [process.env.PROBE_FIRST, dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter), LANG: 'en_US.UTF-8', TERM: 'xterm-256color', PROBE_ROOT: root };
const facts = () => existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const prompt = (extra.find(value => value.startsWith('prompt=')) ?? 'prompt=Synthetic question one.').slice(7), options = extra.filter(value => !value.startsWith('prompt='));
const command = mode === 'exec' || mode === 'e' ? [codex, ...options, mode, '--dangerously-bypass-hook-trust', '--skip-git-repo-check', prompt] :
  mode === 'resume' ? [codex, ...options, 'exec', '--dangerously-bypass-hook-trust', '--skip-git-repo-check', 'resume', '--last', prompt] :
  [process.env.PROBE_PYTHON ?? 'python3', join(here, 'screen.py'), out, codex, ...options, '--dangerously-bypass-hook-trust', prompt];
const t = performance.now(), child = spawn(command[0], command.slice(1), { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
let text = ''; child.stdout.on('data', d => { text += d; }); child.stderr.on('data', d => { text += d; });
const timer = setTimeout(() => child.kill(), 240000), code = await new Promise(done => { child.on('error', e => done(e.code)); child.on('close', done); }); clearTimeout(timer);
await new Promise(done => setTimeout(done, 1000));
console.log(`RESULT ${label} | exit ${code} after ${Math.round(performance.now() - t)} ms | model requests ${model.seen.length} | hooks ${facts().map(f => f.event).join(',')}`);
for (const fact of facts()) console.log(`  CHECK ${label} ${fact.event} ${JSON.stringify(fact.checks)}`);
for (const fact of facts().filter((f, i, all) => i === 0 || f.event === 'Stop' && i === all.length - 1)) console.log(`  FACT ${label} ${JSON.stringify(fact)}`);
if (!facts().length || mode === 'screen') console.log('  OUTPUT ' + JSON.stringify(text.replaceAll(root, '$ROOT').slice(-1500)));
model.close(); process.exit(0);
