// The plugin remembers that the service offers the compact form, on Windows too, where folders and files have no owner-only modes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

const hook = fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url));
const preload = new URL('./fixtures/pause-native-preload.mjs', import.meta.url).href;

async function computer(t, { windows }) {
  const workspace = createTestWorkspace(t, { prefix: 'context-read-windows-' });
  const data = join(workspace.path, 'data'), folder = join(data, 'hosted-context-read');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(data, 0o700);
  await chmod(folder, 0o777); // What Windows says of every folder.
  const asked = [];
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    const route = request.url.split('/').at(-1);
    response.setHeader('content-type', 'application/json');
    if (route === 'pause-state') return response.end('{"paused":false,"generation":0,"enforced":true}');
    asked.push(route);
    if (route === 'recall') response.setHeader('x-cairn-context-read', '1');
    response.end(JSON.stringify(route === 'context-read' ? { mode: 'semantic', memories: [] } : { memories: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { PATH, SystemRoot, TEMP, TMP } = process.env;
  const ask = async () => {
    const child = spawn(process.execPath, [...(windows ? ['--import', preload] : []), hook, 'recall'], {
      env: { PATH, ...(SystemRoot ? { SystemRoot, TEMP, TMP } : {}), HOME: workspace.path, USERPROFILE: workspace.path, CLAUDE_PLUGIN_DATA: data,
        CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`, CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token',
        CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'true', CLAUDE_PLUGIN_OPTION_TELEMETRY: 'false' },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let stderr = '';
    child.stderr.on('data', chunk => stderr += chunk);
    child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'synthetic-session', cwd: workspace.path,
      transcript_path: join(workspace.path, 'transcript.jsonl'), prompt: 'Where is the synthetic kettle?' }));
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0, stderr); assert.equal(stderr, '');
  };
  return { asked, ask, files: async () => Promise.all((await readdir(folder)).map(async name => [name, await readFile(join(folder, name), 'utf8')])) };
}

test('Windows: after the first offer, the compact form is asked for', async t => {
  const f = await computer(t, { windows: true });
  await f.ask();
  assert.deepEqual(f.asked, ['recall']);
  const [[name, text], ...more] = await f.files();
  assert.deepEqual(more, []); // No temporary file stays behind.
  assert.match(name, /^[0-9a-f]+\.json$/);
  assert.ok(Date.parse(JSON.parse(text).available_until) > Date.now());
  assert.doesNotMatch(text, /kettle|synthetic/); // Neither the words nor the token.
  // A hook never waits for this file, so on a busy computer one question may still go the plain way.
  for (let n = 0; n < 4 && f.asked.at(-1) !== 'context-read'; n++) await f.ask();
  assert.equal(f.asked.at(-1), 'context-read');
});

test('macOS and Linux: a folder that others can open is not used', { skip: process.platform === 'win32' }, async t => {
  const f = await computer(t, { windows: false });
  await f.ask();
  await f.ask();
  assert.deepEqual(f.asked, ['recall', 'recall']);
  assert.deepEqual(await f.files(), []);
});
