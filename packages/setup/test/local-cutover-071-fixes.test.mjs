import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { legacyProvenanceFile } from '../lib/local-descriptor.mjs';
import { confirm, installer, launch, legacyFixture, linux, operator, setup } from './local-cutover-fix-support.mjs';

const pending = 'A local upgrade is waiting for confirmation. Run local-cutover --confirm to finish it, ' +
  'or local-cutover --abort to go back, then run this command again.';
const flat = text => text.replace(/\s+/gu, ' ');

test('the packaged README gives Linux and macOS users the same verify and confirm instructions', () => {
  const { files } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(files.includes('README.md'));
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(flat(readme), /On Linux and macOS, rerun local setup to verify a supported legacy installation for cutover\./u);
  assert.match(flat(readme), /`cairn-memory local-cutover --confirm` switches the registered clients/u);
});

// Simulates a prepare that reaches verified while the command waits for the
// lock: the first .setup.lock open swaps in the verified descriptor bytes.
const racer = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const lock = process.env.PENDING_RACE_LOCK, descriptor = process.env.PENDING_RACE_DESCRIPTOR;
const bytes = fs.readFileSync(process.env.PENDING_RACE_BYTES);
const original = fs.promises.open;
let swapped = false;
fs.promises.open = function (path, ...rest) {
  if (!swapped && path === lock) { swapped = true; fs.writeFileSync(descriptor, bytes, { mode: 0o600 }); }
  return original.call(this, path, ...rest);
};
syncBuiltinESMExports();
`;

test('uninstall --yes and config --local-capture get the pending message when a prepare finishes during their lock wait', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  const descriptorPath = join(f.root, 'installation.json');
  const legacy = readFileSync(descriptorPath);
  assert.match(operator(f, setup), /Local cutover verified/u);
  const verifiedBytes = join(f.parent, 'verified-installation.json');
  writeFileSync(verifiedBytes, readFileSync(descriptorPath), { mode: 0o600 });
  const preload = join(f.parent, 'pending-race.mjs');
  writeFileSync(preload, racer, { mode: 0o600 });
  for (const args of [['uninstall', '--local', '--yes'], ['uninstall', '--local', '--yes', '--purge-config'],
    ['config', '--local-capture', 'off']]) {
    await t.test(args.join(' '), () => {
      // The command first reads the legacy (pre-cutover) descriptor.
      writeFileSync(descriptorPath, legacy, { mode: 0o600 });
      const result = launch(f, installer, [...args, '--lang', 'en'], { preload, env: {
        PENDING_RACE_LOCK: join(f.root, '.setup.lock'), PENDING_RACE_DESCRIPTOR: descriptorPath, PENDING_RACE_BYTES: verifiedBytes } });
      const output = result.stdout + result.stderr;
      assert.equal(result.status, 2, output);
      assert.ok(flat(output).includes(pending), output);
      assert.doesNotMatch(output, /purge-config|cannot be read safely|memories are still on this computer/u, output);
    });
  }
  writeFileSync(descriptorPath, readFileSync(verifiedBytes), { mode: 0o600 });
});

test('a caught uninstall pending refusal gives cutover commands without a retry footer', linux, async t => {
  const f = await legacyFixture(t);
  const preload = join(f.parent, 'uninstall-pending.mjs');
  const errors = new URL('../lib/errors.mjs', import.meta.url).href;
  writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { SetupError } from ${JSON.stringify(errors)};
const original = fs.promises.open;
fs.promises.open = function (path, ...rest) {
  if (path === ${JSON.stringify(join(f.root, '.setup.lock'))}) throw new SetupError('local_cutover_pending', 2);
  return original.call(this, path, ...rest);
};
syncBuiltinESMExports();
`, { mode: 0o600 });
  const result = launch(f, installer, ['uninstall', '--local', '--yes', '--purge-config', '--lang', 'en'], { preload });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 2, output);
  assert.ok(flat(output).includes(pending), output);
  assert.doesNotMatch(output, /npx @cairn-ink\/memory uninstall --local/u, output);
});

test('purge removes a symlinked provenance sidecar without touching its target, so the recovery advice works', linux, async t => {
  const f = await legacyFixture(t);
  const target = join(f.parent, 'synthetic-sidecar-target.json');
  writeFileSync(target, '{"synthetic":true}\n', { mode: 0o600 });
  const sidecar = join(f.root, legacyProvenanceFile);
  symlinkSync(target, sidecar);
  // The recovery advice is `uninstall --local --purge-config`. It used to refuse the
  // symlinked sidecar after detaching, so repeating the advice could never finish.
  const purged = launch(f, installer, ['uninstall', '--local', '--purge-config', '--yes', '--lang', 'en']);
  assert.equal(purged.status, 0, purged.stdout + purged.stderr);
  assert.equal(existsSync(sidecar) || (() => { try { lstatSync(sidecar); return true; } catch { return false; } })(), false,
    'the symlinked sidecar was not removed');
  assert.equal(readFileSync(target, 'utf8'), '{"synthetic":true}\n', 'the link target must stay untouched');
});

test('the in-process status line is translated', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  const env = { LD_LIBRARY_PATH: join(f.parent, 'synthetic-lib') };
  const en = launch(f, installer, ['status', '--lang', 'en'], { env });
  assert.equal(en.status, 0, en.stdout + en.stderr);
  assert.match(flat(en.stdout), /MCP clients started with this environment are served in-process \(daemon skipped: daemon_node_injection\)\./u);
  const zh = launch(f, installer, ['status', '--lang', 'zh'], { env });
  assert.equal(zh.status, 0, zh.stdout + zh.stderr);
  // Output wraps by display width, even inside the code; compare without whitespace.
  assert.ok(zh.stdout.replace(/\s+/gu, '').includes('用這個環境啟動的MCP工具會在自己的程序裡服務（略過背景服務：daemon_node_injection）。'), zh.stdout);
  assert.doesNotMatch(zh.stdout, /MCP clients started with this environment/u);
});

test('config --local-capture refuses an unchanged v2 descriptor without a cutover, as the v1-only reread did', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  const descriptorPath = join(f.root, 'installation.json');
  const v2 = JSON.parse(readFileSync(descriptorPath, 'utf8'));
  v2.version = 'cairn-local-installation-v2';
  delete v2.migration;
  writeFileSync(descriptorPath, JSON.stringify(v2, null, 2) + '\n', { mode: 0o600 });
  const before = readFileSync(descriptorPath);
  // A regression could save the setting before refusing: compare presence and bytes.
  const settingsPath = join(f.root, 'capture-settings.json');
  const snapshot = () => existsSync(settingsPath) ? readFileSync(settingsPath).toString('base64') : null;
  const settings = snapshot();
  const result = launch(f, installer, ['config', '--local-capture', 'off', '--lang', 'en']);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 2, output);
  assert.match(output, /cannot be read safely/u, output);
  assert.ok(output.includes(descriptorPath), 'the recovery advice names installation.json\n' + output);
  assert.ok(readFileSync(descriptorPath).equals(before), 'the descriptor must stay unchanged');
  assert.equal(snapshot(), settings, 'capture settings must stay unchanged');
});
