import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { openStorage } from '../../../packaging/core-local/adapter-slot.mjs';
import { codexSnippet } from '../lib/local-codex.mjs';
import { reattachActiveLocal } from '../lib/local-cutover-reattach.mjs';
import { beginOperation, executableFor, vectorArguments, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { claude, codex, confirm, installer, launch, legacyFixture, linux, operator, prepare, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

const uninstall = ['uninstall', '--local', '--yes'];
const olderEngine = 'core-local-v1-' + 'b'.repeat(64);
const beforeDetach = 'Synthetic malachite memory before detach.';
const whileDetached = 'Synthetic lapis memory while detached.';
const afterReattach = 'Synthetic jasper memory after reattach.';

function call(f, name, args) {
  const { command: node, args: [entry, ...vector] } = claude(f);
  const result = launch(f, entry, vector, { node, input: tool(name, args) });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout);
  const payload = JSON.parse(reply.result.content[0].text);
  assert.equal(payload.ok, true, result.stdout);
  return payload.value;
}

async function pendingReattach(t, { both = false, client = 'claude' } = {}) {
  const f = await legacyFixture(t, { both });
  operator(f, prepare);
  operator(f, confirm);
  const descriptorPath = join(f.root, 'installation.json');
  const active = readJSON(descriptorPath);
  const target = claude(f).args[2];
  const { dev, ino } = statSync(target);
  call(f, 'remember_memory', { content: beforeDetach });
  operator(f, uninstall);
  assert.equal(readJSON(descriptorPath).state, 'uninstalled');

  // The registered server is detached here. Use the engine's storage service
  // for this one write, then verify it through the registered server below.
  const storage = await openStorage(target);
  try {
    const saved = await storage.service.save({ owner: active.ownerId, namespace: 'personal\0' },
      whileDetached, { kind: 'mcp', client: null, sessionId: null }, 'fact');
    assert.ok(saved.item, saved.status);
  } finally { await storage.close(); }

  const clientState = join(f.parent, client + '-state.json');
  writeFileSync(clientState, JSON.stringify(client === 'claude' ? { noMcp: true } : { noMcpAdd: true }));
  operator(f, [...setup, '--client', client], { code: 1 });
  writeFileSync(clientState, '{}');
  const pending = readJSON(descriptorPath);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.operation.kind, 'setup');
  assert.deepEqual(pending.operation.clients, [client]);
  assert.equal(claude(f), undefined);
  const fence = join(f.root, '.cutover-' + active.migration.cutover.id, 'repair.json');
  assert.equal(existsSync(fence), false);
  return { f, descriptorPath, target, dev, ino, pending, fence, bundled: active.migration.targetEngineId };
}

function putEntry(f, client, vector) {
  if (client === 'codex') {
    const path = join(f.env.CODEX_HOME, 'config.toml');
    writeFileSync(path, codexSnippet(f.root, vector), { mode: 0o600 });
    return path;
  }
  const path = join(f.home, '.claude.json');
  const config = readJSON(path);
  config.mcpServers['cairn-local'] = { type: 'stdio', command: vector.node, args: vectorArguments(f.root, vector) };
  writeFileSync(path, JSON.stringify(config));
  return path;
}

async function setEarlierCheckpoint({ f, pending }, client) {
  pending.installerVersion = '0.7.3';
  pending.migration.targetEngineId = pending.engine.id = olderEngine;
  pending.node = join(f.parent, 'older-node');
  const { desired } = pending.operation.checkpoints[client];
  Object.assign(desired, { engineId: olderEngine, node: pending.node });
  await withLocalLock(f.root, () => writeDescriptor(f.root, pending));
  return desired;
}

