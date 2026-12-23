import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, appendFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { binaryIdentity, qualifyBinary } from '../../../packages/setup/runtime/integrations/codex/qualification.mjs';
import { writeCredential } from '../../../packages/setup/runtime/integrations/codex/installed-state.mjs';
import { cursorPath, readCursor } from '../../../packages/setup/runtime/integrations/codex/cursor.mjs';
import { hostedTargetId } from '../../../packages/setup/runtime/integrations/client/transport-hosted.mjs';
import { privateWrite } from '../../../packages/setup/runtime/integrations/client/private-state.mjs';
import { policyPath } from '../../../packages/setup/runtime/integrations/client/automatic-policy.mjs';

const fixtures = new URL('./fixtures/', import.meta.url);
const evidence = JSON.parse(await readFile(new URL('binary-0.178.0/format.json', fixtures)));
const lines = (await readFile(new URL('answer-0.179.0-sequence.jsonl', fixtures), 'utf8')).trimEnd().split('\n');
const session = JSON.parse(lines[0]).payload.id;
const replies = lines.filter(line => {
  const { payload } = JSON.parse(line);
  return payload.type === 'item_completed' && payload.item.type === 'AgentMessage';
});
// Synthetic remote fields from the public MessageFileEnvironment struct.
function remoteReply(line, blocked) {
  const row = JSON.parse(line);
  row.payload.item.file_environment = { environmentId: 'ID_CANARY', cwd: 'CWD_CANARY',
    workspaceRoots: ['ONE_CANARY', 'TWO_CANARY'] };
  if (blocked) row.payload.item.content[0].text += '\0';
  return JSON.stringify(row);
}
replies[1] = remoteReply(replies[1], true);
// The service can replace an answer without the flag.
const replaced = replies[1].replace('"moderated":true', '"moderated":false');
assert.notEqual(replaced, replies[1]);
replies[5] = remoteReply(replies[5], false);
const batch = [replies[0], replies[1], replaced, replies[4], replies[5]].join('\n') + '\n';
const expected = ['before','scored','after'].map(step => 'Synthetic answer ' + step + '.');
const extras = { last_assistant_message: 'LAST_CANARY', workspace_roots: ['ROOT_CANARY'] };

// Free strings and score keys carry CANARY. Check the fixed enum strings as JSON values too.
function check(bytes) {
  for (const needle of ['CANARY', 'Synthetic answer block.', '"block"', '"protection"']) {
    assert.ok(!bytes.includes(needle) && !Buffer.from(bytes).includes(Buffer.from(needle, 'utf16le')), 'unexpected private data');
  }
}
async function scan(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (/held|sealed|untouched|^a89/i.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await scan(path);
    if (entry.isFile()) check(await readFile(path));
  }
}

async function qualify(config, binaryPath, version) {
  await writeFile(binaryPath, version, { mode: 0o700 });
  const host = { binaryPath, kind: 'cli', identity: await binaryIdentity(binaryPath) };
  const verdict = await qualifyBinary(config, host, { collect: async () => ({
    version, evidence, binarySha256: createHash('sha256').update(version).digest('hex'),
  }) });
  assert.equal(verdict.status, 'qualified');
  return host;
}

