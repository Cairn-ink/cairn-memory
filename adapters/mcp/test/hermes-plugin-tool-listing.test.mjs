// The Hermes plugin's local mode starts this program with nothing but a store and an owner, and
// needs a fixed set of tools by name. Nothing else runs the two together in CI, so this test reads
// the names from the plugin source and checks that the default listing still contains them.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const pluginSource = fileURLToPath(new URL('../../../integrations/hermes/cairn/__init__.py', import.meta.url));

// The plugin declares its tools on one line: TOOLS = frozenset({"a", "b"}).
function pluginTools(source) {
  const declared = /^TOOLS = frozenset\(\{([^}]*)\}\)$/m.exec(source);
  assert.ok(declared, 'cannot read the Hermes plugin tool names: TOOLS is no longer declared on one line');
  const names = [...declared[1].matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
  assert.equal(declared[1].replace(/"[a-z_]+"/g, '').replace(/[\s,]/g, ''), '',
    'cannot read the Hermes plugin tool names: TOOLS holds something other than plain names');
  assert.ok(names.length > 0, 'cannot read the Hermes plugin tool names: TOOLS is empty');
  return names;
}

const missing = (listed, required) => required.filter((name) => !listed.includes(name));

async function defaultListing(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-hermes-listing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // The same arguments and environment as integrations/hermes/cairn/bridge.py.
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [cli, '--db', join(directory, 'memory.sqlite'), '--owner', 'synthetic-schema-owner'],
    env: { OPENAI_API_KEY: '' }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr.on('data', (chunk) => { stderr += chunk; });
  const client = new Client({ name: 'synthetic-hermes-listing', version: '1.0.0' });
  t.after(() => client.close());
  try { await client.connect(transport); } catch (error) { throw Error(error.message + '; server stderr: ' + stderr); }
  return (await client.listTools()).tools.map((tool) => tool.name);
}

test('the default tool listing contains every tool the Hermes plugin needs', async (t) => {
  const required = pluginTools(readFileSync(pluginSource, 'utf8'));
  const listed = await defaultListing(t);
  assert.deepEqual(missing(listed, required), []);
  // The plugin refuses a listing that repeats a name.
  assert.equal(new Set(listed).size, listed.length);
  // A renamed tool on either side must show up as missing, whichever tool it is.
  for (const name of required) {
    assert.deepEqual(missing(listed.filter((item) => item !== name), required), [name]);
    assert.deepEqual(missing(listed, required.map((item) => (item === name ? item + '_renamed' : item))), [name + '_renamed']);
  }
});

test('an unreadable plugin declaration fails instead of passing with no names', () => {
  assert.throws(() => pluginTools('TOOLS = build_tools()\n'), /cannot read the Hermes plugin tool names/);
  assert.throws(() => pluginTools('TOOLS = frozenset({"remember_memory", OTHER})\n'), /cannot read the Hermes plugin tool names/);
  assert.throws(() => pluginTools('TOOLS = frozenset({})\n'), /cannot read the Hermes plugin tool names/);
  assert.deepEqual(pluginTools('x = 1\nTOOLS = frozenset({"remember_memory", "recall_memory"})\ny = 2\n'),
    ['remember_memory', 'recall_memory']);
});
