import { parseOptions, selectEndpoint, validEndpoint } from './options.mjs';
export { validEndpoint } from './options.mjs';
import { detectLanguage, translator } from './messages.mjs';
import { clientBlocked, withClientChecks } from './client-permissions.mjs';
import { availableClient, dispatchClient, parseClient, spawnClient } from './codex.mjs';
import { screen, terminalWriter, technical, wrapLine, shellArgument } from './output.mjs';
import { DEFAULT_ENDPOINT, PRIVACY_URL } from './constants.mjs';
import { routeLocalMode, localStatus, writeLocalResume } from './local-mode.mjs';
import { boundedJSON } from './local-descriptor.mjs';
import { localClientEnvironment } from './local-client-environment.mjs';
import { setupDetected } from './clients.mjs';
import { spawn } from 'node:child_process';
import { writeSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { release } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { SetupError, AuthError } from './errors.mjs';
import { browserAuthorize, credentialCheck, collectToken, recordInstallation } from './auth.mjs';

const plugin = 'cairn-memory@cairn-memory';
const repository = 'Cairn-ink/cairn-memory';
const tokenURL = new URL('/settings/tokens', DEFAULT_ENDPOINT).href;

const recoveryByKind = {
  network: 'recovery_network', server: 'recovery_server', rate_limited: 'recovery_server',
  active_token_limit: 'recovery_tokens', ack_unknown: 'recovery_ack',
  configure: 'recovery_reauthorize', credential: 'recovery_reauthorize', failed_revoked: 'recovery_reauthorize',
  access_denied: 'retry_setup', timeout: 'retry_setup', expired_token: 'retry_setup',
};
const recoveryByKey = {
  authorization_credential_unavailable: 'recovery_reauthorize', credential_endpoint_unset: 'recovery_reauthorize',
  codex_lock: 'lock_retry', authorization_endpoint_conflict: 'conflict_retry', identity_conflict: 'conflict_retry',
  tty_required: 'retry_setup', tty_confirmation_required: 'confirmation_retry', node_windows: 'retry_setup',
};

const installerVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export function supportedNode(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 16);
}

// readline owns raw mode while active; every exit closes it and restores the TTY.
// Suppress ALL readline writes for a secret, including pasted text and redraws.
export async function ask(question, { secret = false, input = process.stdin, output = process.stdout, signal, eof } = {}) {
  const visible = output;
  const hidden = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input, output: secret ? hidden : output, terminal: Boolean(input.isTTY) });
  if (secret) visible.write(question);
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (code = 1) => {
        if (settled) return;
        settled = true;
        reject(new SetupError('input_cancelled', code));
      };
      rl.once('SIGINT', () => { fail(130); rl.close(); });
      rl.once('close', () => {
        if (eof === undefined) return fail();
        // EOF can follow a complete answer in the same input chunk.
        queueMicrotask(() => {
          if (settled) return;
          settled = true;
          resolve(eof);
        });
      });
      rl.question(secret ? '' : question, { signal }).then(value => { settled = true; resolve(value); }, () => fail());
    });
  } finally {
    rl.close();
    if (secret) visible.write('\n');
  }
}

