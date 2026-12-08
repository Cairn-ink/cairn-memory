import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { registerClaude, claudeJsonArguments, claudeEntryLines } from '../lib/local-claude.mjs';
import { registerCodex, codexSnippet } from '../lib/local-codex.mjs';
import { vectorArguments } from '../lib/local-descriptor.mjs';
import { translator } from '../lib/messages.mjs';
import { fixtureBinaryGuard } from './fixture-clients.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { localClaudeRunner } from '../lib/setup.mjs';
import { claude as legacyClaude, installer, launch, legacyFixture, linux } from './local-cutover-fix-support.mjs';

// The legacy repair route (`setup --local --client …`) replaces the cairn-local entry. An entry with its own
// environment keeps it (Claude, through add-json on stdin) or setup stops before changing anything.
// Synthetic values only; none of them may reach argv or output.
const SECRET_A = 'synthetic-value-a-7f3c';
const SECRET_B = 'synthetic-value-b-91d0';
const environment = { CAIRN_SYNTHETIC_MARKER: SECRET_A, CAIRN_SYNTHETIC_OTHER: SECRET_B };

function vectors(root) {
  const base = { node: '/synthetic/node', databasePath: join(root, 'memory.sqlite'), ownerId: 'owner-1', projectId: null };
  return { previous: { ...base, engineId: '0.7.2-0123456789ab' }, desired: { ...base, engineId: '0.7.3-abcdefabcdef' } };
}
function output() {
  const lines = [];
  const write = line => { lines.push(String(line)); };
  write.literal = line => { lines.push(String(line)); };
  return { write, lines };
}
const noSecret = text => !text.includes(SECRET_A) && !text.includes(SECRET_B);
// Every file under the workspace except the client's own config (which must keep the env) is free of the values:
// setup's files, the fake clients' call logs (argv), and Codex inspection copies, which must be gone.
async function assertNoSecretFiles(directory, allowed) {
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    if (allowed.includes(path)) continue;
    assert.ok(noSecret(await readFile(path, 'latin1')), 'env value found in ' + path);
  }
}
const noSecretError = error => {
  for (let current = error; current; current = current.cause) {
    if (!noSecret(JSON.stringify({ key: current.key, params: current.params, message: current.message, stack: current.stack }))) return false;
  }
  return true;
};

// A model of the Claude Code CLI for the commands setup runs, writing ~/.claude.json like the real one.
// Claude Code 2.1.339's measured stderr lines (12-08, throwaway home, synthetic entry).
const sessionRefusalLine = 'Reading the JSON from stdin is refused inside a Claude Code session, because its permission prompt would not show the server. Run the command outside the session.';
const duplicateLine = scope => `MCP server cairn-local already exists in ${scope} config`;
function fakeClaude(home, { stdinHelp = true, inSession = false, failAddJson = 0, existsScope = 'user', overwrite = false,
  removeFailsAfterDelete = false, corruptAfterAdd = false, writeAndFail = false, unknownFailure = false, existsSuffix = '',
  refusalWithWrite = false } = {}) {
  const calls = [];
  const path = join(home, '.claude.json');
  const read = async () => JSON.parse(await readFile(path, 'utf8'));
  const save = config => writeFile(path, JSON.stringify(config), { mode: 0o600 });
  const result = (status, stdout = '', stderr = '') => ({ status, stdout, stderr });
  async function run(args, input) {
    calls.push({ args: [...args], input });
    const command = args.join(' ');
    if (command === 'mcp add --help') return result(0, 'Usage: claude mcp add [options]\n  --transport <transport>\n  -s, --scope <scope>\n');
    if (command === 'mcp remove --help') return result(0, 'Usage: claude mcp remove [options] <name>\n  -s, --scope <scope>\n');
    if (command === 'mcp add-json --help') {
      return result(0, stdinHelp
        ? 'Usage: claude mcp add-json [options] <name> <json>\n\nAdd an MCP server (stdio, SSE, HTTP, or WebSocket) with a JSON string, or - to\nread it from stdin\n\nOptions:\n  -s, --scope <scope>  Configuration scope\n'
        : 'Usage: claude mcp add-json [options] <name> <json>\n\nAdd an MCP server with a JSON string\n\nOptions:\n  -s, --scope <scope>  Configuration scope\n');
    }
    const config = await read();
    config.mcpServers ??= {};
    if (args[0] === 'mcp' && args[1] === 'add-json') {
      // Failing answers echo the JSON they received, so a printed client output would leak the values.
      if (inSession) return result(1, input + '\n', sessionRefusalLine + '\n' + input + '\n');
      if (refusalWithWrite) { config.mcpServers['cairn-local'] = JSON.parse(input); await save(config); return result(0, input + '\n', sessionRefusalLine + '\n'); }
      if (unknownFailure) return result(1, input + '\n', 'synthetic add-json failure\n' + input + '\n');
      if (writeAndFail) { config.mcpServers['cairn-local'] = JSON.parse(input); await save(config); return result(1, input + '\n', 'synthetic partial failure\n' + input + '\n'); }
      if (Object.hasOwn(config.mcpServers, 'cairn-local') && !overwrite) return result(1, input + '\n', duplicateLine(existsScope) + existsSuffix + '\n' + input + '\n');
      if (failAddJson > 0) { failAddJson--; return result(1, input + '\n', 'synthetic add-json failure\n' + input + '\n'); }
      config.mcpServers['cairn-local'] = JSON.parse(input);
      await save(config);
      if (corruptAfterAdd) await writeFile(path, '{ not json', { mode: 0o600 });
      return result(0, 'Added stdio MCP server cairn-local to user config');
    }
    if (command === 'mcp remove --scope user cairn-local') {
      if (!Object.hasOwn(config.mcpServers, 'cairn-local')) return result(1, 'No MCP server named "cairn-local" in user scope');
      delete config.mcpServers['cairn-local']; await save(config);
      return removeFailsAfterDelete ? result(1, '', 'synthetic remove failure') : result(0);
    }
    if (args[0] === 'mcp' && args[1] === 'add') {
      const vector = args.slice(args.indexOf('--') + 1);
      config.mcpServers['cairn-local'] = { type: 'stdio', command: vector[0], args: vector.slice(1) };
      await save(config); return result(0);
    }
    return result(9, '', 'unexpected command');
  }
  return { run, calls, read };
}