for (const client of ['claude', 'codex']) {
  for (const edit of ['new engine on old Node', 'old engine on unrelated Node']) {
    test(`P1-2 ${client} preserves an entry on the ${edit}`, linux, async t => {
      const fixture = await pendingReattach(t, { both: client === 'codex', client });
      const { f, bundled } = fixture;
      const earlier = await setEarlierCheckpoint(fixture, client);
      const edited = edit === 'new engine on old Node' ? { ...earlier, engineId: bundled } :
        { ...earlier, node: join(f.parent, 'unrelated-node') };
      const path = putEntry(f, client, edited);
      const before = readFileSync(path);
      const drift = client === 'claude' ? /The Claude Code local entry changed/u : /Codex settings changed/u;
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.match(operator(f, setup, { code: 2 }), drift);
        assert.deepEqual(readFileSync(path), before);
      }
      putEntry(f, client, earlier);
      operator(f, setup);
    });
  }
}

function killAfterPublish(f, node, path, predicate) {
  const preload = join(f.parent, 'kill-after-publish.mjs');
  writeFileSync(preload, `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.rename;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (to === ${JSON.stringify(path)} && (${predicate})(JSON.parse(await fs.readFile(to, 'utf8')))) {
    process.kill(process.pid, 'SIGKILL');
  }
};
syncBuiltinESMExports();
`);
  const result = launch(f, installer, [...setup, '--lang', 'en'], { node, preload });
  assert.equal(result.signal, 'SIGKILL', result.stdout + result.stderr);
  const lock = join(f.root, '.setup.lock');
  assert.equal(readJSON(lock).child, null);
  unlinkSync(lock);
}

test('P1-3 a Node change finishes reattach after an interrupted capture re-arm', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  const descriptorPath = join(f.root, 'installation.json');
  const active = readJSON(descriptorPath);
  const settings = join(f.home, '.claude', 'settings.json');
  const originalHooks = readFileSync(settings, 'utf8');
  const captureRoot = join(f.root, 'capture', 'claude');
  const bindingPath = join(captureRoot, readdirSync(captureRoot).find(name => name.startsWith('core-')), 'binding.json');
  writeFileSync(join(f.root, 'capture-settings.json'), JSON.stringify({
    version: 1, clients: { claude: { enabled: true, noticed: true,
      engineId: active.migration.sourceEngineId, node: process.execPath } },
  }), { mode: 0o600 });
  operator(f, uninstall);
  const olderNode = join(f.parent, 'previous-node');
  copyFileSync(process.execPath, olderNode);
  killAfterPublish(f, olderNode, bindingPath, "binding => binding.phase === 'armed'");
  assert.equal(readJSON(descriptorPath).node, olderNode);
  assert.equal(readJSON(bindingPath).phase, 'armed');
  assert.ok(readFileSync(settings, 'utf8').includes(olderNode));
  const fence = join(f.root, '.cutover-' + active.migration.cutover.id, 'repair.json');
  killAfterPublish(f, process.execPath, descriptorPath,
    `descriptor => descriptor.node === process.execPath && descriptor.state === 'pending'`);
  assert.ok(existsSync(fence));
  assert.ok(readFileSync(settings, 'utf8').includes(olderNode));
  operator(f, setup);
  assert.equal(readJSON(descriptorPath).state, 'installed');
  assert.equal(readJSON(bindingPath).phase, 'armed');
  assert.equal(readFileSync(settings, 'utf8'), originalHooks.replaceAll(active.node, process.execPath));
  assert.equal(existsSync(fence), false);
});

