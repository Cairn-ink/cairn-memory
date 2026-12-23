import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { binaryIdentity, qualifyBinary } from '../../integrations/codex/qualification.mjs';

const fixtures = new URL('../../integrations/codex/test/fixtures/', import.meta.url);
const evidence = JSON.parse(await readFile(new URL('binary-0.178.0/format.json', fixtures)));
const lines = (await readFile(new URL('answer-0.179.0-sequence.jsonl', fixtures), 'utf8')).trimEnd().split('\n');
const session = JSON.parse(lines[0]).payload.id;
const pick = type => lines.find(line => { const { payload } = JSON.parse(line); return payload.type === 'item_completed' && payload.item.type === type; });
const said = (type, text, at) => {
  const line = JSON.parse(pick(type)), { item } = line.payload; line.timestamp = new Date(at).toISOString();
  item.id = type === 'UserMessage' ? randomUUID() : 'response-' + randomUUID(); item.content = [{ ...item.content[0], text }];
  for (const key of ['started_at_ms', 'completed_at_ms']) if (line.payload[key] !== undefined) line.payload[key] = at;
  return JSON.stringify(line) + '\n';
};
const minute = 60000, day = 1440 * minute;
async function qualify(config, binaryPath, version) {
  await writeFile(binaryPath, version, { mode: 0o700 });
  const host = { binaryPath, kind: 'cli', identity: await binaryIdentity(binaryPath) };

  const verdict = await qualifyBinary(config, host, { collect: async () => ({ version, evidence, binarySha256: createHash('sha256').update(version).digest('hex') }) }).catch(error => ({ status: 'threw ' + error.message }));
  assert.equal(verdict.status, 'qualified');
  return host;
}
const workspace = createTestWorkspace();
test.after(workspace.cleanup);
const out = join(workspace.path, 'candidate');
let manifest;
async function machine(t) {
  const { path } = createTestWorkspace(t);
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite'), clients: ['codex'] });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  manifest ??= buildCoreLocalCandidate(out);
  const app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules'); await mkdir(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  const packaged = join(app, manifest.package.name); await rename(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs');
  const installationDirectory = join(f.root, 'capture', 'codex'), sourceRoot = join(f.home, 'sources'), support = join(f.home, 'support');
  const usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const dir of [dirname(installationDirectory), sourceRoot, support, usageRoot]) await mkdir(dir, { mode: 0o700 });
  const transcript = join(sourceRoot, 'session.jsonl'), config = join(support, 'installation.json'), codex = join(f.home, 'codex');
  await writeFile(config, '{}', { mode: 0o600 });
  const host = await qualify(config, codex, '0.179.0');
  await writeFile(transcript, lines[0] + '\n', { mode: 0o600 }); await writeFile(clientConfigPath, '{}\n', { mode: 0o600 });
  const { ownerId } = JSON.parse(await readFile(join(f.root, 'installation.json')));
  assert.equal((await initLocalRawStore({ databasePath: f.database })).status, 'initialized');
  assert.equal((await setupLocalRaw({ version: 'local-raw-setup-request-v1', installationDirectory, databasePath: f.database,
    namespace: { ownerId, scope: 'personal', projectId: null }, client: 'codex', sourceRoot, clientConfigPath, usageRoot,
    installation: { qualificationConfigPath: config }, rawMode: 'local-plain-v1', rawCapBytes: 1_000_000, dailyCap: 20,
    providerApiKeyEnv: 'OPENAI_API_KEY', plaintextRawConsent: true, foregroundConsent: true, interpretationConsent: false })).status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const options = { root: f.root, manifest, env: f.env, captureClient: 'codex' };
  await runLocalCutover({ ...options, action: 'prepare' });
  const { targetPath } = await runLocalCutover({ ...options, action: 'activate-capture' });
  const directory = join(installationDirectory, (await readdir(installationDirectory)).find(name => name.startsWith('core-')));
  let priorRules = false;
  const state = join(installationDirectory, 'state', 'sessions');
  const cursor = async () => JSON.parse(await readFile(join(state, (await readdir(state)).find(name => /^[a-f0-9]{64}\.json$/.test(name)))));
  const hook = (event, extra = {}, kill = 0, advance = 0) => {
    const module = pathToFileURL(join(dirname(executable), 'capture-codex-qualification.mjs')).href;
    const source = `export * from ${JSON.stringify(module + '?original')};
      export const detectRunningHost = async () => (${JSON.stringify(host)});`;
    const preload = `import { registerHooks } from 'node:module';
      const now = Date.now;
      Date.now = () => now() + ${advance};
      registerHooks({ load(url, context, next) {
        if (url.endsWith('/client/private-state.mjs')) {
          const original = next(url, context);
          const code = original.source.toString().replace('const writeObservers =', 'let writes = 0; const writeObservers =')
            .replace('await notifyWrite(path);', 'await notifyWrite(path); process.stderr.write("publication "); if (++writes === ${kill}) process.kill(process.pid, "SIGKILL");');
          return { ...original, source: code };
        }
        if (${priorRules} && url.endsWith('/codex/parser.mjs')) {
          const original = next(url, context);
          return { ...original, source: original.source.toString().replace("words: [", "words: ['synthetic',") };
        }
        if (url !== ${JSON.stringify(module)}) return next(url, context);
        return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} }; } });`;
    const proc = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), executable, 'hook', '--installation', directory, '--event', event], {
      input: JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: transcript, ...extra }), encoding: 'utf8', timeout: 165000, env: f.env });
    assert.ifError(proc.error);
    assert.doesNotMatch(proc.stdout + proc.stderr, /CANARY/);
    if (kill) return assert.equal(proc.signal, 'SIGKILL');
    assert.equal(proc.status, 0);
    return proc.stderr.split('publication ').length - 1;
  };
  const scope = { owner: ownerId, namespace: 'personal\0' };
  const open = async use => {
    const { openStorage } = await import(pathToFileURL(join(dirname(executable), 'adapter-slot.mjs')).href);
    const runtime = await openStorage(targetPath); try { return await use(runtime.service, runtime); } finally { await runtime.close(); }
  };
  const { callTool } = await import(pathToFileURL(join(dirname(executable), 'wire-tools.mjs')).href);
  const handles = { get() {}, issue: () => null, close() {} };
  const mcp = (name, args) => open(async service => JSON.parse((await callTool(service, scope, handles, name, args)).content[0].text));
  const stored = () => open(async service => (await service.listRawMessages(scope, { cursor: null, limit: 50 })).items.map(item => item.content));
  return { transcript, hook, mcp, stored, open, scope, root: f.root,
    say: (type, text, at) => appendFile(transcript, said(type, text, at)),
    cursor,
    pause: async () => {
      priorRules = true;
      await appendFile(transcript, '{"type":"synthetic_format"}\n');
      hook('Stop');
      assert.equal((await cursor()).blockedReason, 'source_unavailable');
    },
    update: () => { priorRules = false; } };
}
const secret = 'Synthetic indigo lantern code.', gap = 'Synthetic copper bridge in between.', later = 'Synthetic violet meadow later.', first = 'Synthetic opening line.';
// away: how long before the removal the text of the pause was typed. Each paused cell is compared with its never-paused twin.
const kinds = { nothing: null, tool: 'remember and forget by tool', own: 'forget the memory made from the saved opening line', whole: 'delete the whole conversation', correct: 'correct the memory made from the saved opening line' };
const results = new Map();
for (const away of [5 * minute, 3 * 60 * minute, 2 * day]) for (const kind of Object.keys(kinds)) for (const paused of [false, true])
test([away / minute + ' min', kind, paused ? 'paused' : 'never paused'].join(', '), async t => {
  const m = await machine(t), now = Date.now();
  m.hook('UserPromptSubmit');
  await m.say('UserMessage', first, now - 30 * day); await m.say('AgentMessage', 'Synthetic answer one.', now - 30 * day + 1000);
  m.hook('Stop'); const before = await m.stored();
  const rows = await m.open(async service => (await service.listRawMessages(m.scope, { cursor: null, limit: 50 })).items);
  const opening = rows.find(item => item.content === first), address = { client: opening.client ?? opening.source?.client, sessionId: opening.sessionId ?? opening.source?.sessionId, messageId: opening.messageId ?? opening.source?.messageId ?? opening.eventId };
  let own;
  if (['own', 'correct'].includes(kind)) own = await m.open(async service => (await service.save(m.scope, 'Synthetic fact from the opening line.', { kind: 'capture', client: address.client, sessionId: address.sessionId }, 'fact',
    { receipt: { client: address.client, sessionId: address.sessionId, role: 'user', eventId: address.messageId, occurredAtMs: now - 30 * day } })));
  const at = (await m.cursor()).offset;
  if (paused) await m.pause();
  const turn = async (text, at) => { m.hook('UserPromptSubmit'); await m.say('UserMessage', text, at); await m.say('AgentMessage', 'Synthetic answer noted.', at + 1000); m.hook('Stop'); };
  await turn('Please remember this. ' + secret, now - away); await turn(gap, now - away + minute);
  let removed = null;
  if (kind === 'tool') { const saved = await m.mcp('remember_memory', { content: secret }); const { id, revision } = saved.value.memory;
    removed = (await m.mcp('forget_memory', { memoryId: id, expectedRevision: revision })).value.forgotten; }
  if (kind === 'own') removed = (await m.open(service => service.forget(m.scope, own.item.id, { kind: 'mcp', client: null, sessionId: null }, { expectedRevision: own.item.revision }))).status;
  if (kind === 'correct') removed = (await m.open(service => service.correct(m.scope, own.item.id, own.item.revision, 'Synthetic corrected fact.', { kind: 'mcp', client: null, sessionId: null }, { kind: 'fact' }))).status ?? 'corrected';
  if (kind === 'whole') removed = await m.open(async (service, runtime) => { const target = runtime.ports?.raw ?? runtime.raw ?? runtime.storage?.raw; const uow = runtime.uow ?? runtime.storage?.uow ?? runtime.ports?.uow;
    if (!target?.deleteConversation || !uow) return 'no route: ' + Object.keys(runtime).join(','); return (await uow.run(m.scope.owner, { pauseLock: true }, tx => target.deleteConversation(tx, m.scope, address))).rawDeleted; });
  const during = await m.stored();
  if (paused) {
    assert.equal((await m.cursor()).offset, at);
    m.update();
  }
  await turn(later, now + minute); await turn(later + ' Again.', now + 2 * minute);
  const after = await m.stored(), has = (list, text) => list.filter(item => item.includes(text)).length;
  const cell = { first: has(after, first), secret: has(after, secret), gap: has(after, gap), later: has(after, later) };
  results.set([away, kind, paused].join(), cell);
  t.diagnostic(JSON.stringify({ min: away / minute, kind, paused, removed, during: { first: has(during, first), secret: has(during, secret), gap: has(during, gap) }, after: cell }));
  assert.equal(has(before, first), 1, 'control: the conversation is saved before the pause');
  if (kind === 'nothing') assert.deepEqual(cell, { first: 1, secret: 1, gap: 1, later: 2 });
  if (kind === 'whole') assert.ok(removed > 0, String(removed));
  else assert.equal(removed, { nothing: null, tool: true, own: 'forgotten', correct: 'saved' }[kind]);
  if (paused) { const twin = results.get([away, kind, false].join()); assert.ok(twin); assert.deepEqual(cell, twin); }
});