async function claudeFixture(t, entry) {
  const ws = createTestWorkspace(t, { prefix: 'cairn-registration-env-' });
  const home = join(ws.path, 'home'), root = join(home, '.cairn-memory');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const { previous, desired } = vectors(root);
  const config = { mcpServers: { other: { type: 'stdio', command: 'other' },
    ...(entry && { 'cairn-local': entry({ previous, desired, root }) }) } };
  await writeFile(join(home, '.claude.json'), JSON.stringify(config), { mode: 0o600 });
  return { ws: ws.path, home, root, previous, desired, config: join(home, '.claude.json'), bytes: () => readFile(join(home, '.claude.json'), 'utf8') };
}
const claudeEntry = (root, vector, env) => ({ type: 'stdio', command: vector.node, args: vectorArguments(root, vector), ...(env && { env }) });

test('Claude legacy route keeps the entry env: probe, remove, then add-json through stdin', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home), { write, lines } = output();
  const state = await registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') });
  assert.equal(state, 'done');
  const config = await claude.read();
  assert.deepEqual(config.mcpServers['cairn-local'], claudeEntry(f.root, f.desired, environment));
  assert.deepEqual(config.mcpServers.other, { type: 'stdio', command: 'other' });
  const writes = claude.calls.filter(call => !call.args.includes('--help')).map(call => call.args.join(' '));
  assert.deepEqual(writes, [claudeJsonArguments.join(' '), 'mcp remove --scope user cairn-local', claudeJsonArguments.join(' ')]);
  for (const call of claude.calls) assert.ok(noSecret(call.args.join(' ')), 'env values must never reach argv');
  assert.ok(claude.calls.filter(call => call.args[1] === 'add-json' && !call.args.includes('--help')).every(call => call.input.includes(SECRET_A)));
  assert.ok(noSecret(lines.join('\n')));
  await assertNoSecretFiles(f.ws, [f.config]);
});

