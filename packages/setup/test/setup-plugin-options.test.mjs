// Setup turns on automatic memory only where the plugin has that option.
// Plugin 0.3.12 has no automatic_memory option, and Claude Code refuses the
// whole save, token included, when a value names an option the plugin lacks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

const moduleURL = new URL('../lib/setup.mjs', import.meta.url).href;
const endpoint = 'http://127.0.0.1:9';
const token = 'synthetic-plugin-options-token';

const schemas = {
  '0.3.12': ['api_endpoint', 'api_token', 'telemetry', 'context_read', 'pairing_record'],
  '0.3.13': ['automatic_memory', 'api_endpoint', 'api_token', 'telemetry', 'context_read', 'pairing_record'],
};

async function runSetup(t, pluginOptions) {
  const workspace = createTestWorkspace(t, { prefix: 'cairn-setup-options-' });
  const bin = join(workspace.path, 'bin'); mkdirSync(bin);
  const calls = join(workspace.path, 'calls.jsonl'); writeFileSync(calls, '');
  const state = join(workspace.path, 'state.json');
  writeFileSync(state, JSON.stringify({ pluginOptions }));
  writeFileSync(join(bin, 'claude'),
    `#!${process.execPath}\n${readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8')}`, { mode: 0o755 });
  const harness = join(workspace.path, 'harness.mjs');
  // The credential check answers 404, so setup saves the token unverified
  // without a network request.
  writeFileSync(harness, `import { main } from ${JSON.stringify(moduleURL)};
    process.exitCode = await main(process.argv.slice(2), { disableLocalMode: true, interactive: true,
      authOptions: { request: async () => ({ status: 404 }) },
      prompt: async (question, options) => options?.secret ? ${JSON.stringify(token)} : '',
      browse: async () => { throw new Error('no browser in this test'); } });`);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [harness, 'setup', '--manual-token', '--no-browser', '--endpoint', endpoint], {
      cwd: workspace.path, stdio: ['ignore', 'pipe', 'pipe'],
      env: { LANG: 'en_US.UTF-8', PATH: bin, HOME: workspace.path, FAKE_CALLS: calls, FAKE_STATE: state },
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('setup deadline')); }, 20000);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  const recorded = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { ...result, saves: recorded.filter(call => call.args.includes('--values-stdin')),
    state: JSON.parse(readFileSync(state, 'utf8')) };
}

test('setup with plugin 0.3.12 saves the token and endpoint without automatic_memory', async t => {
  const r = await runSetup(t, schemas['0.3.12']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.saves.map(call => call.keys), [['api_endpoint', 'api_token']]);
  assert.equal(r.state.configured, true);
  assert.equal(r.state.tokenReceived, true);
  assert.equal(r.state.endpoint, endpoint);
});

test('setup with plugin 0.3.13 saves the token and endpoint and turns on automatic memory', async t => {
  const r = await runSetup(t, schemas['0.3.13']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.saves.map(call => call.keys), [['api_endpoint', 'api_token', 'automatic_memory']]);
  assert.equal(r.state.configured, true);
  assert.equal(r.state.tokenReceived, true);
  assert.equal(r.state.endpoint, endpoint);
});

test('the fake Claude Code refuses an option the plugin lacks, as the real one does', async t => {
  const workspace = createTestWorkspace(t, { prefix: 'cairn-setup-options-refuse-' });
  const calls = join(workspace.path, 'calls.jsonl'); writeFileSync(calls, '');
  const state = join(workspace.path, 'state.json');
  writeFileSync(state, JSON.stringify({ pluginOptions: schemas['0.3.12'] }));
  const fake = join(workspace.path, 'claude.mjs');
  writeFileSync(fake, readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8'));
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fake, 'plugin', 'configure', 'cairn-memory@cairn-memory', '--values-stdin'], {
      stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: process.env.PATH, FAKE_CALLS: calls, FAKE_STATE: state },
    });
    child.on('error', reject); child.on('close', resolve);
    child.stdin.end(JSON.stringify({ api_endpoint: endpoint, api_token: token, automatic_memory: 'true' }));
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).configured, undefined);
});
