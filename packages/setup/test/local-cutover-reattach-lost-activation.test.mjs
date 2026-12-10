import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openStorage } from '../../../packaging/core-local/adapter-slot.mjs';
import { codexSnippet } from '../lib/local-codex.mjs';
import { vectorArguments, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { claude, confirm, launch, legacyFixture, linux, operator, prepare, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

// The fixture helpers below match local-cutover-reattach-generation.test.mjs.
const uninstall = ['uninstall', '--local', '--yes'];
const olderEngine = 'core-local-v1-' + 'b'.repeat(64);
const beforeDetach = 'Synthetic malachite memory before detach.';
const whileDetached = 'Synthetic lapis memory while detached.';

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

test('a pending reattach that lost its activation receipt gives issue advice before client guidance', linux, async t => {
  const fixture = await pendingReattach(t, { both: true });
  const { f, descriptorPath, target, fence } = fixture;
  // Another client still uses the outgoing generation, as in the selective-setup refusal.
  const earlier = await setEarlierCheckpoint(fixture, 'claude');
  const claudePath = putEntry(f, 'claude', earlier);
  const codexPath = putEntry(f, 'codex', earlier);
  const activation = join(fence, '..', 'activation.json');
  assert.equal(existsSync(activation), true);
  unlinkSync(activation);
  const paths = [descriptorPath, claudePath, codexPath, target];
  const before = paths.map(path => readFileSync(path));
  const engine = join(f.root, 'engine');
  const generations = readdirSync(engine).sort();
  for (const args of [[...setup, '--client', 'claude'], setup, uninstall]) {
    await t.test(args.join(' '), () => {
      const output = operator(f, args, { code: 2 });
      assert.match(output, /Your memories are still on this computer\./u);
      assert.match(output, /^local_recovery_required \S+$/mu);
      assert.doesNotMatch(output, /npx @cairn-ink\/memory uninstall --local/u);
      assert.doesNotMatch(output, /--purge-config/u);
      assert.deepEqual(paths.map(path => readFileSync(path)), before);
      assert.deepEqual(readdirSync(engine).sort(), generations);
      assert.equal(existsSync(fence), false);
    });
  }
});
