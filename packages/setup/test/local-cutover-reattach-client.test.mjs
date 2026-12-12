import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { observedVector } from '../lib/local-claude.mjs';
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { claude, codex, confirm, installer, launch, legacyFixture, linux, operator, prepare, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

const detach = ['uninstall', '--local', '--yes'];
const connected = client => '✓ ' + (client === 'claude' ? 'Claude Code' : 'Codex') + ' connected to local memory (cairn-local)';
const registration = (f, client) => client === 'claude' ? claude(f) : codex(f);
const descriptor = f => readDescriptor(f.root, { allowV2: true });

function snapshot(path) {
  const stat = lstatSync(path);
  const { mode, ino } = stat;
  if (stat.isDirectory()) return [mode, ino, readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
  if (stat.isSymbolicLink()) return [mode, ino, readlinkSync(path)];
  return [mode, ino, createHash('sha256').update(readFileSync(path)).digest('hex')];
}

async function activeFixture(t, { capture = false, switchNode = false } = {}) {
  const f = await legacyFixture(t, { both: true, capture });
  const files = { claude: join(f.home, '.claude.json'), codex: join(f.env.CODEX_HOME, 'config.toml') };
  // The fixture normally pins a Node symlink, which triggers a generation switch on the first repair.
  if (!switchNode) {
    await withLocalLock(f.root, async () => {
      const current = await readDescriptor(f.root);
      current.node = process.execPath;
      for (const [client, path] of Object.entries(files)) {
        current.clients[client].vector.node = process.execPath;
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll(f.node, process.execPath));
      }
      await writeDescriptor(f.root, current);
    });
  }
  assert.match(operator(f, prepare), /Local cutover verified/u);
  assert.match(operator(f, confirm), /Local cutover active/u);
  const { clients, migration } = await descriptor(f);
  const target = captureTargetFor(migration.cutover.sourcePath, migration.cutover.attemptId);
  return { f, files, clients, migration, target };
}

async function detachClient(f, client) {
  operator(f, [...detach, '--client', client]);
  assert.equal((await descriptor(f)).clients[client], null);
  assert.equal(await registration(f, client), undefined);
}

for (const client of ['claude', 'codex']) {
  test('setup --local --client ' + client + ' restores the confirmed registration and active receipt', linux, async t => {
    const { f, files, clients, migration, target } = await activeFixture(t);
    const other = client === 'claude' ? 'codex' : 'claude';
    const before = readFileSync(files[client]);
    const untouched = readFileSync(files[other]);
    // Confirm keeps the source receipt in installation.json and publishes the active vector to the CLI.
    const vector = observedVector(f.root, await registration(f, client), true);
    assert.equal(vector.node, process.execPath);
    assert.equal(vector.engineId, migration.targetEngineId);
    assert.equal(vector.databasePath, target);
    await detachClient(f, client);
    const output = operator(f, [...setup, '--client', client]);
    assert.ok(output.split('\n').includes(connected(client)), output);
    assert.ok(!output.includes(connected(other)), output);
    const after = await descriptor(f);
    assert.deepEqual(readFileSync(files[client]), before);
    assert.equal(JSON.stringify(after.clients[client]), JSON.stringify({ ...clients[client], vector }));
    assert.deepEqual(readFileSync(files[other]), untouched);
    assert.equal(JSON.stringify(after.clients[other]), JSON.stringify(clients[other]));
    assert.match(operator(f, ['status']), /Local cutover active/u);

    // A second detach starts with an active receipt. Both receipts must now round-trip verbatim.
    await detachClient(f, client);
    operator(f, [...setup, '--client', client]);
    assert.equal(JSON.stringify((await descriptor(f)).clients), JSON.stringify(after.clients));
  });
}

test('setup --local selects both available clients after detaching Claude Code', linux, async t => {
  const { f, files } = await activeFixture(t);
  const before = readFileSync(files.claude);
  await detachClient(f, 'claude');
  const output = operator(f, setup);
  assert.deepEqual(output.split('\n').filter(line => line.includes('connected to local memory')),
    [connected('claude'), connected('codex')], output);
  assert.deepEqual(readFileSync(files.claude), before);
  const { clients } = await descriptor(f);
  assert.ok(clients.claude && clients.codex);
});

test('a missing detached Claude CLI refuses setup without changing the store or registrations', linux, async t => {
  const { f, files, target } = await activeFixture(t);
  await detachClient(f, 'claude');
  renameSync(join(f.env.PATH, 'claude'), join(f.env.PATH, 'unavailable'));
  const inventory = () => [f.root, target, files.claude, files.codex].map(snapshot);
  const before = inventory();
  const output = operator(f, [...setup, '--client', 'claude'], { code: 2 });
  assert.ok(output.includes('Cannot inspect Claude Code memory settings (CLI). Nothing was changed.'), output);
  assert.doesNotMatch(output, /setup complete/iu);
  assert.deepEqual(inventory(), before);
});

for (const enabled of [true, false]) {
  test('reattaching Claude Code respects capture enabled=' + enabled, linux, async t => {
    const { f, migration } = await activeFixture(t, { capture: true });
    const settings = join(f.home, '.claude', 'settings.json');
    const confirmed = readJSON(settings).hooks;
    assert.ok(confirmed.SessionStart.length);
    writeFileSync(join(f.root, 'capture-settings.json'), JSON.stringify({ version: 1, clients: {
      claude: { enabled, noticed: true, engineId: migration.sourceEngineId, node: process.execPath },
    } }), { mode: 0o600 });
    await detachClient(f, 'claude');
    assert.deepEqual(readJSON(settings).hooks, {});
    const output = operator(f, [...setup, '--client', 'claude']);
    assert.deepEqual(readJSON(settings).hooks, enabled ? confirmed : {});
    assert.ok(output.includes(connected('claude')), output);
    assert.ok(claude(f));
  });
}

test('a Node switch repairs the attached client and reattaches the requested client before status', linux, async t => {
  const { f, target } = await activeFixture(t, { switchNode: true });
  await detachClient(f, 'claude');
  const output = operator(f, [...setup, '--client', 'claude']);
  assert.match(operator(f, ['status']), /Local cutover active/u);
  const current = await descriptor(f);
  for (const client of ['claude', 'codex']) {
    assert.ok(output.includes(connected(client)), output);
    const vector = observedVector(f.root, await registration(f, client), true);
    assert.equal(vector.node, process.execPath);
    assert.equal(vector.engineId, current.migration.targetEngineId);
    assert.equal(vector.databasePath, target);
  }
});

test('manual-only reattachment leaves the receipt absent and does not claim completion', linux, async t => {
  const { f } = await activeFixture(t);
  await detachClient(f, 'claude');
  writeFileSync(join(f.parent, 'claude-state.json'), JSON.stringify({ noMcp: true }));
  const output = operator(f, [...setup, '--client', 'claude'], { code: 1 });
  assert.doesNotMatch(output, /setup complete/iu);
  assert.equal(claude(f), undefined);
  assert.equal((await descriptor(f)).clients.claude, null);
});

test('setup refuses a fully detached active store with no available clients', linux, async t => {
  const { f } = await activeFixture(t);
  operator(f, detach);
  for (const client of ['claude', 'codex']) renameSync(join(f.env.PATH, client), join(f.env.PATH, client + '-hidden'));
  const before = snapshot(f.root);
  const output = operator(f, setup, { code: 2 });
  assert.match(output, /Neither Claude Code nor Codex was found/u);
  assert.doesNotMatch(output, /setup complete/iu);
  assert.deepEqual(snapshot(f.root), before);
});

test('interactive setup prompts only for the detached client and honors the local defaults', linux, async t => {
  const { f } = await activeFixture(t);
  const entry = join(f.parent, 'accept-defaults.mjs');
  writeFileSync(entry, `
    import { main } from ${JSON.stringify(new URL('../lib/setup.mjs', import.meta.url).href)};
    process.exitCode = await main(process.argv.slice(2), { interactive: true, prompt: async question => {
      console.log(question.trim());
      return '';
    } });
  `);
  await detachClient(f, 'claude');
  const prompts = () => operator(f, setup, { entry }).split('\n').filter(line => line.startsWith('? Connect'));
  assert.deepEqual(prompts(), ['? Connect Claude Code? (Y/n)']);
  assert.ok(claude(f));
  await detachClient(f, 'codex');
  assert.deepEqual(prompts(), ['? Connect Codex? (y/N)']);
  assert.equal(await codex(f), undefined);
  assert.equal((await descriptor(f)).clients.codex, null);
});

function disableMcpAdd(f, client) {
  writeFileSync(join(f.parent, client + '-state.json'), JSON.stringify(client === 'claude' ? { noMcp: true } : { noMcpAdd: true }));
}

async function querySibling(f, client) {
  const { command: node, args: [entry, ...args] } = await registration(f, client);
  // The fixture stops Claude's daemon on cleanup. Run Codex in-process when Claude is detached.
  const env = client === 'codex' ? { NODE_OPTIONS: '--max-old-space-size=4096' } : {};
  const input = tool('find_memory_candidates', { query: 'synthetic zircon', intent: 'current', types: ['memory'] });
  const result = launch(f, entry, args, { node, env, input });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(JSON.parse(result.stdout).result.content[0].text);
  assert.equal(payload.ok, true, result.stdout);
  assert.deepEqual(payload.value.items, []);
}

for (const client of ['claude', 'codex']) {
  const sibling = client === 'claude' ? 'codex' : 'claude';
  for (const refusal of ['manual', 'conflict']) {
    test(`a ${refusal} refusal adding ${client} during a Node switch leaves ${sibling} serving MCP`, linux, async t => {
      const { f, files, migration } = await activeFixture(t, { switchNode: true });
      const original = readFileSync(files[client]);
      assert.equal((await registration(f, client)).command, f.node);
      await detachClient(f, client);
      await querySibling(f, sibling);
      if (refusal === 'manual') disableMcpAdd(f, client);
      else writeFileSync(files[client], original);
      const before = readFileSync(files[client]);
      const output = operator(f, [...setup, '--client', client], { code: refusal === 'manual' ? 1 : 2 });
      if (refusal === 'manual') assert.match(output, /lacks the required MCP commands/u);
      else assert.match(output, client === 'claude' ? /The Claude Code local entry changed/u : /Codex settings changed/u);
      assert.deepEqual(readFileSync(files[client]), before);
      assert.equal((await descriptor(f)).clients[client], null);
      await querySibling(f, sibling);
      assert.equal(existsSync(join(f.root, '.cutover-' + migration.cutover.id, 'repair.json')), false);
    });
  }
}

test('a stale Codex receipt cannot complete setup when neither CLI can register', linux, async t => {
  const { f, files } = await activeFixture(t);
  await detachClient(f, 'claude');
  writeFileSync(files.codex, '');
  assert.ok((await descriptor(f)).clients.codex);
  for (const client of ['claude', 'codex']) disableMcpAdd(f, client);
  const output = operator(f, setup, { code: 1 });
  assert.equal(claude(f), undefined);
  assert.equal(await codex(f), undefined);
  assert.doesNotMatch(output, /setup complete|Next: reopen/iu);
});

for (const args of [setup, [...setup, '--client', 'claude']]) {
  test(args.join(' ') + ' refuses an interrupted last-client uninstall after both removals', linux, async t => {
    const { f } = await activeFixture(t);
    await detachClient(f, 'claude');
    const path = join(f.root, 'installation.json');
    const preload = join(f.parent, 'interrupt-uninstall.mjs');
    writeFileSync(preload, `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        if (to === ${JSON.stringify(path)} && JSON.parse(await fs.readFile(from, 'utf8')).state === 'uninstalled') {
          process.kill(process.pid, 'SIGKILL');
        }
        return rename(from, to);
      };
      syncBuiltinESMExports();
    `);
    const killed = launch(f, installer, [...detach, '--client', 'codex', '--lang', 'en'], { preload });
    assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
    const lock = join(f.root, '.setup.lock');
    const owner = readJSON(lock);
    assert.equal(owner.pid, killed.pid);
    assert.equal(owner.child, null);
    assert.throws(() => process.kill(owner.pid, 0), { code: 'ESRCH' });
    unlinkSync(lock);
    const pending = readJSON(path);
    assert.equal(pending.state, 'uninstalling');
    assert.equal(pending.operation.checkpoints.codex.state, 'detached');
    assert.deepEqual(pending.clients, { claude: null, codex: null });
    assert.equal(claude(f), undefined);
    assert.equal(await codex(f), undefined);
    const output = operator(f, args, { code: 2 });
    assert.ok(output.includes('Local setup is unfinished. Uninstall all local connections without --client.'), output);
    assert.ok(output.split('\n').includes('npx @cairn-ink/memory uninstall --local'), output);
    assert.deepEqual(readJSON(path), pending);
  });
}
