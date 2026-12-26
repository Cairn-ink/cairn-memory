import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { stoppedConversations } from '../lib/local-capture.mjs';
import { messages } from '../lib/messages.mjs';
import { invoke } from './capture-decision-model.mjs';
import { linux } from './local-cutover-fix-support.mjs';
import { back, blocked, flat, follow, installation, names, nothingToSay } from './saving-support.mjs';

// Status prints nothing about saving when all is well. So it has to speak when nothing is saved.
const stopped = count => 'Claude Code: ' + messages.local_capture_claude_stopped.en.replace('{count}', count);

test('status says that nothing is saved when the entries are gone, and the two commands bring saving back', linux, t => {
  const f = installation(t), clients = Object.keys(names), before = clients.map(client => readFileSync(f.native[client], 'utf8'));
  assert.equal(f.run('status'), nothingToSay);
  for (const client of clients) assert.equal(f.conversation(client).say(client + ' before'), true);
  const change = edit => clients.forEach((client, index) => {
    rmSync(f.native[client], { force: true });
    const text = edit(before[index]);
    if (text !== undefined) writeFileSync(f.native[client], text, { mode: 0o600 });
  });
  const json = edit => text => { const config = JSON.parse(text); edit(config); return JSON.stringify(config, null, 2); };
  // Each of these leaves a tool without one of its entries. Setup refuses a Cairn entry that it does not know.
  for (const [what, edit, conflict] of [['empty settings', () => '{}\n'], ['an empty file', () => ''], ['no file', () => undefined], ['no hooks for one event', json(({ hooks }) => { delete hooks.Stop; })],
    ['an entry of another program', json(({ hooks }) => { hooks.Stop = [{ hooks: [{ type: 'command', command: 'true' }] }]; })],
    ['an entry of an earlier engine', json(({ hooks }) => { hooks.Stop[0].hooks[0].command = hooks.Stop[0].hooks[0].command.replace('/engine/core-', '/engine/core-0'); }), true],
    ['an entry of another installation', json(({ hooks }) => { hooks.Stop[0].hooks[0].command = hooks.Stop[0].hooks[0].command.replace(/(capture\/\w+\/core-)/u, '$10'); }), true]]) {
    change(edit);
    for (const client of clients) assert.equal(f.conversation(client).say(client + ' without ' + what), false, what);
    assert.equal(f.run('status'), `${nothingToSay} ${back(f, { missing: clients, conflicts: conflict ? clients : [] })}`, what);
  }
  // Uninstall and setup refuse a link to other settings, as tools for such files make it, and a file that others can change.
  for (const what of ['a link', 'open to others']) {
    change(() => undefined);
    writeFileSync(f.native.codex, before[1], { mode: 0o600 });
    const other = join(f.home, 'other.json');
    writeFileSync(other, '{}', { mode: 0o600 });
    if (what === 'a link') {
      symlinkSync(other, f.native.claude);
      assert.equal(f.run('status'), `${nothingToSay} ${back(f, { missing: ['claude'], conflicts: ['claude'] })}`, what);
      rmSync(f.native.claude);
      writeFileSync(f.native.claude, '{}', { mode: 0o600 });
    } else {
      renameSync(other, f.native.claude); chmodSync(f.native.claude, 0o666);
      // First the command that repairs the file, as for every file that others can change. The entries come after that.
      assert.equal(f.run('status'), flat(`${nothingToSay} ${messages.client_not_saving.en.replace('{client}', 'Claude Code')} ${
        messages.client_writable.en.replaceAll('{path}', '~/.claude/settings.json')}`), what);
      chmodSync(f.native.claude, 0o644);
    }
    assert.equal(f.run('status'), `${nothingToSay} ${back(f, { missing: ['claude'] })}`, what);
    follow(f, 'claude');
    assert.equal(f.run('status'), nothingToSay, what);
    for (const client of clients) assert.equal(f.conversation(client).say(`${client} after ${what}`), true, what);
  }
  // Without its folder the tool itself is gone, and there is nothing to put back.
  renameSync(join(f.home, '.codex'), join(f.home, '.codex.away'));
  assert.equal(f.run('status').includes(blocked('codex', 'configuration_changed')), false);
  renameSync(join(f.home, '.codex.away'), join(f.home, '.codex'));

  // The entries are there, or nothing is known about them.
  for (const [what, edit, works = true] of [['as before', text => text], ['another entry in front', json(({ hooks }) => { hooks.Stop.unshift({ matcher: '', hooks: [{ type: 'command', command: 'true' }] }); })],
    ['another time limit', json(({ hooks }) => { hooks.Stop[0].hooks[0].timeout = 30; })], ['a damaged file', text => text.slice(0, -9), false]]) {
    change(edit);
    if (works) for (const client of clients) assert.equal(f.conversation(client).say(client + ' with ' + what), true, what);
    assert.equal(f.run('status'), nothingToSay, what);
  }

  // Another setup does not help, so it gives the same two commands, whichever way it was started.
  change(text => text);
  writeFileSync(f.native.claude, '{}\n', { mode: 0o600 });
  for (const command of ['setup --local', 'setup --local --capture', 'setup --local --client claude']) {
    const { status, stdout } = invoke(f, command);
    assert.equal(status, 2, stdout);
    assert.ok(flat(stdout).includes(blocked('claude', 'configuration_changed')) && flat(stdout).endsWith(back(f, { tools: ['claude'] })), stdout);
  }
  assert.equal(f.run('status'), `${nothingToSay} ${back(f, { missing: ['claude'] })}`);
  // Setup refuses these files. After the two commands no tool would save, so they come after the correction.
  for (const extra of [{ enabledPlugins: { 'cairn-memory@cairn-memory': true } }, { hooks: { Stop: [{ hooks: [{ type: 'command', command: '/opt/cairn-memory/other' }] }] } }]) {
    writeFileSync(f.native.claude, JSON.stringify(extra), { mode: 0o600 });
    assert.equal(f.run('status'), `${nothingToSay} ${back(f, { missing: ['claude'], conflicts: ['claude'] })}`);
    const { status, stdout } = invoke(f, 'setup --local');
    assert.equal(status, 2, stdout);
    assert.ok(flat(stdout).endsWith(back(f, { conflicts: ['claude'], tools: ['claude'] })), stdout);
  }
  change(() => '{}\n');
  for (const client of clients) follow(f, client);
  assert.equal(f.run('status'), nothingToSay);
  for (const client of clients) {
    assert.equal(f.conversation(client).say(client + ' again'), true);
    assert.ok(f.saved().includes(client + ' before'));
  }

  // A tool that is off stays off, and does not keep the other one from saving again.
  f.run('config --local-capture off --client codex');
  writeFileSync(f.native.claude, '{}\n', { mode: 0o600 });
  const off = ' Codex local capture: off (off).';
  const output = f.run('status');
  assert.ok(output.includes(off) && output.endsWith(back(f, { tools: ['claude'] })), output);
  follow(f, 'claude');
  assert.equal(f.run('status'), nothingToSay + off);
  assert.equal(f.conversation('claude').say('claude alone'), true);
  assert.equal(f.conversation('codex').say('codex off'), false);

  // The person's own choice is not a problem to report.
  f.run('config --local-capture off');
  change(() => '{}\n');
  assert.equal(f.run('status'), [nothingToSay, ...clients.map(client => `${names[client]} local capture: off (off).`)].join(' '));
});

