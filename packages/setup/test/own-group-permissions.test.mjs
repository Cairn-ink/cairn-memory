import assert from 'node:assert/strict';
import { chmodSync, chownSync, lstatSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findOwnGroup } from '../../../integrations/client/own-group.mjs';
import { directory, nativeSnapshot, nativeWrite } from '../../../integrations/client/raw/local-setup-files.mjs';
import * as hosted from '../../../integrations/codex/qualification.mjs';
import * as local from '../../../packaging/core-local/capture-codex-qualification.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { clientBlocked, clientWritable, withClientChecks } from '../lib/client-permissions.mjs';
import { snapshot } from '../lib/codex.mjs';
import { desktopProfiles } from '../lib/handoff-install.mjs';
import { clientConfigDirectory } from '../lib/local-capture.mjs';
import { registerCodex, detachCodex } from '../lib/local-codex.mjs';
import { translator } from '../lib/messages.mjs';

const skip = process.platform !== 'linux' ? 'Private groups require Linux' :
  findOwnGroup() === undefined ? 'Cannot establish a private primary group' : false;
const other = process.getgroups?.().find(group => group !== process.getgid());

test('only the reviewed strict checks still use the group and other write mask', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const allowed = {
    'adapters/local-embedder/install.mjs': ['model pack parent'],
    'integrations/client/own-group.mjs': ['system account files'],
    'integrations/client/raw/local-codex-qualification.mjs': ['legacy background probe'],
    'integrations/client/private-state.mjs': ['shared with the plugins, for folders that Cairn makes'],
    'integrations/client/raw/local-host-profile.mjs': ['installed plugin profile'],
    'packages/setup/lib/local-mode.mjs': ['existing ancestor of an unopened database'],
    'integrations/openclaw/lib/private-state.mjs': ['separately maintained observer copy'],
    'plugins/cairn-memory/lib/private-state.mjs': ['separately maintained plugin copy'],
    'plugins/cairn-memory/scripts/hook.mjs': ['the plugin takes the write permission away from its own data folder'],
  };
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (['node_modules', '.git', 'test', 'tools', 'docs', 'conformance'].includes(entry.name)) continue;
      const path = dir ? dir + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.[cm]?[jt]sx?$/u.test(path)) {
        const count = readFileSync(join(root, path), 'utf8').match(/&\s*0o022n?\b/gu)?.length ?? 0;
        // Generated copies have the same policy and multiplicity as their sources.
        const source = path.replace(/^packages\/setup\/runtime\/(?:cutover\/files\/)?/u, '');
        assert.ok(count <= (allowed[source]?.length ?? 0), path);
      }
    }
  }
  walk('');
});

test('only an unambiguous mode without an ACL passes, once per command', { skip }, () => {
  const info = { mode: 0o775, gid: findOwnGroup() };
  let calls = 0;
  const run = (program, args, options) => {
    calls++;
    assert.equal(program, '/bin/ls');
    assert.deepEqual(args, ['-ld', '--', '/test path']);
    assert.deepEqual(options.env, { LC_ALL: 'C' });
    assert.equal(options.timeout, 2000);
    assert.equal(options.shell, false);
    return { status: 0, stdout: 'drwxrwxr-x 2 user user 4096 ...' };
  };
  withClientChecks(() => {
    for (let i = 0; i < 2; i++) assert.equal(clientWritable('/test path', info, run), false);
  });
  assert.equal(calls, 1);
  for (const result of [{ status: 0, stdout: 'drwxrwxr-x+ 2 user user 4096 ...' },
    { status: 0, stdout: '' }, { status: 0, stdout: '?????????? 2' }, { status: null, error: Error() }]) {
    assert.equal(clientWritable('/test path', info, () => result), true);
  }
  assert.equal(clientWritable('/test path', { ...info, mode: 0o777 }, run), true);
  assert.equal(clientWritable('/test path', { ...info, mode: 0o755 }, run), false);
  assert.equal(calls, 1);
});

for (const foreign of [false, true]) test(foreign ? 'another group' : 'other-writable client paths',
  { skip: skip || (foreign && other === undefined && 'No second group') }, async t => {
    const { path: home } = createTestWorkspace(t);
    const env = { HOME: home, PATH: home }, folder = join(home, '.codex'), path = join(folder, 'config.toml');
    const refuse = target => {
      if (foreign) chownSync(target, process.getuid(), other);
      chmodSync(target, foreign ? 0o775 : 0o777);
    };
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(path, 'synthetic');
    const request = { client: 'codex', clientConfigPath: path };
    const before = await nativeSnapshot(path, request);
    const rejectNative = async () => {
      await assert.rejects(nativeSnapshot(path, request), { reason: 'unsafe_path' });
      await assert.rejects(nativeWrite(path, 'changed', before, request), { reason: 'unsafe_path' });
      assert.equal(readFileSync(path, 'utf8'), 'synthetic');
    };
    refuse(path);
    await rejectNative();
    const profile = () => desktopProfiles({ clients: ['codex'], env, home });
    await assert.rejects(snapshot(path), /unsafe_config/u);
    await assert.rejects(profile());
    for (const q of [local, hosted]) await assert.rejects(q.binaryIdentity(path), /unsafe_binary/u);
    chmodSync(path, 0o600);
    refuse(folder);
    await assert.rejects(directory(folder), { reason: 'unsafe_path' });
    await rejectNative();
    await assert.rejects(profile());
    await assert.rejects(clientConfigDirectory('codex', env), { key: 'local_root_invalid' });
    await assert.rejects(registerCodex({ env, checkpoint: { destination: path } }), { key: 'codex_directory' });
    await assert.rejects(detachCodex({ env }), { key: 'codex_directory' });
    const config = join(folder, 'cairn/installation.json');
    await assert.rejects(hosted.repairVerdicts(config), /unsafe_home/u);
    assert.equal((await local.savingVerdict(config)).status, 'changed');
  });