function execute(command, args, { input, timeout = 120000, discard = false, signal, env, start = spawn } = {}) {
  return new Promise(resolve => {
    const child = start(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    let stdout = '', stderr = '', error;
    const terminate = () => { child.kill(); setTimeout(() => child.kill('SIGKILL'), 1000).unref(); };
    const abort = () => { error = new AuthError('interrupted'); terminate(); };
    const timer = setTimeout(() => { error = new Error('timeout'); terminate(); }, timeout);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const collect = target => chunk => {
      if (discard) return;
      if (target === 'stdout') stdout += chunk.toString('utf8');
      else stderr += chunk.toString('utf8');
      if (stdout.length + stderr.length > 4 * 1024 * 1024) {
        error = new Error('output_limit'); child.kill();
      }
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.on('error', value => { error = value; });
    child.stdin.on('error', value => { error = value; });
    child.on('close', status => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve({ stdout, stderr, status, error }); });
    child.stdin.end(input, () => { if (Buffer.isBuffer(input)) input.fill(0); input = undefined; });
  });
}

// The local route's Claude runner. Its input is the add-json entry for stdin; dropping it would send an empty stdin.
export const localClaudeRunner = (run, env) => (args, input) => run(args, input, { env: localClientEnvironment(env) });

function runClaude(args, input, options) {
  // Never forward child output: MCP details, configure errors and even plugin
  // lists can contain credentials. Never put a token in argv or the environment.
  return execute('claude', args, { input, start: spawnClient, ...options });
}

function checked(result, args) {
  if (result.error?.code === 130) throw result.error;
  if (result.error || result.status !== 0) {
    const code = Number.isInteger(result.status) && result.status > 0 ? result.status : 1;
    throw new SetupError('command_failed', code, { client: 'claude', args: args.join(' '), code });
  }
  return result.stdout;
}

function json(result, args, isValid) {
  const value = checked(result, args);
  try {
    const parsed = JSON.parse(value);
    if (isValid(parsed)) return parsed;
  } catch { /* Never reproduce invalid output. */ }
  throw new SetupError('claude_state_error', 1, { args: args.join(' ') });
}

async function supports(args, pattern, runCLI = runClaude) {
  const result = await runCLI([...args, '--help']);
  return !result.error && result.status === 0 && pattern.test(result.stdout);
}

function manual(write, t) {
  write(t('claude_manual'));
  write(t('manual_marketplace', { repository }));
  write(t('manual_install', { plugin }));
  configureInstructions(write, t);
}

function configureInstructions(write, t) {
  write(t('create_pat', { url: tokenURL }));
  write(t('manual_configure', { plugin }));
  write(t('configure_options'));
  write(t('configure_menu'));
}

async function oldMCP(runCLI = runClaude) {
  const args = ['mcp', 'get', 'cairn'];
  const result = await runCLI(args);
  if (!result.error && result.status === 0) return true;
  // Absence is a specific CLI refusal, not every non-zero exit (auth/network
  // failures must remain failures). Both forms are used by supported CLI builds.
  if (!result.error && result.status === 1 &&
      /(?:No MCP server named "cairn"\.|No MCP server found with name: cairn(?:\r?\n|$))/u
        .test(`${result.stdout}\n${result.stderr}`)) return false;
  checked(result, args);
  return false;
}

async function configuration(runCLI = runClaude, options) {
  const args = ['plugin', 'configure', plugin, '--json'];
  return json(await runCLI(args, undefined, options), args, value => value &&
    Array.isArray(value.configured) && Array.isArray(value.unconfigured));
}

async function installed(runCLI = runClaude) {
  const args = ['plugin', 'list', '--json'];
  return json(await runCLI(args), args, Array.isArray).filter(value => value.id === plugin);
}

async function marketplaces(runCLI = runClaude) {
  const args = ['plugin', 'marketplace', 'list', '--json'];
  return json(await runCLI(args), args, Array.isArray);
}

export function browserCommand(url, platform = process.platform, wsl = /microsoft/iu.test(release())) {
  return platform === 'darwin' ? ['open', [url]] :
    platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] :
    wsl ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
}

async function openBrowser(write, url, signal, t = translator(detectLanguage())) {
  const command = browserCommand(url);
  const result = await execute(command[0], command[1], { discard: true, timeout: 10000, signal });
  if (result.error || result.status !== 0) write(t('open_manually', { url }));
}

export function main(argv, options) {
  const run = () => runSetup(argv, options);
  return argv.includes('setup') || argv.includes('status') ? withClientChecks(run) : run();
}