test('local hooks omit unread turns across a group commit', async t => {
  const m = await machine(t);
  m.hook('UserPromptSubmit');
  const row = JSON.parse(said('UserMessage', 'TEXT_CANARY', Date.now()));
  row.payload.item.extra = 'KEY_CANARY';
  await appendFile(m.transcript, '{"type":"other"}\n'.repeat(255) + JSON.stringify(row) + '\n');
  const end = (await stat(m.transcript)).size;
  // A slow computer needs more than one hook for so many lines.
  for (let tries = 0; tries < 10 && (await m.cursor()).offset < end; tries++) m.hook('Stop');
  assert.deepEqual([(await m.cursor()).offset, (await m.cursor()).suppressReplies], [end, true]);
  await m.say('AgentMessage', 'REPLY_CANARY', Date.now());
  await m.say('UserMessage', first, Date.now());
  await m.say('AgentMessage', later, Date.now());
  m.hook('Stop');
  assert.deepEqual((await m.stored()).sort(), [first, later].sort());
  assert.equal(Object.hasOwn(await m.cursor(), 'suppressReplies'), false);
  m.hook('UserPromptSubmit', { opt_out: ['HOOK_CANARY'] });
  await m.say('UserMessage', 'HOOK_CANARY', Date.now());
  m.hook('Stop');
  assert.equal((await m.cursor()).blockedReason, 'capture_refused');
  assert.doesNotMatch(JSON.stringify([await m.cursor(), await m.stored()]), /CANARY/);
});

