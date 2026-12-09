import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openStorage } from '../../../packaging/core-local/adapter-slot.mjs';
import { reattachActiveLocal } from '../lib/local-cutover-reattach.mjs';
import { beginOperation, vectorArguments, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { claude, confirm, launch, legacyFixture, linux, operator, prepare, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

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

async function pendingReattach(t) {
  const f = await legacyFixture(t);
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

  const clientState = join(f.parent, 'claude-state.json');
  writeFileSync(clientState, JSON.stringify({ noMcp: true }));
  operator(f, setup, { code: 1 });
  writeFileSync(clientState, '{}');
  const pending = readJSON(descriptorPath);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.operation.kind, 'setup');
  assert.deepEqual(pending.operation.clients, ['claude']);
  assert.equal(claude(f), undefined);
  const fence = join(f.root, '.cutover-' + active.migration.cutover.id, 'repair.json');
  assert.equal(existsSync(fence), false);
  return { f, descriptorPath, target, dev, ino, pending, fence, bundled: active.migration.targetEngineId };
}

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
