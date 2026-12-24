import { collectToken, browserAuthorize, recordInstallation } from './auth.mjs';
import { DEFAULT_ENDPOINT } from './constants.mjs';
import { selectEndpoint } from './options.mjs';
import { constants, accessSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, mkdtemp, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve, dirname, basename } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveCLI, qualifyBinary, cachedQualification } from '../runtime/integrations/codex/qualification.mjs';
import { readInstallation, readCredential } from '../runtime/integrations/codex/installed-state.mjs';
import { setupInstalledCodex, installedStatus, savesNow, controlCodex, startsNow, inOwnFolder } from './codex-runtime.mjs';

// Keep routing and all Codex behavior here; browser authorization can supply
// credentials at the prompt seam without changing the config transaction.
export function parseClient(argv, SetupError) {
  const remaining = [];
  let client;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] !== '--client') { remaining.push(argv[index]); continue; }
    const value = argv[++index];
    if (client || !['claude', 'codex'].includes(value)) {
      throw new SetupError('client_invalid', 2);
    }
    client = value;
  }
  return { argv: remaining, client };
}

export function availableClient(name) {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  return (process.env.PATH || '').split(delimiter).some(directory => extensions.some(extension => {
    try { accessSync(join(directory || '.', name + extension), constants.X_OK); return true; }
    catch { return false; }
  }));
}

// npm installs Claude Code and Codex on Windows as .cmd files, which only cmd.exe can start.
export function spawnClient(name, args, options) {
  if (process.platform !== 'win32') return spawn(name, args, options);
  // Not installed: this fails like a missing program. The bare name would also be looked for in the current folder.
  if (!availableClient(name)) return spawn(join(process.execPath, name), args, options);
  // One line of fixed words: cmd.exe gives other characters a meaning of their own.
  if (args.some(word => !/^[\w@./-]+$/u.test(word))) throw new Error('unsupported_argument');
  const child = spawn([name, ...args].join(' '), { ...options, shell: true,
    env: { ...options.env ?? process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
  const end = child.kill.bind(child);
  child.kill = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    // Ending cmd.exe alone would leave the program that it started running.
    const { status } = spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'),
      ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    // The program may live on and keep these open. Setup must not wait for it.
    if (status !== 0) { end(); child.stdout?.destroy(); child.stderr?.destroy(); }
    return true;
  };
  return child;
}

export async function dispatchClient(argv, context) {
  const selection = parseClient(argv, context.SetupError);
  const [action, ...flags] = selection.argv;
  const controls = ['disable','uninstall','pause','resume','prompt-recall-off','prompt-recall-on','config'];
  if (controls.includes(action) && selection.client !== 'codex') {
    const home=resolve(process.env.CODEX_HOME || join(homedir(),'.codex'));
    const installed=await readInstallation(join(home,'cairn/installation.json')).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
    if(action==='config' && !installed && selection.client!=='claude'){context.write(context.t('not_installed'));return {handled:true,code:2};}
    if (selection.client==='claude' || !installed) {
      if (flags.length || context.dailyCap !== undefined || context.captureExec !== undefined) throw new context.SetupError('codex_unknown',2);
      const supported = ['pause', 'resume'].includes(action);
      const key = action === 'uninstall' ? 'claude_uninstall' : action === 'disable' ? 'claude_disable' :
        supported ? (action === 'pause' ? 'claude_pause' : 'claude_control') : 'claude_control_unavailable';
      context.write(context.t(key, { action }));
      return { handled: true, code: 2 };
    }
    selection.client='codex';
  }
  if (action === undefined || ['--help', '-h'].includes(action)) {
    return { handled: false, argv: selection.argv };
  }
  if (selection.client !== 'codex' && (selection.client || availableClient('claude') || !availableClient('codex'))) {
    return { handled: false, argv: selection.argv };
  }
  if (!['setup', 'status','disable','uninstall','pause','resume','prompt-recall-off','prompt-recall-on','config'].includes(action) || flags.some(flag =>
      !['--dry-run', '--no-browser', '--no-clipboard','--manual-token','--reauthorize'].includes(flag)) ||
      (action !== 'setup' && flags.length)) {
    throw new context.SetupError('codex_unknown', 2);
  }
  if (!context.supportedNode(context.nodeVersion)) {
    throw new context.SetupError('node_required');
  }
  try {
    return { handled: true, code: await setupCodex({ ...context, action, flags }) };
  } catch (error) {
    if (error instanceof context.SetupError) throw error;
    throw new context.SetupError('codex_failed');
  }
}

function fallback(write, t) {
  write(t('interactive_retry'));
  write(t('codex_retry_command'));
  write(t('codex_env_fallback'));
  write(t('codex_env_command'));
  write(t('codex_env_explanation'));
}

function automaticStatus(write, t, off = 'codex_automatic') {
  write(t(off));
  write(t('codex_explicit_only'));
}

export async function snapshot(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        // Windows has neither: every file that can be written there has mode 0666.
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) throw new Error('unsafe_config');
    return { text: await readFile(path, 'utf8'), stat };
  } catch (error) {
    if (error.code === 'ENOENT') return { text: '', stat: null };
    throw error;
  }
}