// Use the installed entry and its worker with an in-memory account transport.
const child = `
  import { Readable } from 'node:stream';
  import { readFileSync } from 'node:fs';
  const { entry, config, host, input } = JSON.parse(readFileSync(0));
  const { runInstalled } = await import(entry);
  const requests = [];
  globalThis.fetch = async (url, wire) => {
    const route = new URL(url).pathname;
    requests.push({ route, body: wire.body ? JSON.parse(wire.body) : null });
    if (route.endsWith('/pause-state')) return Response.json({ paused: false, generation: 0, enforced: true });
    if (route.endsWith('/recall')) return Response.json({ memories: [] });
    if (route.endsWith('/capture')) return Response.json({ duplicate: false, memoryCount: 1 });
    throw Error('unexpected route');
  };
  let handoff;
  const invoke = (event, value) => runInstalled(config, event, Readable.from([Buffer.from(JSON.stringify(value))]), {
    // Like the real entry: when the disk is slow, the worker gets the turn from the hook in time.
    signal: AbortSignal.timeout(60000), slowAt: 500, detectHost: async () => host,
    launch: async (_path, _config, content) => { handoff = JSON.parse(content); },
  });
  const output = await invoke(input.hook_event_name, input);
  const worker = handoff && await invoke('worker', handoff);
  console.log(JSON.stringify({ requests, output, handoff, worker }));
`;

test('installed Codex recalls and sends visible replies once across restarts and updates', async t => {
  const { path } = createTestWorkspace(t);
  const home = join(path, 'home'), root = join(home, '.cairn-memory');
  const config = join(home, 'installation.json'), transcript = join(path, 'session.jsonl');
  const codex = join(path, 'codex'), endpoint = 'https://example.invalid';
  const runtime = fileURLToPath(new URL('../../../packages/setup/runtime/', import.meta.url));
  await mkdir(root, { recursive: true, mode: 0o700 });
  await privateWrite(config, JSON.stringify({ version: 1, enabled: true, hostVersion: '0.179.0', codex,
    node: process.execPath, home, root, pairingRecord: null, usesClaude: false, endpoint, runtime,
    dailyCap: 200, captureExec: false }));
  await writeCredential(config, endpoint, 'synthetic');
  await privateWrite(policyPath(root, endpoint), JSON.stringify({ version: 1, dailyCap: 200, concurrency: 2 }));
  let host = await qualify(config, codex, '0.179.0');
  const requests = [];
  const hook = async event => {
    const input = { hook_event_name: event, session_id: session, cwd: home, transcript_path: transcript,
      ...(event === 'Stop' ? extras : { prompt: 'Synthetic question.' }) };
    const entry = new URL('../../../packages/setup/runtime/integrations/codex/installed.mjs', import.meta.url).href;
    const proc = spawnSync(process.execPath, ['--input-type=module','-e',child], {
      input: JSON.stringify({ entry, config, host, input }), encoding: 'utf8', timeout: 65000,
      env: { HOME: home, TMPDIR: process.env.TMPDIR },
    });
    assert.ifError(proc.error);
    check(proc.stdout);
    check(proc.stderr);
    assert.equal(proc.status, 0, proc.stderr);
    requests.push(...JSON.parse(proc.stdout).requests);
    await scan(home);
  };
  await writeFile(transcript, lines[0] + '\n', { mode: 0o600 });
  await hook('UserPromptSubmit');
  assert.equal(requests.filter(r => r.route.endsWith('/recall')).length, 1);
  await appendFile(transcript, batch);
  const cursor = () => readCursor(cursorPath(root, hostedTargetId({ endpoint }), session));
  const visible = [...expected];
  for (let i = 0; i < 4; i++) {
    if (i === 2) {
      host = await qualify(config, codex, '0.178.0');
      const next = JSON.parse(replies[5]);
      next.ordinal++;
      next.payload.turn_id = 'next-turn';
      next.payload.item.id = 'next-answer';
      next.payload.item.content[0].text = 'Synthetic answer after switch.';
      visible.push(next.payload.item.content[0].text);
      await appendFile(transcript, JSON.stringify(next) + '\n');
    }
    await hook('Stop');
    const state = await cursor();
    assert.equal(state.offset, (await readFile(transcript)).length);
    assert.equal(state.pending, null);
    assert.equal(state.skipped.non_conversation, Buffer.byteLength(replies[1] + replaced) + 2);
    assert.deepEqual(requests.filter(r => r.route.endsWith('/capture'))
      .flatMap(r => r.body.messages.map(m => m.content)), visible);
  }
});
