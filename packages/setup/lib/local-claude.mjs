import { join } from 'node:path';
import { boundedJSON, sameVector, vectorArguments, executableFor, engineIdPattern } from './local-descriptor.mjs';
import { shellArgument } from './output.mjs';
import { SetupError } from './errors.mjs';
import { coreLocalEngineIdPattern } from './local-engine-generation.mjs';

// Only the two named registrations are projected out. In particular, sibling
// entries and all authentication fields are discarded, including on failure.
// includeEnvironment keeps cairn-local's own env values in memory only, so the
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
      ...(includeEnvironment && name === 'cairn-local' && { environment: plainEnvironment(entry.env), environmentKeys: environmentKeys(entry.env) }) } : {};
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
// that, so a probe sends the desired entry while cairn-local still exists. Answers: 'terminal' (inside a
// Claude Code session, whatever the exit code, or a Claude Code without the stdin form), 'usable' (exit 1 with
// the duplicate diagnostic), 'written' (exit 0: this Claude Code replaced the entry itself), 'manual' (anything
// else). Both diagnostics are compared with whole stderr lines (split on LF only, not U+2028 or U+2029), as
// Claude Code 2.1.339 prints them; other wording stops without removing anything. The caller re-reads the
// entry after every probe. Output is never printed.
const sessionRefusal = 'Reading the JSON from stdin is refused inside a Claude Code session, because its permission prompt would not show the server. Run the command outside the session.';
const duplicateEntry = 'MCP server cairn-local already exists in user config';
const stderrLine = (output, line) => (output ?? '').split(/\r?\n/u).includes(line);
async function claudeJsonProbe(run, root, vector, environment) {
  const help = await run(['mcp', 'add-json', '--help']);
  if (help.error) return 'manual';
  if (help.status !== 0 || !/--scope/u.test(help.stdout) || !/\bor\s+-\s+to\s+read\s+it\s+from\s+stdin\b/u.test(help.stdout)) return 'terminal';
  const probe = await run(claudeJsonArguments, claudeJsonEntry(root, vector, environment));
  if (probe.error) return 'manual';
  if (stderrLine(probe.stderr, sessionRefusal)) return 'terminal';
  if (probe.status === 0) return 'written';
  if (probe.status === 1 && stderrLine(probe.stderr, duplicateEntry)) return 'usable';
  return 'manual';
}
// The values to set by hand in the cairn-local entry of ~/.claude.json, without its env.
export const claudeEntryLines = (root, vector) => [`"command": ${JSON.stringify(vector.node)},`,
  `"args": ${JSON.stringify(vectorArguments(root, vector))}`];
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
  if (entry?.customEnvironment) return replaceWithEnvironment({ root, home, run, write, t, manual, entry, previous, desired });
  if (entry) await detachClaude({ home, run });
  const added = await run(claudeAddArguments(root, desired));
  if (added.error || added.status !== 0) {
    if (entry && previous) {
      const restored = await run(claudeAddArguments(root, previous));
      if (restored.error || restored.status !== 0 || !sameVector(observedVector(root,
        (await readClaudeServers(home))['cairn-local'], allowCoreLocal), previous)) {
        write.literal(claudeSnippet(root, previous)); throw new SetupError('claude_mcp_restore_failed');
      }
    }
    manual(Boolean(entry)); throw new SetupError('claude_mcp_unverified');
  }
  if (!sameVector(observedVector(root, (await readClaudeServers(home))['cairn-local'], allowCoreLocal), desired)) {
    manual(); throw new SetupError('claude_mcp_unverified');
  }
  return 'done';
}
// Legacy route, entry with its own env (and observed === previous). The entry goes back with the same env
// through stdin, or setup stops before removing anything. Whenever the env's survival cannot be confirmed
// afterwards, the key names are printed (never the values).
async function replaceWithEnvironment({ root, home, run, write, t, manual, entry, previous, desired }) {
  const params = { client: 'Claude Code', names: environmentNames(entry.environmentKeys) };
  const environment = entry.environment;
  const lost = () => write(t('local_registration_environment_lost', params));
  // undefined: no cairn-local entry; null: the file could not be read.
  const current = async () => {
    try { return (await readClaudeServers(home, { includeEnvironment: true }))['cairn-local']; } catch { return null; }
  };
  const registered = async vector => {
    const found = await current();
    return Boolean(found) && sameVector(observedVector(root, found, false), vector) && sameEnvironment(found.environment, environment);
  };
  const refuseManual = () => {
    for (const line of claudeEntryLines(root, desired)) write.literal(line);
    throw new SetupError('local_registration_environment', 2, params);
  };
  if (!environment) refuseManual();
  const probe = await claudeJsonProbe(run, root, desired, environment);
  if (probe === 'written') {
    if (await registered(desired)) return 'done';
    manual(); lost(); throw new SetupError('claude_mcp_unverified');
  }
  // Every other answer claims the entry is untouched: confirm it before saying so or removing anything.
  if (!await registered(previous)) { manual(); lost(); throw new SetupError('claude_mcp_unverified'); }
  if (probe === 'terminal') throw new SetupError('local_registration_environment_terminal', 2, params);
  if (probe !== 'usable') refuseManual();
  const add = vector => run(claudeJsonArguments, claudeJsonEntry(root, vector, environment));
  const restore = async () => {
    const restored = await add(previous);
    if (restored.error || restored.status !== 0 || !await registered(previous)) {
      write.literal(claudeSnippet(root, previous)); lost(); throw new SetupError('claude_mcp_restore_failed');
    }
  };
  try { await detachClaude({ home, run }); }
  catch (error) {
    // A remove can delete the entry and still report a failure.
    const found = await current();
    if (found === undefined) await restore();
    else if (!await registered(previous)) lost();
    throw error;
  }
  const added = await add(desired);
  if (added.error || added.status !== 0) {
    // The restored entry carries its env: show only the values to set in it, never a remove-and-add.
    await restore();
    for (const line of claudeEntryLines(root, desired)) write.literal(line);
    throw new SetupError('local_registration_environment_restored', 1, params);
  }
  if (!await registered(desired)) { manual(); lost(); throw new SetupError('claude_mcp_unverified'); }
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
