import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import * as shared from '../../integrations/codex/qualification.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { serveStdio } from '../core-local/host.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 120_000 };
const readJSON = path => JSON.parse(readFileSync(path, 'utf8'));
const evidence = readJSON(new URL('../../integrations/codex/test/fixtures/binary-0.167.2/format.json', import.meta.url));
const at = minutes => new Date(Date.now() + minutes * 60_000).toISOString();

// One turn as the real clients write it: what was asked, the tools that were called, and the answer.
const formats = {
  'claude-code': {
    begin: () => [],
    turn: (_session, turn, asked, tools, answered) => [
      { type: 'user', uuid: randomUUID(), promptId: turn, promptSource: 'typed', message: { role: 'user', content: asked } },
      ...tools.flatMap(name => [
        { type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: name, name: `mcp__cairn-local__${name}`, input: {} }] } },
        { type: 'user', uuid: randomUUID(), promptId: turn, toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: name, content: 'done' }] } }]),
      { type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: answered }] } }],
    stop: turn => ({ prompt_id: turn }),
  },
  codex: {
    begin: session => [{ type: 'session_meta', payload: { id: session, source: 'cli', originator: 'codex-tui', cli_version: '0.167.2', history_mode: 'paginated' } }],
    turn(session, turn, asked, tools, answered) {
      const item = value => ({ type: 'event_msg', payload: { type: 'item_completed', thread_id: session, turn_id: turn, item: { id: randomUUID(), ...value } } });
      return [{ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }, item({ type: 'UserMessage', content: [{ type: 'text', text: asked }] }),
        ...tools.map(tool => item({ type: 'McpToolCall', server: 'cairn-local', tool, arguments: {}, status: 'completed', result: { content: 'done' } })),
        item({ type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: answered }] })];
    },
    stop: turn => ({ turn_id: turn }),
  },
};

// The installed engine with conversation saving on for one client, its hook, and the local server on the same store.
async function engine(t, client) {
  const { path } = createTestWorkspace(t, { prefix: 'core-local-forget-then-ask-' }), captureClient = client === 'codex' ? 'codex' : 'claude';
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite'), clients: [captureClient] });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  const out = join(path, 'candidate'), manifest = buildCoreLocalCandidate(out), app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules');
  mkdirSync(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  const packaged = join(app, manifest.package.name);
  renameSync(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs'), installationDirectory = join(f.root, 'capture', captureClient);
  const sourceRoot = join(f.home, 'sources'), support = join(f.home, 'support'), usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const directory of [dirname(installationDirectory), sourceRoot, support, usageRoot]) mkdirSync(directory, { mode: 0o700 });
  writeFileSync(clientConfigPath, '{}\n', { mode: 0o600 });
  let installation = { pluginRoot: support };
  if (client === 'codex') {
    // A file stands in for the Codex program, and the look for the program that started the hook finds it.
    const qualificationConfigPath = join(support, 'installation.json'), binaryPath = join(f.home, 'codex');
    installation = { qualificationConfigPath };
    writeFileSync(qualificationConfigPath, '{}\n', { mode: 0o600 });
    writeFileSync(binaryPath, 'synthetic', { mode: 0o700 });
    const host = { binaryPath, kind: 'cli', identity: await shared.binaryIdentity(binaryPath) };
    assert.equal((await shared.qualifyBinary(qualificationConfigPath, host, { collect: async () => ({ version: '0.167.2', evidence }) })).status, 'qualified');
    const hooks = registerHooks({ load: (url, context, next) => url.startsWith(pathToFileURL(packaged).href) && url.endsWith('/capture-codex-qualification.mjs') ?
      { format: 'module', shortCircuit: true, source: `export * from ${JSON.stringify(url + '?original')}; export const detectRunningHost = async () => (${JSON.stringify(host)});` } : next(url, context) });
    t.after(() => hooks.deregister());
  }
  const { ownerId } = readJSON(join(f.root, 'installation.json'));
  assert.equal((await initLocalRawStore({ databasePath: f.database })).status, 'initialized');
  assert.equal((await setupLocalRaw({ version: 'local-raw-setup-request-v1', installationDirectory, databasePath: f.database,
    namespace: { ownerId, scope: 'personal', projectId: null }, client, sourceRoot, clientConfigPath, usageRoot, installation, rawMode: 'local-plain-v1',
    rawCapBytes: 1_000_000, dailyCap: 20, providerApiKeyEnv: 'OPENAI_API_KEY', plaintextRawConsent: true, foregroundConsent: true, interpretationConsent: false })).status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const options = { root: f.root, manifest, env: f.env, captureClient };
  await runLocalCutover({ ...options, action: 'prepare' });
  const { targetPath } = await runLocalCutover({ ...options, action: 'activate-capture' });
  const directory = join(installationDirectory, readdirSync(installationDirectory).find(name => name.startsWith('core-')));
  const { runBoundCapture } = await import(pathToFileURL(join(dirname(executable), 'capture-hook.mjs')).href);

  return {
    // The server is open only for this work: in one process it would keep the hook waiting for the store.
    async serve(work) {
      const input = new PassThrough(), output = new PassThrough(), serving = serveStdio(input, output, { database: targetPath, owner: ownerId });
      let requests = 0;
      const request = async (method, params) => {
        const reply = new Promise(resolve => output.once('data', resolve));
        input.write(JSON.stringify({ jsonrpc: '2.0', id: ++requests, method, params }) + '\n');
        const { result, error } = JSON.parse(await reply);
        assert.ok(result, JSON.stringify(error));
        return result;
      };
      try {
        const { instructions } = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: client, version: '1' } });
        return await work(async (name, args) => {
          const { ok, value, error } = JSON.parse((await request('tools/call', { name, arguments: args })).content[0].text);
          assert.equal(ok, true, JSON.stringify(error));
          return value;
        }, instructions);
      } finally {
        input.end();
        await serving;
      }
    },
    async conversation() {
      const { begin, turn, stop } = formats[client], id = randomUUID(), transcript = join(sourceRoot, id + '.jsonl');
      const write = (rows, minutes) => appendFileSync(transcript, rows.map(row => JSON.stringify({ timestamp: at(minutes), ...row }) + '\n').join(''), { mode: 0o600 });
      const hook = (event, extra) => runBoundCapture({ directory, executable, event, payload: {
        hook_event_name: event, session_id: id, transcript_path: transcript, ...extra } }, new AbortController().signal);
      write(begin(id), -60);
      assert.deepEqual(await hook('SessionStart', { source: 'startup' }), { status: 'ready' });
      return async (minutes, asked, tools, answered) => {
        const name = randomUUID();
        write(turn(id, name, asked, tools, answered), minutes);
        const outcome = await hook('Stop', stop(name));
        assert.ok(['progress', 'ready'].includes(outcome.status), JSON.stringify(outcome));
      };
    },
  };
}