test('status says that the Node of the hooks is gone', linux, t => {
  const f = installation(t), path = join(f.root, 'installation.json'), text = readFileSync(path, 'utf8'), { node } = JSON.parse(text);
  assert.equal(f.run('status'), nothingToSay);
  writeFileSync(path, text.replaceAll(JSON.stringify(node), JSON.stringify(join(f.home, 'removed/bin/node'))), { mode: 0o600 });
  const missing = [nothingToSay, flat(messages.local_status_node_missing.en)];
  assert.equal(f.run('status'), [...missing, ...Object.keys(names).map(client => blocked(client, 'runtime_unavailable'))].join(' '));
  f.run('config --local-capture off --client codex');
  assert.equal(f.run('status'), [...missing, blocked('claude', 'runtime_unavailable'), 'Codex local capture: off (off).'].join(' '));
});

test('status counts the conversations of Claude Code that stopped', linux, async t => {
  const f = installation(t), c = f.conversation('claude');
  assert.equal(c.say('first'), true);
  assert.equal(f.run('status'), nothingToSay);
  const name = readdirSync(f.sessions).find(name => /^[a-f0-9]{64}\.json$/u.test(name)), position = join(f.sessions, name), claim = position.replace(/json$/u, 'claim.json');
  const kept = readFileSync(position, 'utf8'), write = text => writeFileSync(position, text, { mode: 0o600 });
  // What a full disk leaves behind.
  write(JSON.stringify({ ...JSON.parse(kept), blockedReason: 'capture_refused' }));
  assert.equal(c.say('second'), false);
  assert.equal(f.run('status'), `${nothingToSay} ${stopped(1)}`);
  // These two are tried again once. Only the mark shows that this is over.
  for (const [reason, mark] of [['record_limit', '.record-limit-block'], ['source_unavailable', '.source-unavailable-block']]) {
    const path = position.replace('.json', mark);
    write(JSON.stringify({ ...JSON.parse(kept), blockedReason: reason }));
    assert.equal(await stoppedConversations(f.root, 'claude'), 0, reason);
    writeFileSync(path, 'x', { mode: 0o600 });
    assert.equal(await stoppedConversations(f.root, 'claude'), 1, reason);
    unlinkSync(path);
  }
  write('{');
  assert.equal(f.run('status'), `${nothingToSay} ${stopped(1)}`);
  write(kept);
  assert.equal(f.run('status'), nothingToSay);
  assert.equal(c.say('third'), true);

  // The claim is written first. A computer that stops right then leaves it alone in the folder.
  renameSync(position, position + '.away');
  assert.equal(await stoppedConversations(f.root, 'claude'), 0);
  const day = 86400, now = Date.now() / 1000;
  utimesSync(claim, now, now - 120);
  assert.equal(c.say('fourth'), false);
  assert.equal(f.run('status'), `${nothingToSay} ${stopped(1)}`);
  utimesSync(claim, now, now - 31 * day);
  assert.equal(await stoppedConversations(f.root, 'claude'), 0);

  // New conversations are not saved either: then the count, which promises that, does not come.
  utimesSync(claim, now, now - 120);
  const folder = join(f.home, '.claude/projects');
  renameSync(folder, folder + '.old');
  mkdirSync(folder, { mode: 0o700 });
  const output = f.run('status');
  assert.ok(output.includes('was deleted or replaced after setup') && !output.includes(stopped(1)), output);
});

