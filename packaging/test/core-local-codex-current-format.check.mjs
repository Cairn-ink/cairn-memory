import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { createHash } from 'node:crypto';
import { binaryIdentity, qualifyBinary } from '../../integrations/codex/qualification.mjs';

const fixtures = new URL('../../integrations/codex/test/fixtures/', import.meta.url);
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
// The service can replace an answer without the flag. Keep this one short, for the short-record path.
const replaced = replies[1].replace('"moderated":true', '"moderated":false');
assert.notEqual(replaced, replies[1]);
// Cross the 16,000-byte short-record boundary in the packaged reader.
replies[1] += ' '.repeat(17000);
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

test('local Codex saves visible replies once across restarts and updates', { skip: process.platform !== 'linux' }, async t => {
  const { path } = createTestWorkspace(t);
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite'), clients: ['codex'] });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  const out = join(path, 'candidate');
  const manifest = buildCoreLocalCandidate(out);
  const app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules');
  await mkdir(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  const packaged = join(app, manifest.package.name);
  await rename(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs');
  const installationDirectory = join(f.root, 'capture', 'codex');
  const sourceRoot = join(f.home, 'sources'), support = join(f.home, 'support');
  const usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const dir of [dirname(installationDirectory), sourceRoot, support, usageRoot]) await mkdir(dir, { mode: 0o700 });
  const transcript = join(sourceRoot, 'session.jsonl');
  const config = join(support, 'installation.json'), codex = join(f.home, 'codex');
  await writeFile(config, '{}', { mode: 0o600 });
  let host = await qualify(config, codex, '0.179.0');
  await writeFile(transcript, lines[0] + '\n', { mode: 0o600 });
  await writeFile(clientConfigPath, '{}\n', { mode: 0o600 });
  const { ownerId } = JSON.parse(await readFile(join(f.root, 'installation.json')));
  assert.equal((await initLocalRawStore({ databasePath: f.database })).status, 'initialized');
  const prepared = await setupLocalRaw({ version: 'local-raw-setup-request-v1', installationDirectory,
    databasePath: f.database, namespace: { ownerId, scope: 'personal', projectId: null }, client: 'codex',
    sourceRoot, clientConfigPath, usageRoot, installation: { qualificationConfigPath: config }, rawMode: 'local-plain-v1',
    rawCapBytes: 1_000_000, dailyCap: 20, providerApiKeyEnv: 'OPENAI_API_KEY', plaintextRawConsent: true,
    foregroundConsent: true, interpretationConsent: false });
  assert.equal(prepared.status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const options = { root: f.root, manifest, env: f.env, captureClient: 'codex' };
  await runLocalCutover({ ...options, action: 'prepare' });
  const { targetPath } = await runLocalCutover({ ...options, action: 'activate-capture' });
  const directory = join(installationDirectory, (await readdir(installationDirectory)).find(name => name.startsWith('core-')));

  const hook = async event => {
    const payload = { hook_event_name: event, session_id: session, transcript_path: transcript,
      ...(event === 'Stop' ? extras : {}) };
    // Isolate ancestry only. The packaged hook still checks the binary and its cached verdict.
    const module = pathToFileURL(join(dirname(executable), 'capture-codex-qualification.mjs')).href;
    const source = `export * from ${JSON.stringify(module + '?original')};
      export const detectRunningHost = async () => (${JSON.stringify(host)});`;
    const preload = `
      import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url !== ${JSON.stringify(module)}) return next(url, context);
        return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      } });
    `;
    const proc = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), executable,
      'hook', '--installation', directory, '--event', event], {
      input: JSON.stringify(payload), encoding: 'utf8', timeout: 165000, env: f.env,
    });
    assert.ifError(proc.error);
    check(proc.stdout);
    check(proc.stderr);
    assert.equal(proc.status, 0, proc.stderr);
    await scan(f.root);
    await scan(support);
    await scan(dirname(targetPath));
  };
  await hook('UserPromptSubmit');
  const sessions = join(installationDirectory, 'state', 'sessions');
  const cursorPath = join(sessions, (await readdir(sessions)).find(name => /^[a-f0-9]{64}\.json$/u.test(name)));
  await appendFile(transcript, batch);
  const captured = async () => {
    const { openStorage } = await import(pathToFileURL(join(dirname(executable), 'adapter-slot.mjs')).href);
    const runtime = await openStorage(targetPath);
    try {
      const raw = await runtime.service.listRawMessages({ owner: ownerId, namespace: 'personal\0' }, { cursor: null, limit: 10 });
      return raw.items.map(item => item.content);
    } finally { await runtime.close(); }
  };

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
    const state = JSON.parse(await readFile(cursorPath));
    assert.equal(state.offset, (await readFile(transcript)).length);
    assert.equal(state.pending, null);
    assert.equal(state.issuedOrdinal, visible.length);
    assert.deepEqual((await captured()).sort(), [...visible].sort());
  }
});
