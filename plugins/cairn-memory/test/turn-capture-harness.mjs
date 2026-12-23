// A computer with the plugin, a stand-in Cairn and one conversation. Every hook
// runs as its own process, as in Claude Code.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { captureCursorPath } from '../lib/capture-cursor.mjs';

export const plugin = fileURLToPath(new URL('../', import.meta.url));
export const recorded = {};
for (const line of readFileSync(new URL('./fixtures/claude-2.1.356-during-turn.jsonl', import.meta.url), 'utf8').trimEnd().split('\n')) {
  const record = JSON.parse(line);
  (recorded[record.sessionId.replace('synthetic-', '')] ??= []).push(record);
}
export const jsonl = records => records.map(record => JSON.stringify(record) + '\n').join('');
export const bytes = records => Buffer.byteLength(jsonl(records));
let serial = 0;
export const user = (content, extra = {}) => ({ type: 'user', uuid: `synthetic-user-${++serial}`, timestamp: new Date().toISOString(),
  entrypoint: 'cli', promptSource: 'typed', origin: { kind: 'human' }, message: { role: 'user', content }, ...extra });
export const assistant = (text, stop_reason = 'end_turn', extra = {}) => ({ type: 'assistant', uuid: `synthetic-assistant-${++serial}`,
  timestamp: new Date().toISOString(), entrypoint: 'cli', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason }, ...extra });
export const now = records => structuredClone(records).map(record => ({ ...record, timestamp: new Date().toISOString() }));

const windows = ['--import', new URL('./fixtures/pause-native-preload.mjs', import.meta.url).href];
export async function computer(t, { portable = false } = {}) {
  const workspace = createTestWorkspace(t, { prefix: 'turn-capture-' });
  const dataDir = join(workspace.path, 'data'), transcript = join(workspace.path, 'transcript.jsonl');
  await mkdir(dataDir, { mode: 0o700 });
  // `up` false fails only the saves, `offline` every request.
  const f = { dataDir, transcript, bodies: [], tokens: [], requests: 0, up: true, offline: false, plugin, session: 'synthetic-session' };
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    f.requests += 1;
    await f.before?.(request, text);
    if (f.offline) { response.destroy(); return; }
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/memory/pause-state') { response.end('{"paused":false,"generation":0,"enforced":true}'); return; }
    if (request.url === '/api/memory/capture') {
      f.bodies.push(JSON.parse(text)); f.tokens.push(request.headers.authorization.split(' ')[1]);
      if (!f.up) { response.writeHead(503); response.end('{}'); return; }
    }
    response.end(request.url === '/api/memory/recall' ? '{"memories":[]}' : '{"duplicate":false,"memoryCount":0}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const run = async (script, args, input, env = {}) => {
    const child = spawn(process.execPath, [...(portable ? windows : []), join(f.plugin, 'scripts', script), ...args], { stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: workspace.path, CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`, CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token',
        CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'true', CLAUDE_PLUGIN_OPTION_TELEMETRY: 'false', ...env } });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let output = '';
    child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk);
    // What happens while this hook has started and gets no further.
    const { meanwhile } = f;
    if (meanwhile) { f.meanwhile = undefined; await new Promise(resolve => setTimeout(resolve, 300)); await meanwhile(); }
    child.stdin.end(JSON.stringify({ session_id: f.session, transcript_path: transcript, cwd: '/synthetic/project', ...input }));
    assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }), 0, output);
    return output;
  };
  Object.assign(f, {
    workspace, run,
    start: (source = 'startup', env) => run('hook.mjs', ['start-boundary'], { hook_event_name: 'SessionStart', source }, env),
    ask: (env, more) => run('hook.mjs', ['recall'], { hook_event_name: 'UserPromptSubmit', prompt: 'Synthetic prompt', ...more }, env),
    write: records => appendFile(transcript, jsonl(records)),
    launch: (hook_event_name = 'Stop', env, more) => run('launch-capture.mjs', [], { hook_event_name, ...more }, env),
    // What the launcher hands to its worker, which can start much later.
    save: async (turn_size, hook_event_name = 'Stop', env, more) => run('hook.mjs', ['capture-detached'],
      { capture_generation: await f.generation(), turn_size, hook_event_name, ...more }, env),
    generation: () => readFile(join(dataDir, 'control.json'), 'utf8').then(text => JSON.parse(text).generation, () => 'initial'),
    state: async () => JSON.parse(await readFile(captureCursorPath(dataDir, f.session), 'utf8')),
    texts: () => f.bodies.map(body => body.messages.map(({ content }) => content)),
    // The launcher's worker runs on its own. It is done when nothing is owed any more.
    settled: async () => { for (let i = 0; i < 800; i++) {
      if (!(await readdir(join(dataDir, 'capture-due')).catch(() => [])).length) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    } assert.fail('the save never finished'); },
  });
  return f;
}