test('only client directories accept the private group, private leaves still require 0700', { skip }, async t => {
  const { path } = createTestWorkspace(t);
  await directory(path, true);
  for (const mode of [0o750, 0o755, 0o775]) {
    chmodSync(path, mode);
    await directory(path);
    await assert.rejects(directory(path, true), { reason: 'unsafe_path' });
  }
});

test('status checks the newest transcript only and quotes the fix', { skip }, async t => {
  const { path: home } = createTestWorkspace(t);
  const env = { HOME: home, PATH: home };
  const dir = join(home, '.codex/sessions/2026/12/22');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = join(dir, 'old.jsonl'), newest = join(dir, "Jane's chat.jsonl");
  for (const path of [old, newest]) writeFileSync(path, 'synthetic', { mode: 0o600 });
  chmodSync(old, 0o777);
  utimesSync(old, 1, 1);
  const lines = [], status = () => clientBlocked('codex', { env, t: translator('en'), write: line => lines.push(line) }, { saving: true });
  assert.equal(await status(), false);
  chmodSync(newest, 0o777);
  assert.equal(await status(), true);
  assert.equal(lines[0], 'Cairn may not be saving your Codex conversations.');
  assert.ok(lines[1].endsWith("chmod go-w ~/'.codex/sessions/2026/12/22/Jane'\\''s chat.jsonl'"));
  assert.equal(lstatSync(newest).mode & 0o777, 0o777);
});

test('cloud mode refuses nothing that only local mode reads', { skip }, async t => {
  const { path: home } = createTestWorkspace(t);
  const lines = [], context = { env: { HOME: home, PATH: home }, t: translator('en'), write: line => lines.push(line) };
  const open = (...paths) => { for (const path of paths) chmodSync(join(home, path), 0o777); };
  mkdirSync(join(home, '.claude/projects/one'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.codex/sessions/2026'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.claude/settings.json'), '{}');
  open('.claude/projects', '.codex/sessions', '.codex/sessions/2026');
  assert.equal(await clientBlocked('claude', context, { hosted: true, handoff: true }), false);
  assert.equal(await clientBlocked('codex', context, { hosted: true, saving: true }), false);
  open('.claude', '.claude/settings.json');
  assert.equal(await clientBlocked('claude', context, { hosted: true }), false);
  assert.deepEqual(lines, []);
  // Setting up temporary tasks changes the settings of Claude Code.
  assert.equal(await clientBlocked('claude', context, { hosted: true, handoff: true }), true);
  for (const client of ['claude', 'codex']) assert.equal(await clientBlocked(client, context), true, client);
});

test('a named ACL blocks setup and status but the save path does not start ls', { skip }, async t => {
  const { path: home } = createTestWorkspace(t);
  const env = { HOME: home, PATH: home };
  const folder = join(home, '.codex'), config = join(folder, 'config.toml');
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(config, 'synthetic');
  const project = join(folder, 'sessions/2026'), transcript = join(project, 'chat.jsonl');
  mkdirSync(project, { mode: 0o700, recursive: true });
  writeFileSync(transcript, 'synthetic', { mode: 0o600 });
  const program = join(home, 'codex'), server = join(folder, 'packages/app-server-daemon/current/bin');
  mkdirSync(server, { recursive: true, mode: 0o700 });
  const hooks = join(folder, 'hooks.json');
  for (const path of [program, join(server, 'codex'), hooks]) writeFileSync(path, 'synthetic', { mode: 0o700 });
  const lines = [], context = { env, t: translator('en'), write: line => lines.push(line) };
  for (const path of [folder, config, hooks, project, transcript, program, join(server, 'codex')]) {
    chmodSync(path, 0o775);
    let calls = 0;
    await withClientChecks(async () => {
      assert.ok(await clientBlocked('codex', context, { saving: true }));
      if (path === folder) {
        await assert.rejects(clientConfigDirectory('codex', env));
        await assert.rejects(detachCodex({ env }), { key: 'codex_directory' });
      }
      if (path === config) await assert.rejects(snapshot(path), /unsafe_config/u);
      if (path === folder || path === config) await assert.rejects(desktopProfiles({ clients: ['codex'], env, home }));
    }, (_, args) => {
      calls++;
      assert.equal(args[2], path);
      return { status: 0, stdout: 'drwxrwxr-x+ 2 owner group 4096 ...' };
    });
    assert.equal(calls, 1);
    assert.ok(lines.at(-1).includes('chmod go-w ~' + path.slice(home.length)));
    chmodSync(path, 0o700);
  }
});

test('even a private group cannot authorize another owner’s writable Codex', { skip }, async t => {
  const { path } = createTestWorkspace(t);
  const binary = join(path, 'codex');
  writeFileSync(binary, 'synthetic');
  chmodSync(binary, 0o775);
  for (const q of [local, hosted]) assert.match(await q.binaryIdentity(binary), /^[0-9a-f]{64}$/u);
  const uid = process.getuid();
  const mock = t.mock.method(process, 'getuid', () => uid + 1);
  try {
    for (const q of [local, hosted]) await assert.rejects(q.binaryIdentity(binary), /unsafe_binary/u);
    chmodSync(binary, 0o755);
    for (const q of [local, hosted]) assert.match(await q.binaryIdentity(binary), /^[0-9a-f]{64}$/u);
  } finally { mock.mock.restore(); }
});