for (const [name, options] of [['inside a Claude Code session', { inSession: true }], ['Claude Code without stdin add-json', { stdinHelp: false }]]) {
  test(`Claude legacy route stops before removing an entry with its own env: ${name}`, async t => {
    const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
    const before = await f.bytes(), claude = fakeClaude(f.home, options), { write, lines } = output();
    await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
      run: claude.run, write, t: translator('en') }), error => {
      assert.equal(error.key, 'local_registration_environment_terminal'); assert.equal(error.code, 2);
      assert.deepEqual(error.params, { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' });
      assert.ok(noSecretError(error));
      return true;
    });
    assert.deepEqual(lines, []);
    assert.equal(await f.bytes(), before);
    assert.equal(claude.calls.some(call => call.args.join(' ') === 'mcp remove --scope user cairn-local'), false);
    assert.equal(claude.calls.some(call => call.args[1] === 'add' && !call.args.includes('--help')), false);
    if (options.stdinHelp === false) assert.equal(claude.calls.some(call => call.args[1] === 'add-json' && call.args.at(-1) === '-'), false);
    for (const call of claude.calls) assert.ok(noSecret(call.args.join(' ')));
    assert.ok(noSecret(lines.join('\n')));
    const message = translator('en')('local_registration_environment_terminal', { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' });
    assert.ok(noSecret(message) && message.includes('CAIRN_SYNTHETIC_MARKER') && message.includes('outside Claude Code'));
    await assertNoSecretFiles(f.ws, [f.config]);
  });
}

test('Claude legacy route refuses an env it cannot copy, naming the keys only', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, { CAIRN_SYNTHETIC_NUMBER: 7, CAIRN_SYNTHETIC_MARKER: SECRET_A }));
  const before = await f.bytes(), claude = fakeClaude(f.home), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'local_registration_environment',
    params: { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_NUMBER' } });
  assert.deepEqual(lines, claudeEntryLines(f.root, f.desired));
  assert.equal(await f.bytes(), before);
  assert.equal(claude.calls.some(call => !call.args.includes('--help')), false);
});

test('Claude legacy route stops when the probe answers for another scope, showing the values to set', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const before = await f.bytes(), claude = fakeClaude(f.home, { existsScope: 'local' }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'local_registration_environment' });
  assert.deepEqual(lines, claudeEntryLines(f.root, f.desired));
  assert.equal(await f.bytes(), before);
  assert.equal(claude.calls.some(call => call.args[1] === 'remove' && !call.args.includes('--help')), false);
});

test('Claude legacy route accepts a probe that replaced the entry itself only after reading it back', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home, { overwrite: true }), { write, lines } = output();
  assert.equal(await registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), 'done');
  assert.deepEqual((await claude.read()).mcpServers['cairn-local'], claudeEntry(f.root, f.desired, environment));
  assert.deepEqual(claude.calls.filter(call => !call.args.includes('--help')).map(call => call.args.join(' ')), [claudeJsonArguments.join(' ')]);
  assert.deepEqual(lines, []);
});

test('Claude legacy route puts the entry back with its env when remove deletes it and still fails', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home, { removeFailsAfterDelete: true }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'claude_mcp_unverified' });
  assert.deepEqual((await claude.read()).mcpServers['cairn-local'], claudeEntry(f.root, f.previous, environment));
  assert.ok(noSecret(lines.join('\n')));
});

test('Claude legacy route names the env keys when the entry cannot be read back after add-json', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home, { corruptAfterAdd: true }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'claude_mcp_unverified' });
  const lost = translator('en')('local_registration_environment_lost', { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' });
  assert.ok(lines.includes(lost), lines.join('\n'));
  assert.ok(noSecret(lines.join('\n')));
});

test('Claude legacy route leaves an entry with env alone when it already runs the desired engine', async t => {
  const f = await claudeFixture(t, ({ desired, root }) => claudeEntry(root, desired, environment));
  const before = await f.bytes(), claude = fakeClaude(f.home), { write } = output();
  assert.equal(await registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), 'done');
  assert.equal(await f.bytes(), before);
  assert.equal(claude.calls.some(call => !call.args.includes('--help')), false);
});

test('Claude legacy route restores the previous entry with its env when add-json fails after removal', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home, { failAddJson: 1 }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'local_registration_environment_restored',
    params: { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' } });
  assert.deepEqual((await claude.read()).mcpServers['cairn-local'], claudeEntry(f.root, f.previous, environment));
  // Only the values to set in the restored entry: no remove-and-add that would drop its env.
  assert.deepEqual(lines, claudeEntryLines(f.root, f.desired));
  assert.ok(noSecret(lines.join('\n')));
});