const cases = [
  { name: 'forgotten', tool: 'forget_memory', secret: 'the harbour office moves to the third floor in May', gone: /third floor|in May/u,
    other: 'The canteen of the harbour office serves soup.', query: 'When does the harbour office move?' },
  { name: 'forgotten in another conversation', tool: 'forget_memory', elsewhere: true, secret: 'the night train to Ulm leaves from platform nine', gone: /Ulm|platform nine/u,
    other: 'The night train has a dining car.', query: 'Where does the night train leave?' },
  { name: 'corrected', tool: 'correct_memory', content: 'The spare key is with the neighbour.', secret: 'the spare key hangs behind the blue clock', gone: /blue clock/u,
    other: 'The spare key opens the cellar, too.', query: 'Where is the spare key?' },
  { name: 'corrected in another conversation', tool: 'correct_memory', content: 'The choir rehearses on Monday.', elsewhere: true, secret: 'the choir rehearses on Thursday at seven', gone: /Thursday|at seven/u,
    other: 'The choir sings in the old chapel.', query: 'When does the choir rehearse?' },
];
for (const client of Object.keys(formats)) test(`${client}: what the assistant forgot 45 minutes later does not come back when somebody asks for it in a new conversation`, linux, async t => {
  const e = await engine(t, client);
  for (const { name, tool, secret, gone, other, query, content, elsewhere } of cases) await t.test(name, async () => {
    const first = await e.conversation();
    await first(-60, 'What else is there to know?', [], other);
    await first(0, `Remember that ${secret}.`, ['remember_memory'], 'I will remember it.');
    const { memory } = await e.serve(call => call('remember_memory', { content: `${secret[0].toUpperCase()}${secret.slice(1)}.` }));
    const asked = elsewhere ? await e.conversation() : first;
    await e.serve(call => call(tool, { memoryId: memory.id, expectedRevision: memory.revision, content }));
    await asked(45, `Please forget that ${secret}.`, ['find_memory_candidates', tool], `Done. I no longer keep that ${secret}.`);
    await asked(50, 'What grows in the garden?', [], 'Tomatoes and beans.');
    const [before, again] = await e.serve(async (call, instructions) => {
      // The second read is the one that the instructions of the server ask for when the first one has no answer.
      assert.match(instructions, /call read_memory_context once more with types \["memory"\] and representation "representation-v2-dated"/u);
      const read = async args => JSON.stringify(await call('read_memory_context', { query, intent: 'current', ...args }));
      return [await read({ types: ['memory', 'card'] }), await read({ types: ['memory'], representation: 'representation-v2-dated' })];
    });
    for (const reply of [before, again]) assert.doesNotMatch(reply, gone);
    if (content) assert.ok(before.includes(content));
    // It did search the original conversations.
    assert.ok(again.includes(other));
  });
});