test('the count of stopped conversations does not promise anything while the earlier engine refuses the disk', linux, t => {
  const f = installation(t, { legacy: true });
  assert.equal(f.conversation('claude').say('first'), true);
  const name = readdirSync(f.sessions).find(name => /^[a-f0-9]{64}\.json$/u.test(name)), position = join(f.sessions, name);
  writeFileSync(position, JSON.stringify({ ...JSON.parse(readFileSync(position, 'utf8')), blockedReason: 'capture_refused' }), { mode: 0o600 });
  assert.ok(f.run('status').includes(stopped(1)));
  // Released engines compare this number. After a restart the same disk can have another one.
  const engines = join(f.root, 'engine'), hook = join(engines, readdirSync(engines, { recursive: true }).find(name => name.endsWith('client/raw/local-hook.mjs') && !name.includes('core-local')));
  writeFileSync(hook, readFileSync(hook, 'utf8') + '\n// sourceIdentity.device\n');
  const record = join(f.root, 'capture/claude/installation.json'), saved = JSON.parse(readFileSync(record, 'utf8'));
  saved.sourceIdentity.device = String(BigInt(saved.sourceIdentity.device) + 7n);
  writeFileSync(record, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600 });
  const output = f.run('status');
  assert.ok(output.includes(flat(messages.local_capture_disk_number.en.replace('{client}', names.claude))), output);
  assert.equal(output.includes(stopped(1)), false, output);
});