const duplicatePhrase = { CAIRN_SYNTHETIC_MARKER: 'MCP server cairn-local already exists in user config' };
const sessionPhrase = { CAIRN_SYNTHETIC_MARKER: 'refused inside a Claude Code session' };
for (const [name, env, options, key] of [
  ['the exists diagnostic, inside a Claude Code session', duplicatePhrase, { inSession: true }, 'local_registration_environment_terminal'],
  ['the exists diagnostic, with an unknown failure', duplicatePhrase, { unknownFailure: true }, 'local_registration_environment'],
  ['the session refusal, with an unknown failure', sessionPhrase, { unknownFailure: true }, 'local_registration_environment']]) {
  test(`Claude legacy route does not take an echoed env value that quotes ${name}`, async t => {
    const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, env));
    const before = await f.bytes(), claude = fakeClaude(f.home, options), { write } = output();
    await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
      run: claude.run, write, t: translator('en') }), { key });
    assert.equal(await f.bytes(), before);
    assert.equal(claude.calls.some(call => call.args[1] === 'remove' && !call.args.includes('--help')), false);
  });
}

test('Claude legacy route accepts the exists diagnostic only as the whole line', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const before = await f.bytes(), claude = fakeClaude(f.home, { existsSuffix: ' (synthetic unrelated failure)' }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'local_registration_environment' });
  assert.deepEqual(lines, claudeEntryLines(f.root, f.desired));
  assert.equal(await f.bytes(), before);
  assert.equal(claude.calls.some(call => call.args[1] === 'remove' && !call.args.includes('--help')), false);
});

// JavaScript's multiline anchors also break lines at U+2028 and U+2029; stderr lines end only at LF.
for (const separator of [' ', ' ']) {
  const label = separator === ' ' ? 'U+2028' : 'U+2029';
  for (const [name, env, options, key] of [
    ['the exists diagnostic continued after a ' + label, environment, { existsSuffix: separator + ' (synthetic unrelated failure)' }, 'local_registration_environment'],
    ['an echoed exists diagnostic between two ' + label, { CAIRN_SYNTHETIC_MARKER: separator + duplicateLine('user') + separator }, { unknownFailure: true }, 'local_registration_environment'],
    ['an echoed session refusal between two ' + label, { CAIRN_SYNTHETIC_MARKER: separator + sessionRefusalLine + separator }, { unknownFailure: true }, 'local_registration_environment']]) {
    test(`Claude legacy route does not take ${name} as a whole stderr line`, async t => {
      const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, env));
      const before = await f.bytes(), claude = fakeClaude(f.home, options), { write } = output();
      await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
        run: claude.run, write, t: translator('en') }), { key });
      assert.equal(await f.bytes(), before);
      assert.equal(claude.calls.some(call => call.args[1] === 'remove' && !call.args.includes('--help')), false);
    });
  }
}

test('Claude legacy route treats a session refusal as final even with exit 0, and names the keys if the entry changed', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home, { refusalWithWrite: true }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'claude_mcp_unverified' });
  const lost = translator('en')('local_registration_environment_lost', { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' });
  assert.ok(lines.includes(lost), lines.join('\n'));
  assert.equal(claude.calls.some(call => call.args[1] === 'remove' && !call.args.includes('--help')), false);
  assert.ok(noSecret(lines.join('\n')));
});