test('a capture reattach interrupted after its client receipt finishes on the earlier Node', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  const descriptorPath = join(f.root, 'installation.json');
  const active = readJSON(descriptorPath);
  const settings = join(f.home, '.claude', 'settings.json');
  const originalHooks = readFileSync(settings, 'utf8');
  const captureRoot = join(f.root, 'capture', 'claude');
  const bindingPath = join(captureRoot, readdirSync(captureRoot).find(name => name.startsWith('core-')), 'binding.json');
  writeFileSync(join(f.root, 'capture-settings.json'), JSON.stringify({
    version: 1, clients: { claude: { enabled: true, noticed: true,
      engineId: active.migration.sourceEngineId, node: process.execPath } },
  }), { mode: 0o600 });
  operator(f, uninstall);
  const olderNode = join(f.parent, 'previous-node');
  copyFileSync(process.execPath, olderNode);
  killAfterPublish(f, olderNode, bindingPath, "binding => binding.phase === 'armed'");
  assert.ok(readFileSync(settings, 'utf8').includes(olderNode));

  // Make that interrupted run belong to an older engine generation: its
  // descriptor, capture binding and native hooks name the older engine.
  const pending = readJSON(descriptorPath);
  const bundled = pending.migration.targetEngineId;
  const captureCli = id => join(dirname(executableFor(f.root, id)), 'capture-cli.mjs');
  mkdirSync(dirname(captureCli(olderEngine)), { recursive: true, mode: 0o700 });
  copyFileSync(captureCli(bundled), captureCli(olderEngine));
  pending.migration.targetEngineId = pending.engine.id = olderEngine;
  pending.operation.checkpoints.claude.desired.engineId = olderEngine;
  if (pending.clients.claude) {
    pending.clients.claude.vector.engineId = olderEngine;
    putEntry(f, 'claude', pending.clients.claude.vector);
  }
  await withLocalLock(f.root, () => writeDescriptor(f.root, pending));
  const binding = readJSON(bindingPath);
  assert.equal(binding.executable, captureCli(bundled));
  writeFileSync(bindingPath, JSON.stringify({ ...binding, executable: captureCli(olderEngine) }), { mode: 0o600 });
  writeFileSync(settings, readFileSync(settings, 'utf8').replaceAll(captureCli(bundled), captureCli(olderEngine)));
  assert.ok(readFileSync(settings, 'utf8').includes(captureCli(olderEngine)));

  // This run moves the MCP entry and records its receipt, then stops before
  // capture reconciliation rewrites the hooks armed on the earlier Node.
  killAfterPublish(f, process.execPath, descriptorPath,
    `descriptor => descriptor.node === process.execPath && descriptor.state === 'pending' && descriptor.clients.claude`);
  assert.ok(readFileSync(settings, 'utf8').includes(olderNode));
  operator(f, setup, { node: olderNode });
  const installed = readJSON(descriptorPath);
  assert.equal(installed.state, 'installed');
  assert.equal(installed.node, olderNode);
  assert.equal(readJSON(bindingPath).phase, 'armed');
  assert.equal(readFileSync(settings, 'utf8'), originalHooks.replaceAll(active.node, olderNode));
  assert.equal(existsSync(join(f.root, '.cutover-' + active.migration.cutover.id, 'repair.json')), false);
});

test('P1-4 selective setup preserves the store when another client uses the outgoing engine', linux, async t => {
  const fixture = await pendingReattach(t, { both: true });
  const { f, descriptorPath, target, pending, fence, dev, ino, bundled } = fixture;
  const earlier = await setEarlierCheckpoint(fixture, 'claude');
  assert.equal(pending.clients.codex, null);
  const claudePath = putEntry(f, 'claude', earlier);
  const codexPath = putEntry(f, 'codex', earlier);
  const paths = [descriptorPath, claudePath, codexPath, target];
  const before = paths.map(path => readFileSync(path));
  const engine = join(f.root, 'engine');
  const generations = readdirSync(engine).sort();
  const output = operator(f, [...setup, '--client', 'claude'], { code: 2 });
  assert.match(output, /Codex/u);
  assert.doesNotMatch(output, /--purge-config/u);
  assert.deepEqual(paths.map(path => readFileSync(path)), before);
  assert.deepEqual(readdirSync(engine).sort(), generations);
  assert.equal(existsSync(fence), false);

  operator(f, setup);
  const installed = readJSON(descriptorPath);
  assert.equal(installed.state, 'installed');
  const desired = { ...earlier, engineId: bundled, node: process.execPath };
  for (const client of ['claude', 'codex']) assert.deepEqual(installed.clients[client].vector, desired);
  for (const entry of [claude(f), await codex(f)]) {
    assert.equal(entry.command, desired.node);
    assert.deepEqual(entry.args, vectorArguments(f.root, desired));
  }
  assert.deepEqual([statSync(target).dev, statSync(target).ino], [dev, ino]);
});

