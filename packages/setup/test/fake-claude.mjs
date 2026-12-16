import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { scryptSync } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync, writeSync } from 'node:fs';

// Write directly to the child descriptors so the recorder does not depend on
// asynchronous console flushing at process exit.
const console = { log: value => writeSync(1, `${value}\n`), error: value => writeSync(2, `${value}\n`) };

// Record a one-way digest, never the token. scrypt, not a bare hash, keeps
// CodeQL's password-hash rule quiet for this synthetic fixture.
export function tokenDigest(token) { return scryptSync(token, 'cairn-fake-claude', 16).toString('hex'); }

const args = process.argv.slice(2);
const input = readFileSync(0, 'utf8');
const values = input ? JSON.parse(input) : {};
appendFileSync(process.env.FAKE_CALLS, `${JSON.stringify({ args, env: process.env, keys: Object.keys(values), endpoint: values.api_endpoint, pairingRecord: values.pairing_record, tokenDigest: values.api_token ? tokenDigest(values.api_token) : undefined })}\n`);
if (process.env.FAKE_GLOBAL_CALLS) appendFileSync(process.env.FAKE_GLOBAL_CALLS, JSON.stringify({ client: 'claude', args, keys: Object.keys(values), endpoint: values.api_endpoint, pairingRecord: values.pairing_record }) + '\n');
const state = JSON.parse(readFileSync(process.env.FAKE_STATE, 'utf8'));
const scopeIndex = args.indexOf('--scope');
const command = (scopeIndex < 0 ? args : args.filter((_, index) => index !== scopeIndex && index !== scopeIndex + 1)).join(' ');
if (state.killBefore === command) {
  delete state.killBefore; writeFileSync(process.env.FAKE_STATE, JSON.stringify(state));
  process.kill(process.ppid, 'SIGKILL'); process.exit(0);
}
const entry = scope => ({ scope, version: state.version || '0.3.0' });
const entries = state.entries ?? (state.installed ? [entry('user')] : []);
if (state.failAdds && args[0] === 'mcp' && args[1] === 'add' && !args.includes('--help')) process.exit(7);
if (state.fail === command || (state.failPairing && values.pairing_record)) {
  console.error(values.api_token || state.token || 'synthetic-child-error');
  process.exit(state.failCode || 7);
}
if (command === '--version') console.log('2.1.289 (Claude Code)');
else if (args.at(-1) === '--help') {
  if (args[0] === 'mcp') console.log(state.noMcp ? 'Usage: claude' : '--transport --scope');
  else if (state.noInstall && command.includes(' install ')) console.log('Usage: claude');
  else if (state.noConfigure && command.includes(' configure ')) {
    console.log('Usage: claude'); process.exitCode = 1;
  } else console.log(`Usage: claude ${args.slice(0, -1).join(' ')} [options]\n--json --values-stdin`);
} else if (command === 'plugin marketplace list --json') {
  console.log(JSON.stringify(state.marketplace ? [{ name: 'cairn-memory' }] : []));
} else if (command === 'plugin marketplace add Cairn-ink/cairn-memory') state.marketplace = true;
else if (command === 'plugin marketplace update cairn-memory') state.marketplaceUpdated = true;
else if (command === 'plugin install cairn-memory@cairn-memory' || command === 'plugin update cairn-memory@cairn-memory') {
  const scope = scopeIndex >= 0 ? args[scopeIndex + 1] : (command.includes(' update ') ? entries[0]?.scope : 'user');
  let target = entries.find(value => value.scope === scope);
  if (!target) { target = entry(scope); entries.push(target); }
  target.version = '0.3.1';
  state.entries = entries; state.installed = true; state.version = '0.3.1';
}
else if (command === 'plugin list --json') {
  console.log(state.badJSON ? 'bad JSON including ' + state.token : JSON.stringify(entries.map(value => ({
    id: 'cairn-memory@cairn-memory', version: value.version, scope: value.scope, enabled: !state.disabled,
    errors: state.loadErrors ? [state.token] : [],
    mcpServers: { cairn: { headers: { Authorization: state.token } } },
  }))));
} else if (command === 'plugin configure cairn-memory@cairn-memory --json') {
  const configured = state.configured ? ['api_endpoint', 'api_token'] : (state.partial ?? []);
  if (state.pairingRecord) configured.push('pairing_record');
  // The plugin's options: 0.3.13 added automatic_memory.
  const options = state.pluginOptions ?? ['automatic_memory', 'api_endpoint', 'api_token', 'pairing_record'];
  console.log(JSON.stringify({ configured,
    unconfigured: options.filter(key => !configured.includes(key)), inputs: { ...(!state.omitEndpoint ? { api_endpoint: state.endpoint } : {}), api_token: state.token } }));
} else if (command === 'plugin configure cairn-memory@cairn-memory --values-stdin') {
  if (state.interruptConfigure) {
    process.kill(process.ppid, 'SIGINT');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  // Real Claude Code refuses an option the plugin does not have, and saves none of the values.
  const unknown = state.pluginOptions && Object.keys(values).find(key => !state.pluginOptions.includes(key));
  if (unknown) {
    console.error(`Plugin has no option "${unknown}".`);
    process.exit(1);
  }
  // Real Claude Code refuses any value that is not a string.
  if (Object.values(values).some(value => typeof value !== 'string')) {
    console.error("The input on stdin isn't a JSON object of strings.");
    process.exit(1);
  }
  if (values.api_token !== undefined) state.tokenReceived = true;
  if (values.api_endpoint !== undefined) state.endpoint = values.api_endpoint;
  if (values.pairing_record !== undefined) state.pairingRecord = values.pairing_record;
  if (values.api_token !== undefined) state.configured = !state.incompleteSave;
  // A noisy or broken child must never cause the installer to reveal the PAT.
  console.log(values.api_token); console.error(values.api_token);
} else if (args[0] === 'mcp' && (args.includes('cairn-local') || args[1] === 'add' || (scopeIndex >= 0 && args[1] === 'remove'))) {
  const path = join(process.env.HOME, '.claude.json');
  const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  config.mcpServers ??= {};
  const scope = scopeIndex >= 0 ? args[scopeIndex + 1] : 'user';
  const name = args[1] === 'add' ? args[args.indexOf('--') - 1] : args.find(arg => ['cairn', 'cairn-local'].includes(arg));
  state.mcpScopes ??= {}; state.mcpScopes.user = config.mcpServers;
  const entries = state.mcpScopes[scope] ??= {};
  if (args[1] === 'add') {
    if (Object.hasOwn(entries, name)) { console.error(`MCP server ${name} already exists in ${scope} config`); process.exit(1); }
    const vector = args.slice(args.indexOf('--') + 1);
    entries[name] = { type: 'stdio', command: vector[0], args: vector.slice(1) };
  } else if (args[1] === 'remove') {
    if (!Object.hasOwn(entries, name)) { console.error(`No MCP server named "${name}" in ${scope} scope`); process.exit(1); }
    delete entries[name];
  } else if (args[1] === 'get') {
    const chosen = ['local', 'project', 'user'].find(key => state.mcpScopes[key]?.[name]);
    if (!chosen) { console.error(`No MCP server named "${name}". Configured servers: `); process.exit(1); }
    const entry = state.mcpScopes[chosen][name];
    console.log(`${name}:\n  Scope: ${chosen} config\n  Status: connected\n  Type: stdio\n  Command: ${entry.command}\n  Args: ${entry.args.join(' ')}`);
  }
  if (['add', 'remove'].includes(args[1])) writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
} else if (command === 'mcp get cairn') {
  if (state.mcp) console.log('Scope: User config\nAuthorization: ' + state.token);
  else { console.error('No MCP server named "cairn". Run `claude mcp add` to add one.'); process.exitCode = 1; }
} else if (command === 'mcp remove cairn') state.mcp = false;
else { console.error('Unexpected command ' + command); process.exitCode = 99; }
writeFileSync(process.env.FAKE_STATE, JSON.stringify(state));