test('Claude legacy route reads the entry back after a probe that wrote it and still answered 1', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home, { writeAndFail: true }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'claude_mcp_unverified' });
  const lost = translator('en')('local_registration_environment_lost', { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' });
  assert.ok(lines.includes(lost), lines.join('\n'));
  assert.equal(lines.includes(translator('en')('local_registration_environment', { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' })), false);
  assert.equal(claude.calls.some(call => call.args[1] === 'remove' && !call.args.includes('--help')), false);
  assert.ok(noSecret(lines.join('\n')));
});

test('Claude legacy route names the env to add back when restoring also fails', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const claude = fakeClaude(f.home, { failAddJson: 2 }), { write, lines } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), { key: 'claude_mcp_restore_failed' });
  const lost = translator('en')('local_registration_environment_lost', { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' });
  assert.ok(lines.includes(lost), lines.join('\n'));
  assert.ok(noSecret(lines.join('\n')));
  await assertNoSecretFiles(f.ws, [f.config]);
});

test('Claude legacy route without an entry env still uses plain mcp add', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous));
  const claude = fakeClaude(f.home), { write } = output();
  assert.equal(await registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en') }), 'done');
  assert.deepEqual((await claude.read()).mcpServers['cairn-local'], claudeEntry(f.root, f.desired));
  assert.equal(claude.calls.some(call => call.args[1] === 'add-json'), false);
});

test('Claude core-local route still refuses an entry with its own env as drifted', async t => {
  const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
  const before = await f.bytes(), claude = fakeClaude(f.home), { write } = output();
  await assert.rejects(registerClaude({ root: f.root, home: f.home, checkpoint: { previous: f.previous, desired: f.desired },
    run: claude.run, write, t: translator('en'), allowCoreLocal: true }), { key: 'claude_mcp_drifted' });
  assert.equal(await f.bytes(), before);
});

// A Codex CLI model: `mcp add` rewrites the whole table without env, env_vars or cwd, as Codex 0.174.0 does.
const fakeCodexSource = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2), home = process.env.CODEX_HOME;
appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + '\\n');
const path = join(home, 'config.toml');
let text = ''; try { text = readFileSync(path, 'utf8'); } catch {}
const command = args.join(' ');
if (command === 'mcp add --help') { process.stdout.write('Usage: codex mcp add [OPTIONS] <NAME> -- <COMMAND>...\\n'); process.exit(0); }
if (command === 'mcp remove --help' || command === 'mcp list --help') { process.stdout.write('Usage\\n'); process.exit(0); }
const start = text.indexOf('[mcp_servers."cairn-local"]');
if (command === 'mcp list --json') {
  if (start < 0) { process.stdout.write('[]'); process.exit(0); }
  const table = text.slice(start);
  const value = key => { const m = table.match(new RegExp('^' + key + ' = (.+)$', 'm')); return m ? JSON.parse(m[1]) : undefined; };
  const env = value('env');
  process.stdout.write(JSON.stringify([{ name: 'cairn-local', enabled: value('enabled') ?? true, transport: { type: 'stdio', command: value('command'),
    args: value('args'), env: env ?? null, env_vars: value('env_vars') ?? [], cwd: value('cwd') ?? null } }]));
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'add' && args[2] === 'cairn-local') {
  const vector = args.slice(args.indexOf('--') + 1);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(path, (start < 0 ? text : text.slice(0, start)) + '[mcp_servers."cairn-local"]\\ncommand = ' + JSON.stringify(vector[0]) +
    '\\nargs = ' + JSON.stringify(vector.slice(1)) + '\\n', { mode: 0o600 });
  process.exit(0);
}
process.stderr.write('unexpected command'); process.exit(9);
`;
async function codexFixture(t, table) {
  const ws = createTestWorkspace(t, { prefix: 'cairn-registration-env-codex-' });
  const home = join(ws.path, 'home'), root = join(home, '.cairn-memory'), codexHome = join(home, '.codex');
  const bin = join(ws.path, 'bin'), tmp = join(ws.path, 'tmp'), fallback = join(ws.path, 'fallback'), calls = join(ws.path, 'calls.jsonl');
  for (const dir of [root, bin, tmp, fallback]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(codexHome, { mode: 0o700 }); await chmod(codexHome, 0o700);
  await writeFile(join(bin, 'codex'), `#!${process.execPath}\n` + fakeCodexSource, { mode: 0o755 });
  await writeFile(calls, '');
  const { previous, desired } = vectors(root);
  const config = join(codexHome, 'config.toml');
  await writeFile(config, 'model = "synthetic"\n\n' + table({ previous, desired, root }), { mode: 0o600 });
  const env = { HOME: home, CODEX_HOME: codexHome, PATH: bin, TMPDIR: tmp, LANG: 'C.UTF-8', FAKE_CALLS: calls };
  return { ws: ws.path, root, previous, desired, env, config, inspection: { fallbackParent: fallback, managedPaths: [] },
    bytes: () => readFile(config, 'utf8'), calls: async () => (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) };
}
const codexTable = (root, vector, extra = '') => '[mcp_servers."cairn-local"]\ncommand = ' + JSON.stringify(vector.node) +
  '\nargs = ' + JSON.stringify(vectorArguments(root, vector)) + '\n' + extra;
const codexExtra = 'env = ' + JSON.stringify(environment) + '\nenv_vars = ["CAIRN_SYNTHETIC_PASS"]\ncwd = "/synthetic/cwd"\n';
const codexRegister = (f, write) => registerCodex({ root: f.root, checkpoint: { previous: f.previous, desired: f.desired, destination: f.config },
  env: f.env, write, t: translator('en'), inspection: f.inspection, capable: true });