test('P2 an overlapping generation prints the uninstall command without a setup rerun', linux, async t => {
  const { f, pending, fence, bundled } = await pendingReattach(t);
  const checkpoint = pending.operation.checkpoints.claude;
  const { desired } = checkpoint;
  checkpoint.previous = { ...desired };
  await withLocalLock(f.root, () => writeDescriptor(f.root, pending));
  writeFileSync(fence, JSON.stringify({ version: 1, from: olderEngine, to: bundled }), { mode: 0o600 });
  putEntry(f, 'claude', { ...desired, engineId: olderEngine });
  appendFileSync(executableFor(f.root, bundled), '\n// Synthetic verification failure\n');

  const output = operator(f, setup, { code: 2 });
  assert.match(output, /Uninstall all local connections/u);
  assert.match(output, /^\s*npx @cairn-ink\/memory uninstall --local\s*$/mu);
  assert.doesNotMatch(output, /^\s*npx @cairn-ink\/memory setup --local\s*$/mu);
});

for (const change of ['engine generation', 'Node path']) {
  test(`setup finishes an older reattach when only the ${change} changed`, linux, async t => {
    const { f, descriptorPath, target, dev, ino, pending, fence, bundled } = await pendingReattach(t);
    pending.installerVersion = '0.7.3';
    if (change === 'engine generation') pending.migration.targetEngineId = pending.engine.id = olderEngine;
    else pending.node = join(f.parent, 'previous-node');
    const { desired } = pending.operation.checkpoints.claude;
    Object.assign(desired, { node: pending.node, engineId: pending.engine.id });
    await withLocalLock(f.root, () => writeDescriptor(f.root, pending));

    // Manual registration completed after setup exited, before a receipt could
    // be written. The pending checkpoint still owns this exact entry.
    const configPath = join(f.home, '.claude.json');
    const config = readJSON(configPath);
    config.mcpServers['cairn-local'] = { type: 'stdio', command: desired.node, args: vectorArguments(f.root, desired) };
    writeFileSync(configPath, JSON.stringify(config));
    const oldDirectory = join(f.root, 'engine', olderEngine);
    if (change === 'engine generation') mkdirSync(oldDirectory, { mode: 0o700 });

    operator(f, setup);
    const installed = readJSON(descriptorPath);
    assert.equal(installed.state, 'installed');
    assert.equal(installed.operation, null);
    assert.equal(installed.node, process.execPath);
    assert.equal(installed.engine.id, bundled);
    assert.equal(installed.migration.targetEngineId, bundled);
    assert.deepEqual(installed.migration.cutover, pending.migration.cutover);
    assert.equal(existsSync(fence), false);
    if (change === 'engine generation') assert.equal(existsSync(oldDirectory), true);

    const vector = { ...desired, engineId: bundled, node: process.execPath };
    assert.deepEqual(installed.clients.claude.vector, vector);
    assert.deepEqual(claude(f), { type: 'stdio', command: process.execPath, args: vectorArguments(f.root, vector) });
    const identity = statSync(target);
    assert.equal(identity.dev, dev);
    assert.equal(identity.ino, ino);
    call(f, 'remember_memory', { content: afterReattach });
    for (const [query, phrase] of [['malachite', beforeDetach], ['lapis', whileDetached], ['jasper', afterReattach]]) {
      const found = call(f, 'read_memory_context', { query, types: ['memory'], intent: 'current' });
      assert.ok(JSON.stringify(found.items).includes(phrase), JSON.stringify(found.items));
    }
  });
}