export function unchanged(before, after) {
  return before.text === after.text && (before.stat === null ? after.stat === null :
    after.stat !== null && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => before.stat[key] === after.stat[key]));
}

export async function privateWrite(path, text) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(text, 'utf8'); await file.sync(); }
  finally { await file.close(); }
}

export function runCodex(args, { env = process.env, cwd, onChild } = {}) {
  return new Promise(resolveResult => {
    const child = spawnClient('codex', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env, cwd });
    let stdout = '', stderr = '', error, escalation;
    const stop = () => {
      child.kill();
      escalation ??= setTimeout(() => child.kill('SIGKILL'), 1000);
    };
    const timer = setTimeout(() => { error = new Error('timeout'); stop(); }, 15000);
    const tracked = onChild && child.pid ? onChild(child.pid).catch(value => { error = value; stop(); }) : undefined;
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => {
      if (stream === 'stdout') stdout += chunk.toString('utf8'); else stderr += chunk.toString('utf8');
      if (stdout.length + stderr.length > 4 * 1024 * 1024) { error = new Error('output_limit'); stop(); }
    });
    child.on('error', value => { error = value; });
    child.on('close', async status => {
      await tracked;
      clearTimeout(timer); clearTimeout(escalation);
      resolveResult({ stdout, stderr, status, error });
    });
  });
}

