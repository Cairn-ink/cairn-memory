// One computer with the plugin, and a stand-in for the claude command.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

const scripts = process.env.CAIRN_CAPTURE_TEST_HOOK ? dirname(process.env.CAIRN_CAPTURE_TEST_HOOK) :
  fileURLToPath(new URL('../scripts/', import.meta.url));
const script = name => join(scripts, name);
// Keeps the plugin's saved options in a file beside it, as Claude Code does.
const CLAUDE = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const own = path.basename(__filename) === "plugin.js", dir = own ? process.env.SYNTHETIC_CLAUDE : path.dirname(process.argv[1]);
const store = path.join(dir, "options.json"), args = own ? ["plugin", ...process.argv.slice(2)] : process.argv.slice(2);
const input = fs.readFileSync(0, "utf8"), options = JSON.parse(fs.readFileSync(store, "utf8"));
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ args, cwd: process.cwd(), token: Boolean(process.env.CLAUDE_PLUGIN_OPTION_API_TOKEN) }) + "\\n");
if (args[1] === "list") console.log("[]");
else if (args.includes("--json")) console.log(JSON.stringify({ configured: Object.keys(options) }));
else if (args.includes("--values-stdin")) fs.writeFileSync(store, JSON.stringify({ ...options, ...JSON.parse(input) }));
`;

export async function computer(t, { used = false, saved = {}, onPath = true } = {}) {
  const workspace = createTestWorkspace(t, { prefix: 'missing-token-' });
  const data = join(workspace.path, 'data'), bin = join(workspace.path, 'bin'), project = join(workspace.path, 'project');
  for (const directory of [data, bin, project]) await mkdir(directory, { mode: 0o700 });
  await writeFile(join(bin, 'package.json'), '{"type":"commonjs"}');
  await writeFile(join(bin, 'claude'), CLAUDE);
  await chmod(join(bin, 'claude'), 0o755);
  await writeFile(join(bin, 'options.json'), JSON.stringify(saved));
  // A save or recall with a token leaves both. Another client that shares the
  // folder can leave the key alone.
  if (used) await writeFile(join(data, 'project-key'), 'synthetic', { mode: 0o600 });
  if (used === true) await mkdir(join(data, 'sessions'), { mode: 0o700 });
  const base = { PATH: onPath ? bin : join(workspace.path, 'nothing-here'), HOME: workspace.path, CLAUDE_PLUGIN_DATA: data,
    CLAUDE_PLUGIN_OPTION_API_ENDPOINT: 'http://127.0.0.1:9', CLAUDE_PLUGIN_OPTION_TELEMETRY: 'false', LANG: 'en_US.UTF-8' };
  const run = async (name, args, env = {}, cwd = project) => {
    const child = spawn(process.execPath, [script(name), ...args], { cwd, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ session_id: 'synthetic', transcript_path: join(project, 'synthetic.jsonl'), cwd: project,
      source: 'startup', prompt: 'Synthetic prompt' }));
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0); assert.equal(stderr, '');
    return stdout;
  };
  // A running session whose program is Node. Started in the plugin's data
  // folder with "plugin list", Node runs the plugin.js that stands there.
  let session;
  const program = async () => {
    if (!session) {
      session = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      t.after(() => session.kill());
      await new Promise((resolve, reject) => { session.once('spawn', resolve); session.once('error', reject); });
    }
    await writeFile(join(data, 'package.json'), '{"type":"commonjs"}');
    await writeFile(join(data, 'plugin.js'), CLAUDE);
    return { CLAUDE_PID: String(session.pid), SYNTHETIC_CLAUDE: bin };
  };
  return { data, bin, project, run, program,
    start: async env => {
      const said = await run('hook.mjs', ['start-boundary'], env);
      assert.equal(await run('hook.mjs', ['start'], env), '', 'only one of the two start hooks speaks');
      return said && JSON.parse(said);
    },
    calls: async () => existsSync(join(bin, 'calls.log')) ?
      (await readFile(join(bin, 'calls.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)) : [],
    options: async () => JSON.parse(await readFile(join(bin, 'options.json'), 'utf8')),
    // Moves the time of the last notice back.
    age: ms => { const at = (Date.now() - ms) / 1000; return utimes(join(data, 'automatic-memory-reminder'), at, at); } };
}
export const on = { CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'true' }, token = { CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token' };
