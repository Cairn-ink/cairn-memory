import { join } from 'node:path';
import { boundedJSON, sameVector, vectorArguments, executableFor, engineIdPattern } from './local-descriptor.mjs';
import { shellArgument } from './output.mjs';
import { SetupError } from './errors.mjs';
import { coreLocalEngineIdPattern } from './local-engine-generation.mjs';

// Only the two named registrations are projected out. In particular, sibling
// entries and all authentication fields are discarded, including on failure.
// includeEnvironment keeps the entry's own env values in memory only, so the
// legacy route can re-add them through stdin; they are never written out.
export async function readClaudeServers(home, { includeLaunchOptions = false, includeEnvironment = false } = {}) {
  let config;
  try { config = await boundedJSON(join(home, '.claude.json'), 4 * 1024 * 1024, { strict: false }); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new SetupError('mode_unknown', 2, { client: 'Claude Code', probe: '~/.claude.json' }); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new SetupError('mode_unknown', 2, { client: 'Claude Code', probe: '~/.claude.json' });
  if (!Object.hasOwn(config, 'mcpServers')) return {};
  if (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
    throw new SetupError('mode_unknown', 2, { client: 'Claude Code', probe: '~/.claude.json' });
  }
  const result = {};
  for (const name of ['cairn', 'cairn-local']) if (Object.hasOwn(config.mcpServers, name)) {
    const entry = config.mcpServers[name];
    result[name] = entry && typeof entry === 'object' ? { type: entry.type, command: entry.command,
      args: Array.isArray(entry.args) && entry.args.every(arg => typeof arg === 'string') ? entry.args : null,
      ...((includeLaunchOptions || includeEnvironment) && { customEnvironment: entry.env != null && Object.keys(entry.env).length > 0 }),
      ...(includeEnvironment && { environment: plainEnvironment(entry.env), environmentKeys: environmentKeys(entry.env) }) } : {};
  }
  return result;
}
function plainEnvironment(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env) || !Object.values(env).every(value => typeof value === 'string')) return null;
  return { ...env };
}
const environmentKeys = env => env && typeof env === 'object' && !Array.isArray(env) ? Object.keys(env).sort() : [];
const sameEnvironment = (a, b) => Boolean(a && b) && Object.keys(a).length === Object.keys(b).length &&
  Object.entries(b).every(([key, value]) => Object.hasOwn(a, key) && a[key] === value);
export const environmentNames = keys => keys.length ? keys.join(', ') : 'env';
export function observedVector(root, entry, allowCoreLocal = false) {
  if (!entry || (entry.type !== 'stdio') || typeof entry.command !== 'string' || !Array.isArray(entry.args)) return null;
  const args = entry.args;
  if (![5, 7].includes(args.length) || args[1] !== '--db' || args[3] !== '--owner' ||
      (args.length === 7 && args[5] !== '--project')) return null;
  const id = args[0]?.slice((join(root, 'engine') + '/').length).split('/')[0];
  if (!(engineIdPattern.test(id) || allowCoreLocal && coreLocalEngineIdPattern.test(id)) ||
      args[0] !== executableFor(root, id)) return null;
  return { engineId: id, node: entry.command, databasePath: args[2], ownerId: args[4], projectId: args[6] ?? null };
}
export const claudeAddArguments = (root, vector) => ['mcp', 'add', '--transport', 'stdio', '--scope', 'user',
  'cairn-local', '--', vector.node, ...vectorArguments(root, vector)];
export const claudeSnippet = (root, vector) => ['claude', ...claudeAddArguments(root, vector)].map(shellArgument).join(' ');
// The JSON, which carries the entry's own env values, goes through stdin only, never argv.
export const claudeJsonArguments = ['mcp', 'add-json', '--scope', 'user', 'cairn-local', '-'];
export const claudeJsonEntry = (root, vector, environment) => JSON.stringify({ type: 'stdio', command: vector.node,
  args: vectorArguments(root, vector), env: environment });