export async function setupCodex({ action, flags, write, prompt, interactive, browse,
  SetupError, validEndpoint, t, endpointOverride, authOptions, signal, inspectOnly = false, pairingConsent, claudeDeclined, dailyCap,
    captureExec, verbose, identityPlan, endpointChoice,
  expectedCodex, hostsStopped, coordinated, progress = {}, inspection = {}, clientEnvironment = process.env,
  platform = process.platform, toolsOnly = false }) {
  const fail = message => new SetupError(message);
  const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
  // Windows protects these files by the permissions of the person's own folder alone.
  if (process.platform === 'win32' && !(await Promise.all([home, join(home, 'sessions'), join(home, 'cairn')]
    .map(path => canonicalInspectionPath(path).then(inOwnFolder, () => false)))).every(Boolean)) {
    if (inspectOnly) return { qualified: false, reason: 'codex_windows' };
    write(t('codex_windows', { folder: home }));
    fallback(write, t); automaticStatus(write, t); return 0;
  }
  if (action === 'setup' && !flags.includes('--dry-run') && endpointOverride && !flags.includes('--reauthorize')) {
    const path = join(home, 'cairn/installation.json');
    const previous = await readInstallation(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (previous && await readCredential(path, previous.endpoint).then(() => true, () => false)) {
      throw new SetupError('endpoint_reauthorize', 2);
    }
  }
  if (['disable','uninstall','pause','resume','prompt-recall-off','prompt-recall-on','config'].includes(action)) {
    const neutral = await realpath(await mkdtemp(join(tmpdir(), 'cairn-codex-control-')));
    try {return await controlCodex({action,home,write,t,snapshot,unchanged,neutral,SetupError,dailyCap,captureExec,progress,platform});}
    finally {await rm(neutral,{recursive:true,force:true});}
  }
  const configPath = join(home, 'config.toml');
  let before;
  try { before = await snapshot(configPath); }
  catch (error) {
    if (error.message === 'unsafe_config') throw new SetupError('codex_config_unsafe');
    throw new SetupError('codex_state_error');
  }
  if (expectedCodex && !unchanged(expectedCodex,before)) throw new SetupError('codex_concurrent',2);
  // Inspect only a copy of the user's file. No trusted-project layer or OAuth
  // discovery participates in the decision to create a full entry or add a header.
  const plannedConfigPath = action === 'setup' && !flags.includes('--dry-run') && !inspectOnly ?
    await canonicalInspectionPath(configPath) : undefined;
  let bodyStarted = false;
  const inspect = async neutral => {
    bodyStarted = true;
    const inspectionHome = join(neutral, 'user-file');
    await mkdir(inspectionHome, { mode: 0o700 });
    if (before.stat) await privateWrite(join(inspectionHome, 'config.toml'), before.text);
    const cliPath = process.env.PATH?.split(delimiter).map(directory => resolve(directory || '.')).join(delimiter);
    const run = (args, options = {}) => runCodex(args, {
      cwd: neutral, ...options,
      env: { ...clientEnvironment, CODEX_HOME: inspectionHome, ...options.env, ...(cliPath === undefined ? {} : { PATH: cliPath }) },
    });
    const checked = (result, args) => {
      if (result.error || result.status !== 0) {
        const code = Number.isInteger(result.status) && result.status > 0 ? result.status : 1;
        throw new SetupError('command_failed', code, { client: 'codex', args: args.join(' '), code });
      }
      return result.stdout;
    };
    const json = (result, args, valid) => {
      const output = checked(result, args);
      try { const value = JSON.parse(output); if (valid(value)) return value; } catch { /* secret-bearing output stays private */ }
      throw fail('codex_state_error');
    };
    const supports = async (args, pattern) => {
      const result = await run([...args, '--help']);
      return !result.error && result.status === 0 && pattern.test(result.stdout);
    };
    const version = await run(['--version']);
    if (version.error?.code === 'ENOENT') throw fail('codex_missing');
    checked(version, ['--version']);
    const hostVersion = version.stdout.trim().replace(/^codex-cli /u,'');
    write(t('codex_available'));
    if (!await supports(['mcp', 'add'], /--url\b/u) ||
        !await supports(['mcp', 'get'], /--json\b/u)) {
      write(t('codex_update_required'));
      if (inspectOnly) return { qualified: false };
      fallback(write, t); automaticStatus(write, t); return 0;
    }
    const getArgs = ['mcp', 'get', 'cairn', '--json'];
    const get = async (options, allowAbsent = false) => {
      const result = await run(getArgs, options);
      if (allowAbsent && !result.error && result.status === 1 &&
          /(?:^|\n)(?:Error: )?No MCP server named 'cairn' found\.(?:\r?\n|$)/u.test(result.stderr)) return null;
      return json(result, getArgs, value => value && value.name === 'cairn' &&
        typeof value.enabled === 'boolean' && value.transport && typeof value.transport.type === 'string');
    };
    const existing = await get(undefined, true);
    const present = Boolean(existing);
    const transport = existing?.transport;
    const validURL = value => typeof value === 'string' && value.endsWith('/api/mcp') && validEndpoint(value.slice(0, -8));
    const header = transport?.http_headers?.Authorization;
    const envName = transport?.bearer_token_env_var || transport?.env_http_headers?.Authorization;
    const hasHeader = typeof header === 'string' && /^Bearer [^\s\x00-\x1f\x7f]+$/u.test(header);
    const credential = hasHeader || (typeof envName === 'string' && Boolean(process.env[envName]));
    const usable = transport?.type === 'streamable_http' && validURL(transport.url);
    if (!inspectOnly && action === 'setup' && usable && progress.wantsHandoff)
      progress.endpoint = new URL(transport.url).origin;
    write(t('codex_user_status', { state: present ? t('configured') : t('absent') }));
    if (present) {
      write(t('codex_connection', { state: usable ? t('compatible_endpoint') : t('inspect_config') }));
      write(t('codex_enabled', { state: existing.enabled ? t('enabled') : t('disabled') }));
      write(t('codex_credential', { state: credential ? t('configured') : t('unverified') }));
    }
    if (!flags.includes('--dry-run') && endpointOverride && usable && endpointOverride !== new URL(transport.url).origin && !endpointChoice) {
      throw new SetupError('codex_endpoint_conflict', 2);
    }
    if (endpointOverride || usable) {
      write(t(endpointOverride ? 'endpoint_flag' : 'endpoint_config', {
        endpoint: endpointOverride ?? new URL(transport.url).origin,
      }));
    } else if (!existing && (action === 'status' || flags.includes('--dry-run') || !interactive)) {
      write(t('endpoint_default', { endpoint: DEFAULT_ENDPOINT }));
    }
    const cliHost=await resolveCLI();
    const installation=join(home,'cairn','installation.json');
    const installed=await readInstallation(installation).then(()=>true,()=>false);
    let hostVerdict={status:'pending'};
    if (cliHost) {
      // What a check said about this version counts in a dry run too, which only writes nothing.
      hostVerdict=await cachedQualification(installation,cliHost);
      const known=['qualified','changed'].includes(hostVerdict.status) && hostVerdict.version===hostVersion;
      if (!known && (action!=='status' || installed))
        hostVerdict=await qualifyBinary(installation,cliHost,{cache:!inspectOnly && !flags.includes('--dry-run')});
    }
    if (inspectOnly) {
      const installedConfig=await readInstallation(installation).catch(error=>{if(error.code!=='ENOENT')throw error;});
      const hasAuth=Boolean(transport?.bearer_token_env_var || transport?.http_headers_helper ||
        Object.keys(transport?.http_headers??{}).length || Object.keys(transport?.env_http_headers??{}).length ||
        /(?:bearer_token_env_var|http_headers|env_http_headers|oauth|headers_helper)\s*(?:=|\])/u.test(before.text));
      return {qualified:hostVerdict.status==='qualified' && hostVerdict.version===hostVersion,
        saves:await savesNow(installation,snapshot,hostVerdict,platform),starts:await startsNow(installedConfig,platform,Boolean(usable && existing.enabled)),
        endpoint:usable?new URL(transport.url).origin:undefined,installed:installedConfig,before,hostVersion,
        hasAuth,canSwitch:hostVersion==='0.160.1' && !hasAuth,
        verify:async()=>{if(!unchanged(before,await snapshot(configPath)))throw new SetupError('codex_concurrent',2);}};
    }
    // The check can pass now although it did not when the question was asked: whoever agreed to
    // the memory tools alone did not agree to automatic memory.
    const passed = hostVerdict.status==='qualified' && hostVerdict.version===hostVersion;
    const off = passed ? 'codex_automatic_ready' : 'codex_automatic';
    if (!toolsOnly && passed) {
      return await setupInstalledCodex({action,flags,home,hostVersion,write,prompt,interactive,browse,
        SetupError,t,endpointOverride,authOptions,signal,before,configPath,existing,usable,
        neutral,get,snapshot,unchanged,cliHost,hostVerdict,pairingConsent,claudeDeclined,dailyCap,captureExec,verbose,identityPlan,
        endpointChoice,expectedCodex,hostsStopped,coordinated,progress,platform});
    }
    // Setup changes the hooks only for a program that passed its check. Hooks that are there
    // stop when the format changed, and go on saving with a program that was not checked.
    // Status reports the actual observed app-server separately from this CLI.
    const saves=await installedStatus({home,hostVersion,write,t,snapshot,cliHost,hostVerdict,verbose,platform,dryRun:flags.includes('--dry-run')});
    const automatic=() => { if (!saves) automaticStatus(write, t, off); };
    if (action === 'status' || flags.includes('--dry-run')) {
      if (flags.includes('--dry-run')) {
        write(t('dry_run'));
        write(t('codex_dry_token'));
        write(t('codex_preserve'));
      }
      automatic();
      write(t('dry_unverified'));
      return 0;
    }
    if (existing && (!usable || !existing.enabled || (!credential &&
        (envName || transport.http_headers_helper || Object.keys(transport.http_headers || {}).length ||
          Object.keys(transport.env_http_headers || {}).length)))) {
      if (!saves) write(t(off));
      write(t('codex_repair')); return 0;
    }
    if (credential && usable) {
      write(t('codex_credential_kept'));
      automatic(); return 0;
    }
    if (existing) {
      write(t('codex_oauth'));
      write(t('codex_neutral'));
      write(t('codex_login_command'));
      if (!interactive || !flags.includes('--manual-token')) {
        write(t('codex_login_kept'));
        automatic(); return 0;
      }
    }
    if (!interactive) {
      write(t('codex_pending'));
      fallback(write, t); automatic(); return 0;
    }
    await mkdir(home, { recursive: true, mode: 0o700 });
    const homeStat = await lstat(home);
    if (!homeStat.isDirectory() || homeStat.isSymbolicLink() ||
        (process.getuid && (homeStat.uid !== process.getuid() || (homeStat.mode & 0o022)))) {
      throw fail('codex_directory');
    }
    const endpoint = await selectEndpoint({ endpointOverride, existingEndpoint: existing ? transport.url.slice(0, -8) : undefined,
      prompt, write: existing || endpointOverride ? () => {} : write, t });
    // No secrets in argv/env. Native Codex TOML parsing validates the whole candidate
    // in a private isolated CODEX_HOME before atomically replacing the user's file.
    const candidate = token => before.text + (before.text ? (before.text.endsWith('\n') ? '\n' : '\n\n') : '') +
      (existing ? '[mcp_servers.cairn.http_headers]\n' :
        `[mcp_servers.cairn]\nurl = ${JSON.stringify(endpoint + '/api/mcp')}\n[mcp_servers.cairn.http_headers]\n`) +
      `Authorization = ${JSON.stringify('Bearer ' + token)}\n`;
    const validationHome = await mkdtemp(join(home, '.cairn-validate-'));
    const candidatePath = join(validationHome, 'config.toml');
    const validate = async token => {
      await privateWrite(candidatePath, candidate(token));
      try {
        const saved = await get({ env: { CODEX_HOME: validationHome } });
        if (!saved.enabled || saved.transport.type !== 'streamable_http' ||
            saved.transport.url !== endpoint + '/api/mcp' || saved.transport.http_headers?.Authorization !== 'Bearer ' + token) {
          throw fail('codex_candidate');
        }
      } finally { await rm(candidatePath, { force: true }); }
    };
    let lock, stage;
    const lockPath = join(home, '.cairn-setup.lock');
    try {
      await validate('cairn-synthetic-config-check');
      write(t('codex_endpoint_save', { url: endpoint + '/api/mcp' }));
      write(t('codex_plaintext'));
      const commit = async token => {
        await validate(token);
        try { lock = await open(lockPath, 'wx', 0o600); }
        catch (error) {
          if (error.code === 'EEXIST') throw new SetupError('codex_lock',2,{path:lockPath});
          throw error;
        }
        if (!unchanged(before, await snapshot(configPath))) throw fail('codex_concurrent');
        stage = join(home, `.cairn-config-${process.pid}-${Date.now()}.tmp`);
        await privateWrite(stage, candidate(token));
        if (!unchanged(before, await snapshot(configPath))) throw fail('codex_changed');
        await rename(stage, configPath); stage = null;
        const saved = await get({ env: { CODEX_HOME: home } });
        if (!saved.enabled || saved.transport.url !== endpoint + '/api/mcp' ||
            saved.transport.http_headers?.Authorization !== 'Bearer ' + token) {
          throw fail('codex_saved_unverified');
        }
      };
      if (progress.wantsHandoff && !flags.includes('--manual-token')) {
        progress.endpoint = endpoint;
        const result = await browserAuthorize(endpoint, { ...authOptions, write, t, prompt, browse, signal,
          save: async values => { try { await commit(values.api_token); } finally { values.api_token = undefined; } },
          afterAck: token => recordInstallation(endpoint, token, 'codex', { ...authOptions, signal, progress, t, write }),
          noBrowser: flags.includes('--no-browser'), noClipboard: flags.includes('--no-clipboard') });
        if (result.unsupported) throw new SetupError('codex_browser_required', 1, { url: endpoint + '/api/mcp' });
      } else {
        write(t('create_pat', { url: new URL('/settings/tokens', endpoint).href }));
        if (!flags.includes('--no-browser')) await browse(write, new URL('/settings/tokens', endpoint).href);
        await commit(await collectToken({ prompt, write, t }));
      }
      write(t('codex_saved'));
    } finally {
      if (stage) await rm(stage, { force: true });
      if (lock) { await lock.close(); await rm(lockPath); }
      await rm(validationHome, { recursive: true, force: true });
    }
    automatic();
    write(t('codex_restart'));
    return 0;
  };
  try {
    return await withCodexInspectionEnvironment({
      fallbackParent: inspection.fallbackParent, managedPaths: inspection.managedPaths,
      env: process.env, plannedConfigPath,
    }, inspect);
  } catch (error) {
    if (!bodyStarted && error instanceof CodexInspectionError) throw new SetupError(error.key);
    throw error;
  }
}