test('Codex legacy route stops before writing over an entry with its own env, env_vars or cwd', async t => {
  const f = await codexFixture(t, ({ previous, root }) => codexTable(root, previous, codexExtra));
  const before = await f.bytes(), { write, lines } = output();
  await assert.rejects(codexRegister(f, write), error => {
    assert.equal(error.key, 'local_registration_environment'); assert.equal(error.code, 2);
    assert.deepEqual(error.params, { client: 'Codex', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER, CAIRN_SYNTHETIC_PASS, cwd' });
    assert.ok(noSecretError(error));
    return true;
  });
  assert.equal(await f.bytes(), before);
  assert.deepEqual((await f.calls()).filter(args => args[1] === 'add' && !args.includes('--help')), []);
  assert.deepEqual(lines, [codexSnippet(f.root, f.desired)]);
  assert.ok(noSecret(lines.join('\n')));
  await assertNoSecretFiles(f.ws, [f.config]);
});

test('Codex legacy route does not report a disabled entry with env as connected', async t => {
  const f = await codexFixture(t, ({ desired, root }) => codexTable(root, desired, codexExtra + 'enabled = false\n'));
  const before = await f.bytes(), { write, lines } = output();
  await assert.rejects(codexRegister(f, write), { key: 'local_registration_environment' });
  assert.deepEqual(lines, [codexSnippet(f.root, f.desired) + '\nenabled = true']);
  assert.equal(await f.bytes(), before);
  assert.deepEqual((await f.calls()).filter(args => args[1] === 'add' && !args.includes('--help')), []);
});

test('Codex legacy route leaves an entry with env alone when it already runs the desired engine', async t => {
  const f = await codexFixture(t, ({ desired, root }) => codexTable(root, desired, codexExtra));
  const before = await f.bytes(), { write } = output();
  assert.equal(await codexRegister(f, write), 'done');
  assert.equal(await f.bytes(), before);
  assert.deepEqual((await f.calls()).filter(args => args[1] === 'add' && !args.includes('--help')), []);
  await assertNoSecretFiles(f.ws, [f.config]);
});

test('Codex legacy route without an entry env still re-adds the entry', async t => {
  const f = await codexFixture(t, ({ previous, root }) => codexTable(root, previous));
  const { write } = output();
  assert.equal(await codexRegister(f, write), 'done');
  assert.ok((await f.bytes()).includes(JSON.stringify(vectorArguments(f.root, f.desired))));
});

test('model-configured refusal keeps its first two sentences and names the in-place update commands', () => {
  for (const lang of ['en', 'zh']) {
    const text = translator(lang)('cutover_model_configured');
    assert.ok(text.includes('npx @cairn-ink/memory@latest setup --local --client claude'), text);
    assert.ok(text.includes('--client codex'), text);
    assert.ok(text.includes('npx @cairn-ink/memory@latest local-cutover --abort'), text);
  }
  assert.ok(translator('en')('cutover_model_configured').startsWith('Local cutover is unavailable for model-configured installations. Legacy service remains active. '));
  assert.ok(translator('zh')('cutover_model_configured').startsWith('已設定模型的安裝目前無法切換本機引擎。舊版服務會繼續運作。'));
});

// The same two Claude paths across real process boundaries: setup's process spawns a `claude` binary, the JSON goes
// through the child's stdin, and the setup process's own stdout and stderr are checked for the values.
const fakeClaudeBinary = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2), options = JSON.parse(process.env.FAKE_OPTIONS || '{}');
appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + '\\n');
const path = join(process.env.HOME, '.claude.json');
const command = args.join(' ');
const out = (status, text = '') => { process.stdout.write(text); process.exit(status); };
if (command === 'mcp add --help') out(0, '--transport --scope\\n');
if (command === 'mcp remove --help') out(0, '--scope\\n');
if (command === 'mcp add-json --help') out(0, 'Add an MCP server with a JSON string, or - to\\nread it from stdin\\n  -s, --scope <scope>\\n');
const config = JSON.parse(readFileSync(path, 'utf8'));
if (args[1] === 'add-json') {
  let input = ''; process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; }).on('end', () => {
    if (options.inSession) { process.stdout.write(input); process.stderr.write(${JSON.stringify(sessionRefusalLine)} + '\\n' + input + '\\n'); process.exit(1); }
    if (config.mcpServers['cairn-local']) { process.stdout.write(input); process.stderr.write(${JSON.stringify(duplicateLine('user'))} + '\\n' + input + '\\n'); process.exit(1); }
    config.mcpServers['cairn-local'] = JSON.parse(input); writeFileSync(path, JSON.stringify(config), { mode: 0o600 }); process.exit(0);
  });
} else if (command === 'mcp remove --scope user cairn-local') {
  delete config.mcpServers['cairn-local']; writeFileSync(path, JSON.stringify(config), { mode: 0o600 }); out(0);
} else out(9, 'unexpected');
`;
for (const inSession of [false, true]) {
  test(`Claude legacy route across processes keeps env values out of setup's stdout, stderr and files (${inSession ? 'stops' : 're-adds'})`, async t => {
    const f = await claudeFixture(t, ({ previous, root }) => claudeEntry(root, previous, environment));
    const bin = join(f.ws, 'bin'), calls = join(f.ws, 'claude-calls.jsonl'), harness = join(f.ws, 'harness.mjs');
    await mkdir(bin); await writeFile(calls, '');
    await writeFile(join(bin, 'claude'), `#!${process.execPath}\n` + fakeClaudeBinary, { mode: 0o755 });
    const lib = name => JSON.stringify(new URL(`../lib/${name}`, import.meta.url).href);
    await writeFile(harness, `import { spawn } from 'node:child_process';
      import { registerClaude } from ${lib('local-claude.mjs')}; import { translator } from ${lib('messages.mjs')};
      const run = (args, input) => new Promise(resolve => {
        const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env }); let stdout = '', stderr = '';
        child.stdout.on('data', v => { stdout += v; }); child.stderr.on('data', v => { stderr += v; });
        child.on('close', status => resolve({ status, stdout, stderr })); child.stdin.end(input);
      });
      const write = line => process.stdout.write(String(line) + '\\n'); write.literal = write;
      const t = translator('en'), checkpoint = JSON.parse(process.env.CHECKPOINT);
      try { write(await registerClaude({ root: process.env.ROOT, home: process.env.HOME, checkpoint, run, write, t })); }
      catch (error) { process.stderr.write(t(error.key, error.params) + '\\n'); process.exitCode = error.code ?? 1; }`);
    const child = spawn(process.execPath, [harness], { cwd: f.ws, stdio: ['ignore', 'pipe', 'pipe'], env: { HOME: f.home, PATH: bin,
      ROOT: f.root, CHECKPOINT: JSON.stringify({ previous: f.previous, desired: f.desired }), FAKE_CALLS: calls,
      FAKE_OPTIONS: JSON.stringify({ inSession }) } });
    let stdout = '', stderr = '';
    child.stdout.on('data', v => { stdout += v; }); child.stderr.on('data', v => { stderr += v; });
    const code = await new Promise(resolve => child.on('close', resolve));
    const entry = JSON.parse(await f.bytes()).mcpServers['cairn-local'];
    if (inSession) {
      assert.equal(code, 2, stdout + stderr);
      assert.match(stderr, /has its own environment settings \(CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER\)\. Setup can keep them only when it runs from a terminal outside Claude Code/u);
      assert.deepEqual(entry, claudeEntry(f.root, f.previous, environment));
    } else {
      assert.equal(code, 0, stdout + stderr); assert.match(stdout, /^done$/mu);
      assert.deepEqual(entry, claudeEntry(f.root, f.desired, environment));
    }
    assert.ok(noSecret(stdout + stderr), stdout + stderr);
    await assertNoSecretFiles(f.ws, [f.config]);
  });
}