async function runSetup(argv, {
  write = line => screen(`${line}\n`, writeSync), prompt = ask,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  browse = openBrowser, nodeVersion = process.versions.node, authOptions = {},
  env = process.env, locale = Intl.DateTimeFormat().resolvedOptions().locale,
  coordinated = false, pairingConsent, claudeDeclined, inspectCodex, identityPlan, endpointChoice,
  forceReauthorize = false, expectedCodex, hostsStopped, progress = {}, disableLocalMode = false, platform = process.platform,
  localInstallerVersion = installerVersion, localFreshRoute, inspection, clientEnvironment, toolsOnly = false,
} = {}) {
  const rawWrite = write;
  const rawPrompt = prompt;
  prompt = (question, options) => rawPrompt(wrapLine(String(question)).join("\n"), options);
  write = terminalWriter(rawWrite);
  let t = translator(detectLanguage(env, locale));
  let verbose = false, localDetection, localStatusCode = 0;
  const launchBrowser = (write, url, signal) => browse(write, url, signal, t);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  const signal = controller.signal;
  const run = (args, input, options) => runClaude(args, input, { signal, env: clientEnvironment, ...options });
  const now = authOptions.now ?? (() => performance.now());
  // The plugin's option names, from the configuration read before a save.
  let pluginOptions;
  const optionNames = config => [...config.configured, ...config.unconfigured];
  const save = async (values, timeout) => {
    const args = ['plugin', 'configure', plugin, '--values-stdin'];
    const deadline = now() + (timeout ?? 120000);
    pluginOptions ??= optionNames(await configuration(run, { timeout }));
    // Running setup is the user's explicit choice of automatic memory, which
    // the plugin otherwise leaves off. A plugin before 0.3.13 has no such
    // option and refuses the whole save if it is sent, token included.
    // Claude Code takes option values only as strings.
    let input = Buffer.from(JSON.stringify(pluginOptions.includes('automatic_memory') ?
      { ...values, automatic_memory: "true" } : values));
    values.api_token = undefined;
    try {
      checked(await run(args, input, { timeout, discard: true }), args);
      progress.claudeConfigured = true;
      const saved = await configuration(run, { timeout: Math.max(1, deadline - now()) });
      if (!['api_endpoint', 'api_token'].every(key => saved.configured.includes(key))) {
        throw new SetupError('configuration_incomplete');
      }
    } finally { input.fill(0); input = undefined; }
  };
  try {
    const options = parseOptions(argv);
    if (options.lang) t = translator(options.lang);
    const endpointOverride = options.endpoint;
    verbose = options.verbose;
    const translate = t;
    if (forceReauthorize && !options.argv.includes('--reauthorize')) options.argv.push('--reauthorize');
    const selection = parseClient(options.argv, SetupError);
    if (!coordinated && options.handoff) progress.wantsHandoff = true;
    if (['setup', 'status'].includes(selection.argv[0])) {
      clientEnvironment = localClientEnvironment(clientEnvironment ?? env);
    }
    t = (key, params) => {
      const text = technical.has(key) && !verbose && !options.argv.includes('--dry-run') ? undefined : translate(key, params);
      if (text && selection.argv[0] === 'status' && ['codex_tmpdir', 'codex_managed'].includes(key)) {
        progress.codexEnvironmentCauses ??= new Set();
        progress.codexEnvironmentCauses.add(key);
      }
      return text;
    };
    t.locale = translate.locale;
    const beforeRouting = () => {
      if (options.captureExec !== undefined && selection.client === 'claude') throw new SetupError('invalid_exec_setting', 2);
      if (options.dailyCap !== undefined && selection.client === 'claude') throw new SetupError('cap_option_scope', 2);
      if (!coordinated && ['setup', 'status'].includes(selection.argv[0]))
        write(t(selection.argv[0] === 'status' ? 'status_header' : 'installer_version', { version: installerVersion }));
    };
    // Can Cairn save with this Node? Opening any file tells: one that every Windows has, and one of setup's own.
    if (process.platform === 'win32' && ['setup', 'status'].includes(selection.argv[0])) {
      for (const path of [`${process.env.SystemRoot}\\System32\\cmd.exe`, fileURLToPath(new URL('../package.json', import.meta.url))]) {
        try { await boundedJSON(path, 4 * 1024 * 1024); }
        catch (error) { if (error.key === 'node_windows') throw error; }
      }
    }
    // With sudo, everything goes to root, and the person's own Claude Code and Codex never see it. Some do work as root all day.
    if (!coordinated && selection.argv[0] === 'setup' && !options.argv.includes('--dry-run') && platform !== 'win32' &&
        process.getuid?.() === 0 && ![undefined, '', 'root'].includes(env.SUDO_USER)) {
      write(t('sudo_root', { user: env.SUDO_USER }));
      if (interactive && !/^(?:y|yes)$/iu.test((await prompt(t('sudo_continue'), { signal })).trim())) {
        write(t('sudo_stopped'));
        write.literal(['npx', '@cairn-ink/memory@latest', ...argv.map(word => /^[\w@%+=:,./-]+$/u.test(word) ? word : shellArgument(word))].join(' '));
        return 2;
      }
    }
    let desktopOnly = false;
    if (!coordinated && !disableLocalMode) {
      const runLocalClaude = localClaudeRunner(run, env);
      const routed = await routeLocalMode(options, selection, { write, prompt, interactive, env, t, verbose,
        agreeCardEmbeddings: options.agreeCardEmbeddings,
        runClaude: runLocalClaude, nodeVersion, supportedNode, installerVersion: localInstallerVersion, localFreshRoute, platform, progress, beforeRouting, inspection, signal });
      localDetection = routed.detection; localStatusCode = routed.statusCode ?? 0;
      if (routed.handled) return routed.code;
      desktopOnly = routed.handoffDesktop === true;
    } else beforeRouting();
    let skipCodex = false;
    if (!coordinated && selection.argv[0] === 'setup') {
      for (const client of selection.client ? [selection.client] : ['claude', 'codex']) {
        if (!options.handoff && !availableClient(client)) continue;
        // Hosted setup can still configure Claude when Codex inspection fails.
        const optional = client === 'codex' && !selection.client && !desktopOnly && interactive &&
          !selection.argv.includes('--dry-run') && availableClient('claude');
        const report = optional ? reason => write.literal(t('codex_inspection_skipped', { reason })) : write;
        if (await clientBlocked(client, { env, write: report, t }, { hosted: true, handoff: options.handoff })) {
          if (!optional) return 2;
          skipCodex = true;
        }
      }
    }
    const finishCloud = async code => {
      if (coordinated) return code;
      const selected = selection.client ? [selection.client] : undefined;
      if (selection.argv[0] === 'status') {
        const { showHandoffStatus } = await import('./handoff-install.mjs');
        await showHandoffStatus({ clients: selected ?? ['claude', 'codex'], env, write, t });
      } else if (options.handoff && code === 0) {
        if (options.argv.includes('--dry-run')) { write(t('handoff_dry')); return 0; }
        if (!interactive) throw new SetupError('tty_required', 2);
        const clients = desktopOnly ? progress.handoffClients : selected ?? [...(progress.handoffClients ?? [])];
        // Codex automatic memory has no native Windows runtime. The separate
        // handoff registration does not need the automatic memory daemon.
        if (progress.handoffWindows) clients.push('codex');
        if (!clients.length) return 0;
        try {
          if (progress.differentOwners) throw Object.assign(new Error(), { code: 'handoff_account' });
          const { installHandoff } = await import('./handoff-install.mjs');
          write(t(desktopOnly ? 'handoff_desktop_login' : 'handoff_login'));
          await installHandoff({ clients, env, origin: progress.endpoint ?? endpointOverride ?? DEFAULT_ENDPOINT,
            owner: progress.memoryOwner, locale: t.locale === 'zh-TW' ? 'zh-Hant' : 'en', signal, note: write,
            reauthorize: options.argv.includes('--reauthorize'),
            confirmReuse: async () => /^(?:y|yes)$/iu.test((await prompt(t('handoff_reuse'), { signal })).trim()),
            open: url => options.argv.includes('--no-browser') ? write.literal(url) : launchBrowser(write.literal, url, signal) });
          write(t('handoff_ready', { client: clients.map(c => c === 'claude' ? 'Claude Code' : 'Codex').join(' + ') }));
        } catch (error) {
          write(t(['handoff_account', 'handoff_origin'].includes(error.code) ? 'handoff_account'
            : ['handoff_denied', 'handoff_busy'].includes(error.code) ? error.code : 'handoff_failed'));
          for (const path of error.left ?? []) write(t('handoff_left', { path }));
          return signal.aborted ? 130 : 1;
        }
      }
      return code;
    };
    if (desktopOnly) {
      if (options.argv.includes('--manual-token') || options.captureExec !== undefined || options.dailyCap !== undefined)
        throw new SetupError('handoff_option', 2);
      const { desktopProfiles } = await import('./handoff-install.mjs');
      const clients = await desktopProfiles({ clients: selection.client ? [selection.client] : ['claude', 'codex'], env })
        .catch(() => []);
      if (!clients.length) throw new SetupError('handoff_no_profile', 2);
      progress.endpoint = await selectEndpoint({ endpointOverride, write, t });
      progress.handoffClients = clients;
      const client = clients.map(c => c === 'claude' ? 'Claude Code' : 'Codex').join(' + ');
      write(t('handoff_desktop', { client }));
      if (!options.argv.includes('--dry-run')) {
        if (!interactive) throw new SetupError('tty_required', 2);
        if (!/^(?:y|yes)$/iu.test((await prompt(t('handoff_desktop_confirm'), { signal })).trim())) {
          write(t('clients_declined'));
          return 0;
        }
      }
      return await finishCloud(0);
    }
    if (!coordinated && !selection.client && ['setup', 'status'].includes(selection.argv[0])) {
      return await finishCloud(Math.max(localStatusCode, await setupDetected(selection.argv, { write, prompt, interactive, browse, nodeVersion,
        authOptions, env, locale, t, endpointOverride, dailyCap:options.dailyCap, captureExec:options.captureExec, verbose, progress,
        signal, supportedNode, SetupError, validEndpoint, inspectCodex, inspection, clientEnvironment, platform, skipCodex,
        inspectClaude: async () => (await installed(run)).length ? configuration(run) : undefined,
        runClient: (args, overrides) => main(args, { write, prompt, interactive, browse, nodeVersion,
          authOptions, env, locale, progress, inspection, coordinated: true, clientEnvironment, platform, ...overrides }) })));
    }
    const dispatch = await dispatchClient(options.argv, { write, prompt, interactive, browse: launchBrowser,
      nodeVersion, supportedNode, SetupError, validEndpoint, t, endpointOverride, dailyCap:options.dailyCap,
      captureExec:options.captureExec, verbose, authOptions, signal, pairingConsent,
      identityPlan, endpointChoice, expectedCodex, hostsStopped, coordinated, claudeDeclined, progress, inspection, clientEnvironment, platform, toolsOnly });
    if (dispatch.handled) return await finishCloud(Math.max(localStatusCode, dispatch.code));
    argv = dispatch.argv;
    const [action, ...flags] = argv;
    if (action === '--help' || action === '-h' || action === undefined) {
      write(t('help'));
      return 0;
    }
    if (!['setup', 'status'].includes(action) ||
        flags.some(flag => !['--dry-run', '--no-browser', '--manual-token', '--reauthorize', '--no-clipboard'].includes(flag)) ||
        (action === 'status' && flags.length)) {
      throw new SetupError('unknown_command', 2);
    }
    if (!supportedNode(nodeVersion)) {
      throw new SetupError('node_required');
    }
    if (!coordinated && action === 'setup') {write('');write(t('privacy_both',{privacy:PRIVACY_URL}));}
    const version = await run(['--version']);
    if (version.error?.code === 'ENOENT') {
      throw new SetupError('claude_missing');
    }
    checked(version, ['--version']);
    write(t('claude_available'));

    const canInstall = await supports(['plugin', 'marketplace', 'add'], /Usage: claude plugin marketplace add\b/u, run) &&
      await supports(['plugin', 'install'], /Usage: claude plugin install\b/u, run);
    const canList = await supports(['plugin', 'list'], /--json\b/u, run) &&
      await supports(['plugin', 'marketplace', 'list'], /--json\b/u, run);
    const canConfigure = await supports(['plugin', 'configure'], /--values-stdin\b/u, run) &&
      await supports(['plugin', 'configure'], /--json\b/u, run);

    if (action === 'status') {
      if (!canList) throw new SetupError('claude_list_required');
      write('Claude Code');
      if (verbose) write(t('marketplace_status', { state: (await marketplaces(run)).some(value => value.name === 'cairn-memory') ? t('added') : t('absent') }));
      const entries = await installed(run);
      if (!entries.length) write(t('plugin_absent'));
      for (const entry of entries) {
        if (entry.errors?.length) throw new SetupError('plugin_load_error');
        write(entry.enabled === true ? t('plugin_status', { version: entry.version, state: t('enabled') }) : t('disabled'));
        if (verbose) write(t('option_status', { key: t('scope_label'),
          state: ['user', 'project', 'local', 'managed'].includes(entry.scope) ? t('scope_' + entry.scope) : t('unknown') }));
      }
      if (entries.length && canConfigure) {
        const config = await configuration(run);
        write(t(['api_endpoint','api_token'].every(key=>config.configured.includes(key))?'signin_saved':'signin_missing'));
      } else if (entries.length) write(t('configuration_unavailable'));
      if (await oldMCP(run)) write(t('legacy_present'));
      write(t('claude_status_tip'));
      if (!coordinated) {write('');write(t('status_unverified'));}
      return await finishCloud(localStatusCode);
    }

    if (flags.includes('--dry-run')) {
      write(t('dry_run'));
      write(t(endpointOverride ? 'endpoint_flag' : 'endpoint_default', { endpoint: endpointOverride ?? DEFAULT_ENDPOINT }));
      write(t('dry_checks'));
      write(t('dry_marketplace', { repository }));
      write(t('dry_plugin', { plugin }));
      write(t('dry_authorize'));
      write(canConfigure ? t('dry_configure', { plugin }) :
        t('dry_manual'));
      write(t('dry_remove'));
      write(t('dry_restart'));
      if (!canInstall) manual(write, t);
      else if (canList) {
        write(t('marketplace_status', { state: (await marketplaces(run)).some(value => value.name === 'cairn-memory') ? t('added') : t('absent') }));
        write(t('plugin_presence', { state: (await installed(run)).length ? t('installed') : t('absent') }));
      }
      write(t('dry_legacy'));
      return await finishCloud(0);
    }
    if (!interactive) throw new SetupError('tty_required', 2);
    if (!canInstall) {
      write(t('claude_manual_required'));
      manual(write, t);
      return 1;
    }
    if (!canList || !canConfigure) {
      manual(write, t);
      throw new SetupError('claude_capabilities_required');
    }
    const marketplaceExists = (await marketplaces(run)).some(value => value.name === 'cairn-memory');
    const previous = await installed(run);
    const updateScopes = [...new Set(previous.map(entry => entry.scope))].filter(scope => ['user', 'project', 'local'].includes(scope));
    if (marketplaceExists && !await supports(['plugin', 'marketplace', 'update'], /Usage: claude plugin marketplace update\b/u, run)) {
      throw new SetupError('marketplace_update_required');
    }
    if (updateScopes.length && !await supports(['plugin', 'update'], /Usage: claude plugin update\b/u, run)) {
      throw new SetupError('plugin_update_required');
    }
    const existingMCP = await oldMCP(run);
    const removeLegacy = existingMCP && interactive && /^(?:y|yes)$/iu.test((await prompt(t('legacy_prompt'))).trim());
    const marketplaceArgs = marketplaceExists ? ['plugin', 'marketplace', 'update', 'cairn-memory'] :
      ['plugin', 'marketplace', 'add', repository];
    checked(await run(marketplaceArgs), marketplaceArgs);
    progress.claudePluginInstalled = true;
    write(t('marketplace_ready'));
    const userInstalled = previous.some(entry => entry.scope === 'user');
    for (const scope of updateScopes) {
      const updateArgs = ['plugin', 'update', plugin, '--scope', scope];
      checked(await run(updateArgs), updateArgs);
    }
    if (!userInstalled) {
      const installArgs = ['plugin', 'install', plugin, '--scope', 'user'];
      checked(await run(installArgs), installArgs);
    }
    const entries = await installed(run);
    if (!entries.some(entry => entry.scope === 'user') || entries.some(entry => entry.errors?.length)) {
      throw new SetupError('plugin_unconfirmed');
    }
    for (const entry of entries) {
      const version = typeof entry.version === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(entry.version) ? entry.version : null;
      if (!version) throw new SetupError('plugin_version_unconfirmed');
      const oldVersion = previous.find(value => value.scope === entry.scope)?.version;
      write(t(!oldVersion ? 'plugin_version' : oldVersion === version ? 'plugin_current' : 'plugin_updated', { version }));
    }
    if (!entries.every(entry => entry.enabled === true)) {
      write(t('plugin_disabled'));
      progress.claudeDisabled = true;
      return 0;
    }
    const config = await configuration(run);
    pluginOptions = optionNames(config);
    let ready = ['api_endpoint', 'api_token'].every(key => config.configured.includes(key));
    const configuredEndpoint = validEndpoint(config.inputs?.api_endpoint) ? config.inputs.api_endpoint : undefined;
    if (!flags.includes('--reauthorize') && configuredEndpoint && endpointOverride && endpointOverride !== configuredEndpoint) {
      throw new SetupError('endpoint_reauthorize', 2);
    }
    if (ready && !flags.includes('--reauthorize')) {
      if (endpointOverride) throw new SetupError('endpoint_reauthorize', 2);
      if (configuredEndpoint) progress.endpoint = new URL(configuredEndpoint).origin;
      write(t('credential_kept'));
    } else if (!ready && config.configured.includes('api_token') && !flags.includes('--reauthorize')) {
      throw new SetupError('credential_endpoint_unset');
    } else {
      const endpoint = await selectEndpoint({ endpointOverride, existingEndpoint:
        (!flags.includes('--reauthorize') ? configuredEndpoint : undefined) ?? authOptions.authorization?.endpoint, prompt, write, t });
      progress.endpoint = endpoint;
      let manualToken = flags.includes('--manual-token');
      if (!manualToken) {
        const authorization = await browserAuthorize(endpoint, { ...authOptions, write, browse: launchBrowser, t,
          afterAck: token => recordInstallation(endpoint, token, 'claude-code', { ...authOptions, signal, progress, t, write }),
          noBrowser: flags.includes('--no-browser'), noClipboard: flags.includes('--no-clipboard'), prompt, save, signal });
        if (authorization.unsupported) {
          write(t('browser_unsupported'));
          manualToken = true;
        } else {
          const replaced = flags.includes('--reauthorize') &&
            (config.configured.includes('api_token') || authOptions.authorization?.replacesExisting);
          if (!authorization.reported) write(t(replaced ? 'login_replaced' : 'connected_expiry',
            { date: new Date(authorization.expiresAt).toLocaleDateString(t.locale) }));
          if (replaced && !authorization.reported) write(t('credential_replaced',{url:new URL('/settings/tokens',endpoint).href.replace(/^https?:\/\//u,'')}));
        }
      }
      if (manualToken) {
        let token;
        try {
          const url = new URL('/settings/tokens', endpoint).href;
          write(t('create_pat', { url }));
          if (!flags.includes('--no-browser')) await launchBrowser(write, url, signal);
          token = await collectToken({prompt,write,t});
          const checkedCredential = await credentialCheck(endpoint, token, { ...authOptions, signal });
          await save({ api_endpoint: endpoint, api_token: token });
          if (!checkedCredential) write(t('manual_unverified'));
          else write(checkedCredential.expires_at ?
            t('manual_expiry', { date: new Date(checkedCredential.expires_at).toLocaleDateString(t.locale) }) :
            t('manual_no_expiry'));
        } finally { token = undefined; }
      }
      ready = true;
    }

    if (existingMCP && ready && interactive) {
      if (removeLegacy) {
        const args = ['mcp', 'remove', 'cairn'];
        checked(await run(args), args);
        write(t('legacy_removed'));
      } else write(t('legacy_kept'));
    } else if (existingMCP) {
      write(t('legacy_pending'));
      write(t('legacy_remove_command'));
    }
    const { turnOnPluginUpdates } = await import('./plugin-auto-update.mjs');
    const updates = await turnOnPluginUpdates(clientEnvironment ?? env, { platform, signal });
    if (updates) write(t('plugin_updates_' + updates));
    if (!coordinated) {
      write(t('claude_restart'));
      progress.firstMessage = { write, t, since: Date.now() };
    }
    return await finishCloud(0);
  } catch (error) {
    // Unexpected exceptions may embed secret-bearing child data: do not log them.
    if (error.language) t = translator(error.language);
    if (signal.aborted) error = new AuthError('interrupted');
    if (error instanceof SetupError && error.key === 'local_recovery_required') {
      write(t(error.key, { diagnostic: `${error.key} ${installerVersion}` }));
      return Math.max(localStatusCode, error.code);
    }
    const writeError = error.key === 'local_sqlite_upgrade_foreign_fence' ? write.literal : write;
    writeError(error instanceof SetupError ? t(error.key, {...error.params,
      client:error.params.client === 'claude'?'Claude Code':error.params.client === 'codex'?'Codex':error.params.client}) : t('setup_failed'));
    // This message ends by introducing its command, so the command comes next, before any progress lines.
    if (error.key === 'local_sqlite_upgrade_store_newer') write.literal('npx @cairn-ink/memory@latest setup --local');
    if (progress.localOperation || (error instanceof SetupError && (/^(?:local_|claude_mcp_|codex_mcp_|lock_retry$)/u.test(error.key) || error.params.local))) {
      const params = error.params ?? {};
      for (const stage of ['local_engine', 'local_claude', 'local_codex']) if (progress[stage]) write(t('progress_' + stage));
      if (error.key === 'codex_lock') write(t('lock_retry'));
      if (params.path) write.literal(shellArgument(params.path));
      if (['local_lock_stale', 'codex_lock_stale', 'codex_lock_empty'].includes(error.key)) write.literal('rm -- ' + shellArgument(params.path));
      if (error.key === 'local_legacy_recovery_required') write.literal('npx @cairn-ink/memory uninstall --local --purge-config');
      if (error.key === 'local_operation_pending') write.literal('npx @cairn-ink/memory uninstall --local');
      if (error.key === 'local_cutover_pending') write.literal('npx @cairn-ink/memory local-cutover --confirm');
      if (error.key === 'local_cutover_interrupted') write.literal('npx @cairn-ink/memory setup --local');
      if (['local_cutover_pending', 'local_cutover_interrupted'].includes(error.key)) write.literal('npx @cairn-ink/memory local-cutover --abort');
      const recoveryOnly = ['local_saving_busy', 'local_capture_use_setup', 'local_capture_legacy_off', 'local_capture_after_upgrade',
        'local_lock_stale', 'lock_retry', 'codex_lock', 'codex_lock_stale', 'codex_lock_empty', 'local_legacy_recovery_required', 'local_operation_pending', 'local_cutover_pending', 'local_cutover_interrupted', 'local_root_invalid', 'local_option_invalid', 'local_sqlite_upgrade_foreign_fence', 'local_sqlite_upgrade_store_newer'];
      // The pending cutover messages already give the recovery commands.
      if (progress.localAction === 'uninstall' && !['local_cutover_pending', 'local_cutover_interrupted'].includes(error.key)) {
        if (!progress.localCutover) write(t('local_data_kept'));
        write.literal(progress.localUninstallCommand);
      } else if (error.code === 130 && progress.localAction === 'repair') {
        // A shorter command could connect another tool or turn its saving on.
        write(t('local_setup_repeat'));
      } else if (/mcp_/u.test(error.key ?? '') || (progress.localOperation && !recoveryOnly.includes(error.key))) {
        if (argv.includes('--no-capture')) write(t('local_setup_repeat'));
        else writeLocalResume(write, t);
      }
      if (verbose && /^local_engine_/u.test(error.key ?? '')) {
        write(t('phase_details', { phase: 'local engine', code: params.exitCode ?? params.spawnError ?? 'unknown' }));
        for (const stream of ['stdout', 'stderr']) if (params[stream]) write.literal(params[stream].trimEnd());
      }
      return Math.max(localStatusCode, error instanceof SetupError ? error.code : 1);
    }
    if (!error.presented) {
      const changes = ['runtime','credential','config','install','hooks'].filter(key=>progress[key]).map(key=>t('progress_'+key));
      if (changes.length) write(t('progress_codex', { changes: changes.join(t('list_joiner')) }));
      if (progress.claudeConfigured) write(t(progress.codexSelected?'progress_claude_configured':'progress_claude_only'));
      else if (progress.claudePluginInstalled) write(t('progress_claude_plugin'));
      else if (!changes.length) write(t('nothing_changed'));
      const recovery = (Object.hasOwn(recoveryByKind, error.kind) ? recoveryByKind[error.kind] : undefined) ??
        (Object.hasOwn(recoveryByKey, error.key) ? recoveryByKey[error.key] : 'error_details');
      write(t(recovery, { ...error.params,
        url: new URL('/settings/tokens', authOptions.authorization?.endpoint ?? progress.endpoint ?? DEFAULT_ENDPOINT).href }));
      if (recovery === 'lock_retry') write.literal(error.params.path);
      if (verbose && error.params?.phase) write(t('phase_details',error.params));
      if (verbose && error.key==='command_failed') write(t('command_details',error.params));
    }
    return Math.max(localStatusCode, error instanceof SetupError ? error.code : 1);
  } finally {
    if (localDetection) {
      try { await localStatus(localDetection, { write, t, env, platform, verbose, emittedEnvironmentCauses: progress.codexEnvironmentCauses }); }
      catch { write(t('local_status_unverified')); }
    }
    if (progress.savingOff) write(t('local_saving_setup_failed'));
    process.off('SIGINT', interrupt);
  }
}