// Canonicalise existing ancestors without creating a planned configuration.
async function canonicalInspectionPath(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(await canonicalInspectionPath(dirname(path)), basename(path));
  }
}

// Only selector-created refusals are translated at the hosted boundary.
class CodexInspectionError extends Error {
  constructor(key) { super(key); this.key = key; }
}

// Local-mode inspection shares the hosted file checks, isolated HOME and CLI
// runner. Native parsing is authoritative; no TOML text matching participates.
export const codexHome = (env = process.env) => resolve(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'));
export const codexEnvironmentCause = error => ['codex_tmpdir', 'codex_managed'].includes(error?.key) ? error.key : undefined;

// Internal seams keep tests away from the system fallback and managed files.
// A fresh attempt is selected for every probe, including post-write verification.
export async function withCodexInspectionEnvironment({ env = process.env, home = codexHome(env), fallbackParent = '/tmp',
  managedPaths = ['/etc/codex/config.toml', '/etc/codex/managed_config.toml'],
  platform = process.platform, plannedConfigPath } = {}, work = async () => {}) {
  const parents = [env.TMPDIR || tmpdir()];
  if (platform !== 'win32') parents.push(fallbackParent);
  // Windows keeps temporary files in the user's own folder, below the very settings file that is inspected.
  const resolved = path => platform === 'win32' ? realpath(path).catch(() => undefined) : undefined;
  const inspected = await resolved(join(home, 'config.toml'));
  const seen = new Set();
  for (const parent of parents) {
    let attempt;
    try {
      let canonicalParent;
      try { canonicalParent = await realpath(parent); } catch { continue; }
      if (seen.has(canonicalParent)) continue;
      seen.add(canonicalParent);
      let neutral;
      try {
        attempt = await mkdtemp(join(canonicalParent, 'cairn-codex-inspect-'));
        neutral = await realpath(attempt);
      } catch { continue; }
      let usable = true;
      for (let directory = neutral; ; directory = dirname(directory)) {
        const path = join(directory, '.codex/config.toml');
        // On Windows that is the same file: what setup writes there is the person's own settings, too.
        if (path === plannedConfigPath && platform !== 'win32') { usable = false; break; }
        if (!inspected || await resolved(path) !== inspected) try { await lstat(path); usable = false; break; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (directory === dirname(directory)) break;
      }
      if (!usable) continue;
      for (const path of managedPaths) {
        try { await lstat(path); throw new CodexInspectionError('codex_managed'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return await work(neutral);
    } finally { if (attempt) await rm(attempt, { recursive: true, force: true }); }
  }
  throw new CodexInspectionError('codex_tmpdir');
}
function launchOptionNames(transport) {
  const env = transport.env, vars = transport.env_vars;
  return [...new Set([
    ...(env && typeof env === 'object' && !Array.isArray(env) ? Object.keys(env) : []),
    ...(Array.isArray(vars) ? vars.filter(name => typeof name === 'string') : []),
    ...(transport.cwd != null && String(transport.cwd).length > 0 ? ['cwd'] : []),
  ])].sort();
}
export async function inspectCodexServers({ home = codexHome(), env = process.env, includeLaunchOptions = false, ...inspection } = {}) {
  const before = await snapshot(join(home, 'config.toml'));
  return withCodexInspectionEnvironment({ ...inspection, env, home }, async neutral => {
    const inspectionHome = join(neutral, 'user-file'); await mkdir(inspectionHome, { mode: 0o700 });
    if (before.stat) await privateWrite(join(inspectionHome, 'config.toml'), before.text);
    const path = env.PATH?.split(delimiter).map(directory => resolve(directory || '.')).join(delimiter);
    const result = await runCodex(['mcp', 'list', '--json'], { cwd: neutral,
      env: { ...env, CODEX_HOME: inspectionHome, ...(path === undefined ? {} : { PATH: path }) } });
    if (result.error || result.status !== 0) throw new Error('codex_inspection');
    let entries;
    try { entries = JSON.parse(result.stdout); } catch { throw new Error('codex_inspection'); }
    if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.name !== 'string' ||
        typeof entry.enabled !== 'boolean' || !entry.transport ||
        !['stdio', 'streamable_http'].includes(entry.transport.type) ||
        (entry.transport.type === 'stdio' && (typeof entry.transport.command !== 'string' || !Array.isArray(entry.transport.args) || entry.transport.args.some(arg => typeof arg !== 'string')))) ||
        new Set(entries.map(entry => entry.name)).size !== entries.length) throw new Error('codex_inspection');
    // Discard all fields that might carry authentication material.
    return entries.filter(entry => ['cairn', 'cairn-local'].includes(entry.name)).map(entry => ({
      name: entry.name, type: entry.transport.type,
      command: entry.transport.type === 'stdio' ? entry.transport.command : undefined,
      args: entry.transport.type === 'stdio' ? entry.transport.args : undefined,
      ...(includeLaunchOptions && {
        customEnvironment: ['env', 'env_vars', 'cwd'].some(key => {
          const value = entry.transport[key];
          return value != null && Object.keys(value).length > 0;
        }),
        // Names only: env keys, env_vars entries and cwd. Values are never kept.
        environmentKeys: launchOptionNames(entry.transport),
        enabled: entry.enabled,
      }),
    }));
  });
}