// The legacy stop answers still_running for this one process; any other daemon
// action keeps the real module.
function busyStopPreload(f) {
  const hooks = join(f.parent, 'busy-stop-hooks.mjs');
  writeFileSync(hooks, `
export async function load(url, context, next) {
  if (!url.endsWith('/adapters/mcp/local-daemon-liveness.mjs')) return next(url, context);
  const real = JSON.stringify(url + '?real');
  return { format: 'module', shortCircuit: true, source:
    'import { runDaemonCommand as real } from ' + real + ';\\n' +
    'export * from ' + real + ';\\n' +
    'export async function runDaemonCommand(args, io) {\\n' +
    '  if (args[0] !== "stop") return real(args, io);\\n' +
    '  io.write(JSON.stringify({ stopped: 0, still_running: 1 }) + "\\\\n");\\n' +
    '  return 0;\\n' +
    '}\\n' };
}
`);
  const preload = join(f.parent, 'busy-stop.mjs');
  writeFileSync(preload, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
  return preload;
}

test('a busy daemon stop keeps the switch fence and the next setup finishes', linux, async t => {
  const { f, descriptorPath, target, dev, ino, pending, fence, bundled } = await pendingReattach(t);
  pending.installerVersion = '0.7.3';
  pending.migration.targetEngineId = pending.engine.id = olderEngine;
  const { desired } = pending.operation.checkpoints.claude;
  desired.engineId = olderEngine;
  await withLocalLock(f.root, () => writeDescriptor(f.root, pending));
  putEntry(f, 'claude', desired);
  const oldDirectory = join(f.root, 'engine', olderEngine);
  mkdirSync(oldDirectory, { mode: 0o700 });
  const before = readFileSync(descriptorPath);

  const busy = operator(f, setup, { code: 2, preload: busyStopPreload(f) });
  assert.match(busy, /The legacy daemon is still running\.\s+Close local Cairn\s+sessions, then retry\./u);
  assert.doesNotMatch(busy, /--purge-config/u);
  assert.deepEqual(readFileSync(descriptorPath), before);
  assert.deepEqual(readJSON(fence), { version: 1, from: olderEngine, to: bundled });
  assert.deepEqual(claude(f), { type: 'stdio', command: desired.node, args: vectorArguments(f.root, desired) });

  operator(f, setup);
  const installed = readJSON(descriptorPath);
  assert.equal(installed.state, 'installed');
  assert.equal(installed.operation, null);
  assert.equal(installed.engine.id, bundled);
  assert.equal(installed.migration.targetEngineId, bundled);
  assert.equal(existsSync(fence), false);
  assert.equal(existsSync(oldDirectory), true);
  const vector = { ...desired, engineId: bundled, node: process.execPath };
  assert.deepEqual(installed.clients.claude.vector, vector);
  assert.deepEqual(claude(f), { type: 'stdio', command: process.execPath, args: vectorArguments(f.root, vector) });
  const identity = statSync(target);
  assert.equal(identity.dev, dev);
  assert.equal(identity.ino, ino);
  call(f, 'remember_memory', { content: afterReattach });
  for (const [query, phrase] of [['malachite', beforeDetach], ['lapis', whileDetached], ['jasper', afterReattach]]) {
    const found = call(f, 'read_memory_context', { query, types: ['memory'], intent: 'current' });
    assert.ok(JSON.stringify(found.items).includes(phrase), JSON.stringify(found.items));
  }
});

for (const operation of ['mismatched destination', 'uninstall']) {
  test(`setup still refuses a pending ${operation}`, linux, async t => {
    const { f, descriptorPath, pending, fence } = await pendingReattach(t);
    if (operation === 'uninstall') beginOperation(pending, 'uninstall', ['claude'], { claude: f.home });
    else pending.operation.checkpoints.claude.destination = join(f.parent, 'other-home');
    await withLocalLock(f.root, () => writeDescriptor(f.root, pending));
    const before = readFileSync(descriptorPath);
    if (operation === 'uninstall') {
      // The CLI routes `uninstalling` elsewhere. Exercise reattach's guard directly.
      await assert.rejects(reattachActiveLocal({}, {}, { root: f.root, descriptor: pending }, { env: f.env }),
        { key: 'local_recovery_required', code: 2 });
    } else {
      const output = operator(f, setup, { code: 2 });
      assert.match(output, /^Cannot inspect {2}memory settings \(\)\. Nothing was changed\.$/mu);
    }
    assert.deepEqual(readFileSync(descriptorPath), before);
    assert.equal(claude(f), undefined);
    assert.equal(existsSync(fence), false);
  });
}