test('local hooks recover after every publication without saving unread turns', async t => {
  let writes = 0;
  for (let kill = 0; kill <= writes; kill++) {
    await t.test('publication ' + kill, async child => {
      const m = await machine(child), now = Date.now();
      m.hook('UserPromptSubmit');
      const row = JSON.parse(said('UserMessage', 'TEXT_CANARY', now));
      row.payload.item.extra = 'KEY_CANARY';
      await appendFile(m.transcript, JSON.stringify(row) + '\n' + said('AgentMessage', 'REPLY_CANARY', now) +
        said('UserMessage', first, now) + said('AgentMessage', later, now));
      if (!kill) {
        writes = m.hook('Stop');
        assert.ok(writes >= 5);
      } else {
        m.hook('Stop', {}, kill);
        m.hook('Stop', {}, 0, 300000);
      }
      assert.deepEqual((await m.stored()).sort(), [first, later].sort());
      assert.equal((await m.cursor()).pending, null);
    });
  }
});

for (const change of ['pause', 'switch off']) test('local intervention while stopped, ' + change, async t => {
  const m = await machine(t);
  m.hook('UserPromptSubmit');
  await m.say('UserMessage', first, Date.now());
  m.hook('Stop');
  await m.pause();
  const before = await m.cursor();
  if (change === 'pause') await m.open((service, { storage }) =>
    storage.uow.run(m.scope.owner, { pauseLock: true }, tx => storage.pause.set(tx, m.scope.owner, true)));
  else await writeFile(join(m.root, 'capture-settings.json'),
    JSON.stringify({ version: 1, clients: { codex: { enabled: false } } }), { mode: 0o600 });
  await m.say('UserMessage', 'GAP_CANARY', Date.now());
  m.update();
  m.hook('UserPromptSubmit');
  m.hook('Stop');
  assert.deepEqual(await m.cursor(), before);
  assert.deepEqual(await m.stored(), [first]);
});

test('local intervention with a telling header', async t => {
  const m = await machine(t);
  const head = JSON.parse(lines[0]);
  head.private_mode = 'HEADER_CANARY';
  await writeFile(m.transcript, JSON.stringify(head) + '\n');
  m.hook('SessionStart');
  const cursor = await m.cursor();
  assert.equal(cursor.blockedReason, 'source_unavailable');
  await m.say('UserMessage', 'TEXT_CANARY', Date.now());
  m.hook('Stop');
  assert.deepEqual(await m.cursor(), cursor);
  assert.deepEqual(await m.stored(), []);
  assert.doesNotMatch(JSON.stringify(cursor), /CANARY/);
});