// Claude Code reads add-json from stdin only outside a Claude Code session (2.1.327+). Help alone cannot show
// that, so a non-destructive probe sends the desired entry while cairn-local still exists: a working stdin path
// answers "already exists" and changes nothing; any other answer means the entry cannot be re-added with its env.
async function claudeJsonUsable(run, root, vector, environment) {
  const help = await run(['mcp', 'add-json', '--help']);
  if (help.error || help.status !== 0 || !/\bor\s+-\s+to\s+read\s+it\s+from\s+stdin\b/u.test(help.stdout) ||
      !/--scope/u.test(help.stdout)) return false;
  const probe = await run(claudeJsonArguments, claudeJsonEntry(root, vector, environment));
  return !probe.error && probe.status !== 0 && /\balready exists\b/u.test((probe.stdout ?? '') + '\n' + (probe.stderr ?? ''));
}
export async function claudeCapabilities(run) {
  for (const [args, patterns] of [[['mcp', 'add', '--help'], [/--transport/u, /--scope/u]],
    [['mcp', 'remove', '--help'], [/--scope/u]]]) {
    const result = await run(args);
    if (result.error || result.status !== 0 || !patterns.every(pattern => pattern.test(result.stdout))) return false;
  }
  return true;
}
export async function registerClaude({ root, home, checkpoint, run, write, t, allowCoreLocal }) {
  const { previous, desired } = checkpoint;
  const manual = (replace = false) => { write(t('local_manual_claude')); if (replace) write.literal('claude mcp remove --scope user cairn-local'); write.literal(claudeSnippet(root, desired)); };
  if (!await claudeCapabilities(run)) { write(t('claude_mcp_required')); manual(); return 'manual'; }
  const entry = (await readClaudeServers(home, allowCoreLocal === true ? { includeLaunchOptions: true } : { includeEnvironment: true }))['cairn-local'];
  const observed = entry ? observedVector(root, entry, allowCoreLocal) : null;
  if (allowCoreLocal === true && entry?.customEnvironment) throw new SetupError('claude_mcp_drifted', 2);
  if (entry && sameVector(observed, desired)) return 'done';
  if (entry && (!previous || !sameVector(observed, previous))) {
    manual(true); throw new SetupError('claude_mcp_drifted', 2);
  }
  // The legacy route replaces the entry. Its own env goes back with it, or setup stops before removing anything.
  const environment = entry?.customEnvironment ? entry.environment : undefined;
  if (entry?.customEnvironment && !(environment && await claudeJsonUsable(run, root, desired, environment))) {
    throw new SetupError('local_registration_environment', 2, { client: 'Claude Code', names: environmentNames(entry.environmentKeys) });
  }
  const add = vector => environment ? run(claudeJsonArguments, claudeJsonEntry(root, vector, environment)) : run(claudeAddArguments(root, vector));
  const current = async () => (await readClaudeServers(home, { includeEnvironment: true }))['cairn-local'];
  const registered = (found, vector) => sameVector(observedVector(root, found, allowCoreLocal), vector) &&
    (!environment || sameEnvironment(found?.environment, environment));
  if (entry) await detachClaude({ home, run });
  const added = await add(desired);
  if (added.error || added.status !== 0) {
    if (entry && previous) {
      const restored = await add(previous);
      if (restored.error || restored.status !== 0 || !registered(await current(), previous)) {
        write.literal(claudeSnippet(root, previous));
        if (environment) write(t('local_registration_environment_lost', { client: 'Claude Code', names: environmentNames(entry.environmentKeys) }));
        throw new SetupError('claude_mcp_restore_failed');
      }
    }
    manual(Boolean(entry)); throw new SetupError('claude_mcp_unverified');
  }
  if (!registered(await current(), desired)) {
    manual();
    if (environment) write(t('local_registration_environment_lost', { client: 'Claude Code', names: environmentNames(entry.environmentKeys) }));
    throw new SetupError('claude_mcp_unverified');
  }
  return 'done';
}
export async function detachClaude({ home, run }) {
  const result = await run(['mcp', 'remove', '--scope', 'user', 'cairn-local']);
  const absent = !result.error && result.status === 1 &&
    /No MCP server named "cairn-local" in user scope/u.test(result.stdout + '\n' + result.stderr);
  if (result.error || (result.status !== 0 && !absent) || Object.hasOwn(await readClaudeServers(home), 'cairn-local')) {
    throw new SetupError('claude_mcp_unverified');
  }
}
