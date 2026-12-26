import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { invoke } from './capture-decision-model.mjs';
import { linux } from './local-cutover-fix-support.mjs';
import { back, flat, follow, installation, nothingToSay } from './saving-support.mjs';

// The upgrade exchanges the entries of the earlier engine one for one. When one was gone or changed, it stopped at the
// confirmation for good, and neither tool saved from then on.
const json = edit => text => { const config = JSON.parse(text); edit(config); return JSON.stringify(config, null, 2); };
const cases = [
  ['empty settings', 'claude', () => '{}\n'],
  ['one entry gone', 'codex', json(({ hooks }) => { delete hooks.Stop; })],
  ['another time limit', 'claude', json(({ hooks }) => { hooks.Stop[0].hooks[0].timeout = 30; })],
  ['a matcher', 'claude', json(({ hooks }) => { hooks.SessionStart[0].matcher = ''; })],
  ['the plugin', 'claude', json(config => { config.enabledPlugins = { 'cairn-memory@cairn-memory': true }; }), true],
  ['another Cairn hook', 'codex', json(({ hooks }) => { hooks.Stop.push({ hooks: [{ type: 'command', command: '/opt/cairn-memory/other' }] }); }), true],
  ['damaged settings', 'claude', text => text.slice(0, -9), true],
];
const unsaved = 'Claude Code and Codex conversations are not saved until the upgrade is finished.';
const says = (f, command, status, text) => {
  const result = invoke(f, command);
  assert.equal(result.status, status, result.stdout + result.stderr);
  assert.ok(flat(result.stdout).endsWith(text), `${command}\n${result.stdout}\n${text}`);
};
const speak = (f, text) => { for (const client of ['claude', 'codex']) assert.equal(f.conversation(client).say(`${client} ${text}`), true, `${client} ${text}`); };
const upgrades = f => {
  says(f, 'setup --local', 0, unsaved);
  assert.equal(f.run('local-cutover --confirm'), 'Local cutover active. Restart your MCP clients.');
  assert.equal(f.run('status'), nothingToSay);
  speak(f, 'after');
  assert.ok(f.saved().includes('claude before'));
};

test('an upgrade does not start when an entry is gone or changed, and the commands lead to it', linux, t => {
  const f = installation(t, { legacy: true });
  speak(f, 'before');
  for (const [what, client, edit, conflict] of cases) {
    const kept = readFileSync(f.native[client], 'utf8');
    writeFileSync(f.native[client], edit(kept), { mode: 0o600 });
    says(f, 'setup --local', 2, back(f, { changed: [client], conflicts: conflict ? [client] : [] }));
    // Nothing was changed: the other tool goes on.
    assert.equal(readdirSync(f.root).some(name => name.startsWith('.cutover-')), false, what);
    const other = client === 'claude' ? 'codex' : 'claude';
    assert.equal(f.conversation(other).say(`${other} beside ${what}`), true, what);
    if (conflict) writeFileSync(f.native[client], kept, { mode: 0o600 });
    follow(f, client);
    speak(f, 'after ' + what);
  }
  upgrades(f);
});

test('a prepared upgrade that cannot be confirmed says how to go back', linux, t => {
  const f = installation(t, { legacy: true });
  speak(f, 'before');
  says(f, 'setup --local', 0, unsaved);
  const kept = readFileSync(f.native.claude, 'utf8'), text = conflicts => `${back(f, { changed: ['claude'], conflicts, started: true })} ${unsaved}`;
  // The file is all that is wrong: with the entries as they were, the same upgrade goes on.
  chmodSync(f.native.claude, 0o666);
  says(f, 'local-cutover --confirm', 2, text(['claude']));
  writeFileSync(f.native.claude, '{}\n');
  chmodSync(f.native.claude, 0o600);
  for (const [command, status] of [['status', 0], ['setup --local', 2], ['local-cutover --confirm', 2]]) says(f, command, status, text([]));
  assert.equal(existsSync(join(f.root, 'data/memory.sqlite')), true);
  assert.equal(f.run('local-cutover --abort'), 'Local cutover aborted. Legacy service restored.');
  follow(f, 'claude');
  speak(f, 'again');
  says(f, 'setup --local', 0, unsaved);
  writeFileSync(f.native.claude, '{}\n', { mode: 0o600 });
  says(f, 'local-cutover --confirm', 2, text([]));
  writeFileSync(f.native.claude, kept, { mode: 0o600 });
  assert.equal(f.run('local-cutover --confirm'), 'Local cutover active. Restart your MCP clients.');
  assert.equal(f.run('status'), nothingToSay);
  speak(f, 'after');
});

test('an upgrade is not stopped by settings of a tool whose saving is off', linux, t => {
  const f = installation(t, { legacy: true });
  speak(f, 'before');
  writeFileSync(f.native.claude, '{}\n', { mode: 0o600 });
  f.run('config --local-capture off --client claude');
  says(f, 'setup --local', 0, 'Codex conversations are not saved until the upgrade is finished.');
  assert.equal(f.run('local-cutover --confirm'), 'Local cutover active. Restart your MCP clients.');
  assert.equal(f.run('status'), nothingToSay + ' Claude Code local capture: off (off).');
  assert.equal(f.conversation('codex').say('codex after'), true);
});

test('the commands of one tool leave a tool alone whose saving is off, or that was never set up', linux, t => {
  for (const [first, choice, says] of [['', 'config --local-capture off --client codex', ' Codex local capture: off (off).'], [' --client claude', undefined, '']]) {
    const f = installation(t, { legacy: true, first });
    if (choice) f.run(choice);
    writeFileSync(f.native.claude, '{}\n', { mode: 0o600 });
    const { status, stdout } = invoke(f, 'setup --local');
    assert.equal(status, 2, stdout);
    assert.ok(flat(stdout).endsWith(back(f, { changed: ['claude'] })), stdout);
    follow(f, 'claude');
    assert.equal(f.conversation('claude').say('claude again'), true);
    assert.equal(f.conversation('codex').say('codex never'), false);
    f.run('setup --local');
    f.run('local-cutover --confirm');
    assert.equal(f.run('status'), nothingToSay + says);
    assert.equal(f.conversation('claude').say('claude after'), true);
    assert.equal(f.conversation('codex').say('codex still not'), false);
  }
});

test('the commands keep saving off when that was chosen while the upgrade could not go on', linux, t => {
  const f = installation(t, { legacy: true });
  speak(f, 'before');
  says(f, 'setup --local', 0, unsaved);
  writeFileSync(f.native.claude, '{}\n', { mode: 0o600 });
  // The choice is kept, and has to wait for the upgrade.
  assert.equal(invoke(f, 'config --local-capture off --client claude').status, 2);
  says(f, 'status', 0, `${back(f, { changed: ['claude'], off: ['claude'], started: true })} ${unsaved.replace('Claude Code and ', '')}`);
  f.run('local-cutover --abort');
  follow(f, 'claude', true);
  assert.equal(f.conversation('claude').say('claude stays off'), false);
  assert.equal(f.conversation('codex').say('codex goes on'), true);
  f.run('setup --local');
  f.run('local-cutover --confirm');
  assert.equal(f.run('status'), nothingToSay + ' Claude Code local capture: off (off).');
  assert.equal(f.conversation('claude').say('claude is still off'), false);
  assert.equal(f.conversation('codex').say('codex after'), true);
});