// The public entry: `npx … setup --local --client claude` through bin/memory.mjs and setup's own runner, with a
// spawned claude that reads and validates stdin before anything else (empty stdin is invalid JSON there).
const addJsonPreamble = optionsPath => `
const __edArgs = process.argv.slice(2);
if (__edArgs[0] === 'mcp' && __edArgs[1] === 'add-json') {
  const __edOptions = JSON.parse(readFileSync(${JSON.stringify(optionsPath)}, 'utf8'));
  appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args: __edArgs }) + '\\n');
  if (__edArgs.at(-1) === '--help') { writeSync(1, 'Add an MCP server with a JSON string, or - to\\nread it from stdin\\n  -s, --scope <scope>\\n'); process.exit(0); }
  const __edInput = readFileSync(0, 'utf8');
  if (__edOptions.inSession) { writeSync(1, __edInput); writeSync(2, ${JSON.stringify(sessionRefusalLine)} + '\\n' + __edInput + '\\n'); process.exit(1); }
  let __edEntry;
  try { __edEntry = JSON.parse(__edInput); } catch { writeSync(2, 'Invalid configuration\\n'); process.exit(1); }
  const __edPath = join(process.env.HOME, '.claude.json'), __edConfig = JSON.parse(readFileSync(__edPath, 'utf8'));
  if (Object.hasOwn(__edConfig.mcpServers ?? {}, 'cairn-local')) { writeSync(1, __edInput); writeSync(2, ${JSON.stringify(duplicateLine('user'))} + '\\n' + __edInput + '\\n'); process.exit(1); }
  (__edConfig.mcpServers ??= {})['cairn-local'] = __edEntry;
  writeFileSync(__edPath, JSON.stringify(__edConfig), { mode: 0o600 });
  writeSync(1, 'Added stdio MCP server cairn-local to user config\\n'); process.exit(0);
}
`;
test('the local route hands the add-json entry to the Claude runner as stdin', async () => {
  const seen = [];
  const run = localClaudeRunner(async (args, input, options) => { seen.push({ args, input, options }); return { status: 0 }; }, { PATH: '/synthetic/bin', HOME: '/synthetic/home' });
  await run(claudeJsonArguments, '{"synthetic":true}');
  assert.deepEqual(seen.map(call => [call.args, call.input]), [[claudeJsonArguments, '{"synthetic":true}']]);
  assert.equal(typeof seen[0].options.env, 'object');
});

for (const inSession of [false, true]) {
  test(`setup --local --client claude through the public entry ${inSession ? 'stops inside a Claude Code session' : 'keeps the entry env'}`, linux, async t => {
    const cache = process.env.CAIRN_SETUP_NPM_CACHE;
    if (!engineCacheComplete(cache)) { skipMissingEngineCache(t, 'Repair setup installs the bundled engine from a primed offline CAIRN_SETUP_NPM_CACHE.'); return; }
    const f = await legacyFixture(t);
    f.env.CAIRN_SETUP_NPM_CACHE = cache;
    const original = legacyClaude(f), config = join(f.home, '.claude.json'), calls = join(f.parent, 'claude-calls.jsonl');
    writeFileSync(config, JSON.stringify({ mcpServers: { 'cairn-local': { ...original, env: environment } } }), { mode: 0o600 });
    const options = join(f.parent, 'add-json-options.json');
    writeFileSync(options, JSON.stringify({ inSession }));
    writeFileSync(join(f.env.PATH, 'claude'), `#!${process.execPath}\n${fixtureBinaryGuard(f.parent)}` +
      `process.env.FAKE_STATE = ${JSON.stringify(join(f.parent, 'claude-state.json'))};\n` +
      `process.env.FAKE_CALLS = ${JSON.stringify(calls)};\n` +
      addJsonPreamble(options) + readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8'), { mode: 0o755 });
    const result = launch(f, installer, ['setup', '--local', '--client', 'claude', '--no-capture', '--lang', 'en']);
    const text = result.stdout + result.stderr, entry = legacyClaude(f);
    const recorded = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).args.join(' '));
    if (inSession) {
      assert.equal(result.status, 2, text);
      assert.ok(text.replace(/\s+/gu, ' ').includes(translator('en')('local_registration_environment_terminal',
        { client: 'Claude Code', names: 'CAIRN_SYNTHETIC_MARKER, CAIRN_SYNTHETIC_OTHER' })), text);
      assert.deepEqual(entry, { ...original, env: environment });
      assert.equal(recorded.includes('mcp remove --scope user cairn-local'), false);
    } else {
      assert.equal(result.status, 0, text);
      assert.deepEqual(entry.env, environment);
      assert.notDeepEqual(entry.args, original.args);
      assert.ok(recorded.filter(line => line === claudeJsonArguments.join(' ')).length === 2, recorded.join('\n'));
    }
    assert.ok(noSecret(text), text);
    for (const line of recorded) assert.ok(noSecret(line));
    await assertNoSecretFiles(f.parent, [config]);
  });
}
