import { clientBlocked } from './client-permissions.mjs';
import { constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readFile, lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { availableClient, codexHome, withCodexInspectionEnvironment, codexEnvironmentCause, snapshot } from './codex.mjs';
import { installEngine, engineIdFor, engineBaseId } from './local-engine.mjs';
import { localRoot, requestedRoot, canonicalPath, boundedJSON, readDescriptor, writeDescriptor, withLocalLock, interruptedPurgeLock,
  engineIdPattern, executableFor, newDescriptor, beginOperation, recordClient, publishedReferences, deletionPath, inside, ownedDirectory, ownedLocalTree, executableNode, localFilesystemError, legacyProvenanceFile } from './local-descriptor.mjs';
import { readClaudeServers, registerClaude, detachClaude } from './local-claude.mjs';
import { registerCodex, detachCodex, checkCodexLock, codexCapabilities, inspectLocalCodexServers } from './local-codex.mjs';
import { isLegacyCutoverInstaller } from './local-cutover-eligibility.mjs';
import { checkLauncher, removeLauncher } from './local-launcher.mjs';
import { cutoverId } from './local-cutover-journal.mjs';
import { confirmedInstallation, finishPurge, keptPaths, overlapsKept, prepareActivePurge, readPurge, recordLegacyPurge, showKept } from './local-purge.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';
import { shellArgument } from './output.mjs';
import { configureCapture, checkChoices, rememberChoices, mayEnable, captureReady, captureStatus, captureSettings, retainedCapture, clientConfigDirectory,
  finishCaptureSetup, engineOperatorEnvironment, codexCaptureNeedsQualification, captureNotInstalled } from './local-capture.mjs';
import { SetupError } from './errors.mjs';
import { rawLocal, validateRawOptions } from './local-raw.mjs';
import setupPackage from '../package.json' with { type: 'json' };

const clientNames = ['claude', 'codex'];
const controls = ['disable', 'pause', 'resume', 'prompt-recall-on', 'prompt-recall-off', 'config'];
const yes = value => /^(?:y|yes)$/iu.test(value.trim());
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const readEntries = path => readdir(path, { withFileTypes: true }).catch(() => []);
const retryAsCutover = Symbol('retryAsCutover');

async function canWithdraw(root, descriptor, { underLock = false } = {}) {
  if (!descriptor?.migration?.cutover) return false;
  try {
    if (!underLock && await exists(join(root, '.setup.lock')) && !await interruptedPurgeLock(root)) return false;
    await ownedLocalTree(root);
  }
  catch { return false; }
  const { canWithdrawProviderConsent } = await import('./local-cutover-release.mjs');
  return canWithdrawProviderConsent(root, descriptor);
}

async function retainedCutover(root, includeAttemptsWithEngine = false, kept = []) {
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return false;
  const entries = await readEntries(root);
  const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  const attempts = entries.filter(({ name }) => name.startsWith('.cutover-') && cutoverId(name.slice(9)));
  if (includeAttemptsWithEngine && directories.some(name => name.startsWith('.retained-capture-'))) return true;
  if (includeAttemptsWithEngine && attempts.length && entries.some(entry => entry.name === 'engine')) return true;
  // A damaged attempt or unreadable activation receipt may still belong to an active store.
  for (const attempt of attempts) {
    if (!attempt.isDirectory() || await exists(join(root, attempt.name, 'activation.json')).catch(() => true)) return true;
  }
  if (directories.includes('data')) {
    const stores = await readEntries(join(root, 'data'));
    if (stores.some(({ name }) => !kept.includes(join(root, 'data', name)) && cutoverId(/^cairn-capture-[a-f0-9]{64}-([a-f0-9-]{36})\.sqlite(?:-(?:wal|shm|journal))?$/u.exec(name)?.[1]))) return true;
  }
  if (directories.includes('engine') && directories.includes('capture')) {
    for (const entry of await readEntries(join(root, 'capture'))) {
      if (!entry.isDirectory() || !clientNames.includes(entry.name)) continue;
      const generations = await readEntries(join(root, 'capture', entry.name));
      if (generations.some(entry => entry.isDirectory() && entry.name.startsWith('core-') && cutoverId(entry.name.slice(5)))) return true;
    }
  }
  return false;
}

async function lostActivation(root, descriptor) {
  const { cutover } = descriptor.migration;
  const { readActivation, legacySourceRetained } = await import('./local-cutover-retirement.mjs');
  try {
    const receipt = await readActivation(join(root, '.cutover-' + cutover.id), cutover);
    return receipt ? receipt.phase === 'active' : !cutover.aborting && !legacySourceRetained(cutover);
  } catch { return true; }
}

// Published v1 installers validate an exact set of descriptor keys.
async function hasDeferredCutover(root, descriptor) {
  try {
    const provenance = await boundedJSON(join(root, legacyProvenanceFile), 65536, { privateFile: true });
    return isLegacyCutoverInstaller(provenance?.installerVersion) && provenance.createdAt === descriptor.createdAt &&
      provenance.ownerId === descriptor.ownerId && provenance.databasePath === descriptor.database.path;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw localFilesystemError(error);
  }
}
// The refusal for a v2 or changed descriptor seen under the lock: the pending or
// interrupted cutover message when one applies, otherwise recovery with the
// installation path, as the v1-only reread reported it.
async function pendingRefusal(root, current) {
  if (current?.migration?.cutover) {
    const { pendingCutover } = await import('./local-cutover-command.mjs');
    const key = await pendingCutover(root, current);
    if (key) return new SetupError(key, 2);
  }
  return new SetupError('local_recovery_required', 2, { path: join(root, 'installation.json') });
}
async function absentCutoverStore(path) {
  try {
    if (resolve(path) !== path || await exists(path) || /^\.cairn-(?:cutover|retired)-/u.test(basename(path))) return false;
    let missing = path;
    let parent = dirname(missing);
    while (!await exists(parent)) {
      missing = parent;
      parent = dirname(missing);
    }
    if (missing !== path) {
      // The legacy engine creates missing directories on its first store open.
      // A missing first component also rules out the store and its companions.
      // A store ancestor is outside the client directory permission exception.
      const { absolute } = await cutoverImport('request');
      async function storeAncestor() {
        if (!absolute(parent) || await canonicalPath(parent) !== parent) return;
        const info = await lstat(parent);
        if (info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid() && !(info.mode & 0o022)) return info;
      }
      const before = await storeAncestor();
      if (!before || await exists(missing)) return false;
      const after = await storeAncestor();
      return !!after && before.dev === after.dev && before.ino === after.ino && !await exists(missing);
    }
    const { privateLocation } = await cutoverImport('paths');
    const location = privateLocation(path);
    if (location.path !== path) return false;
    for (const suffix of ['-journal', '-wal', '-shm']) if (await exists(path + suffix)) return false;
    location.check();
    return !await exists(path);
  } catch { return false; }
}
const recorded = (descriptor, client) => Boolean(descriptor?.clients[client] ||
  (descriptor?.operation?.checkpoints[client] && descriptor.operation.checkpoints[client].state !== 'detached'));
export function modeUnion(states, pending = false) {
  if (states.some(state => state.unknown)) return 'unknown';
  const cloud = states.some(state => state.cloud), local = pending || states.some(state => state.local);
  return cloud && local ? 'mixed' : cloud ? 'cloud' : local ? 'local' : 'none';
}
export async function detectLocalMode({ env = process.env, runClaude, inspection }) {
  let root, descriptor = null, descriptorError;
  try {
    root = await localRoot(env);
    descriptor = await readDescriptor(root, { allowV2: true });
    if (descriptor?.version === 'cairn-local-installation-v2' && !descriptor.migration?.cutover) {
      throw new SetupError('local_recovery_required', 2, { path: join(root, 'installation.json') });
    }
  }
  catch (error) { root = requestedRoot(env); descriptorError = error; }
  const destinations = { claude: await canonicalPath(env.HOME || homedir()),
    codex: join(await canonicalPath(codexHome(env)), 'config.toml') };
  const states = {};
  for (const client of clientNames) {
    const state = states[client] = { available: availableClient(client), cloud: false, local: recorded(descriptor, client),
      unknown: false, localUnknown: false, probe: '', scopes: [], entry: null };
    if (client === 'codex') {
      try { state.cloud = await exists(join(codexHome(env), 'cairn/installation.json')); }
      catch { state.unknown = true; state.probe = 'cairn/installation.json'; }
    }
    const destination = descriptor?.operation?.checkpoints[client]?.destination ??
      (client === 'claude' ? descriptor?.clients.claude?.home : descriptor?.clients.codex?.configPath);
    if (destination && destination !== destinations[client]) {
      state.unknown = state.localUnknown = true; state.probe = 'destination';
      state.changedHome = { previous: destination, current: destinations[client] };
    }
    if (!state.available) {
      if (recorded(descriptor, client)) { state.unknown = state.localUnknown = true; state.probe = 'CLI'; }
      continue;
    }
    if (client === 'claude') {
      try {
        const entries = await readClaudeServers(destinations.claude);
        state.legacy = Object.hasOwn(entries, 'cairn'); state.cloud = state.legacy;
        state.entry = entries['cairn-local'] ?? null;
        state.local ||= Object.hasOwn(entries, 'cairn-local');
      } catch { state.unknown = state.localUnknown = true; state.probe = '~/.claude.json'; }
      const result = await runClaude(['plugin', 'list', '--json']);
      try {
        if (result.error || result.status !== 0) throw new Error('probe');
        const entries = JSON.parse(result.stdout);
        if (!Array.isArray(entries)) throw new Error('probe');
        // No child JSON, credential field, or malformed excerpt is retained.
        state.scopes = [...new Set(entries.filter(entry => entry?.id === 'cairn-memory@cairn-memory')
          .map(entry => entry.scope).filter(scope => ['user', 'local', 'project', 'managed'].includes(scope)))];
        state.cloud ||= entries.some(entry => entry?.id === 'cairn-memory@cairn-memory');
      } catch {
        const absent = !result.error && result.status === 1 && /^No plugins installed\.?$/u.test((result.stdout + '\n' + result.stderr).trim());
        if (!absent) { state.unknown = true; if (!state.probe) state.probe = 'plugin list'; }
      }
    } else {
      try {
        const entries = await inspectLocalCodexServers({ ...inspection, home: codexHome(env), env });
        state.cloud ||= entries.some(entry => entry.name === 'cairn' && entry.type === 'streamable_http');
        state.entry = entries.find(entry => entry.name === 'cairn-local' && entry.type === 'stdio') ?? null;
        state.local ||= Boolean(state.entry);
      } catch (error) {
        state.unknown = state.localUnknown = true;
        state.environmentCause = codexEnvironmentCause(error);
        state.probe ||= state.environmentCause ? environmentProbe(state.environmentCause) : 'mcp list --json';
      }
    }
  }
  const orphanEngine = !descriptor && !descriptorError && await exists(join(root, 'engine'));
  const retainedStore = (!descriptor || descriptorError) && await retainedCutover(root, true);
  return { root, descriptor, descriptorError, orphanEngine, retainedStore, states, destinations,
    union: modeUnion(Object.values(states), descriptor?.operation?.kind === 'setup') };
}
const environmentProbe = cause => cause === 'codex_tmpdir' ? 'TMPDIR' : '/etc/codex';
const command = (write, line) => write.literal(line);
const recoveryText = (key, t) => t('local_recovery_required', { diagnostic: `${key} ${setupPackage.version}` });
export function writeLocalResume(write, t, key = 'recovery_local_setup') {
  write(t(key)); write.literal('npx @cairn-ink/memory setup --local');
}
function detachCommands(detection, write) {
  if (detection.states.codex.cloud) {
    command(write, 'npx @cairn-ink/memory uninstall --client codex'); command(write, 'codex mcp remove cairn');
  }
  if (detection.states.claude.cloud) {
    for (const scope of detection.states.claude.scopes) command(write,
      'claude plugin uninstall cairn-memory@cairn-memory --scope ' + shellArgument(scope));
    if (detection.states.claude.legacy) command(write, 'claude mcp remove --scope user cairn');
  }
}
function refusal(key, detection, { write, t }, params = {}) {
  if (key === 'local_recovery_required' && detection.descriptor?.version === 'cairn-local-installation-v2' ||
      detection.retainedStore && ['local_recovery_required', 'local_orphan', 'local_root_invalid'].includes(key)) {
    if (detection.descriptorError && !detection.retainedStore) write(t('local_record_unreadable'));
    write(recoveryText(key, t));
    return { handled: true, code: 2 };
  }
  if (key === 'local_recovery_required') key = 'local_legacy_recovery_required';
  write(t(key, { ...params, client: params.client === 'claude' ? 'Claude Code' : params.client === 'codex' ? 'Codex' : params.client }));
  if (['mode_conflict_cloud', 'mode_mixed'].includes(key)) {
    detachCommands(detection, write); command(write, 'npx @cairn-ink/memory setup --local');
  }
  if (['mode_conflict_local', 'mode_mixed', 'local_orphan'].includes(key)) {
    command(write, 'npx @cairn-ink/memory uninstall --local');
    if (key !== 'local_orphan') command(write, 'npx @cairn-ink/memory setup --cloud');
  }
  if (key === 'local_legacy_recovery_required' || key === 'local_root_invalid') {
    command(write, shellArgument(join(detection.root, 'installation.json')));
    command(write, 'npx @cairn-ink/memory uninstall --local --purge-config');
  }
  if (key === 'local_reattach_resume') command(write, 'npx @cairn-ink/memory@latest setup --local');
  if (key === 'mode_required') {
    command(write, 'npx @cairn-ink/memory setup --local'); command(write, 'npx @cairn-ink/memory setup --cloud');
  }
  if (key === 'local_cutover_pending') command(write, 'npx @cairn-ink/memory local-cutover --confirm');
  if (key === 'local_cutover_interrupted') command(write, 'npx @cairn-ink/memory setup --local');
  if (['local_cutover_pending', 'local_cutover_interrupted'].includes(key)) command(write, 'npx @cairn-ink/memory local-cutover --abort');
  if (key === 'local_client_home_changed') {
    command(write, shellArgument(params.previous)); command(write, shellArgument(params.current));
    command(write, `${params.client === 'claude' ? 'HOME' : 'CODEX_HOME'}=${shellArgument(params.client === 'claude' ? params.previous : dirname(params.previous))} npx @cairn-ink/memory ${params.action ?? 'setup'} --local`);
  }
  if (key === 'mode_unknown' && params.environmentCause) write(t(params.environmentCause));
  if (key === 'local_operation_pending') command(write, 'npx @cairn-ink/memory uninstall --local');
  return { handled: true, code: 2 };
}
function validateLocalOptions(options, selection, descriptor) {
  if (options.endpoint || options.dailyCap !== undefined || options.captureExec !== undefined ||
      selection.argv.some(arg => ['--reauthorize', '--manual-token', '--no-browser', '--no-clipboard'].includes(arg)) ||
      (descriptor && (options.owner !== undefined || options.db !== undefined ||
        (options.project !== undefined && descriptor.state !== 'uninstalled')))) throw new SetupError('local_option_invalid', 2);
}
export async function routeLocalMode(options, selection, context) {
  try { return await routeLocalCommand(options, selection, context); }
  catch (error) {
    // Generic setup recovery recommends a plain rerun. Keep the requested
    // capture flag on engine retries and the existing manual step on MCP errors.
    if (options.capture && error instanceof SetupError) {
      if (['local_engine_install_failed', 'local_engine_verification_failed'].includes(error.key)) {
        context.write(context.t('local_capture_engine_retry'));
        return { handled: true, code: error.code };
      }
      if (/^(claude|codex)_mcp_/u.test(error.key)) {
        context.write(context.t(error.key, error.params));
        return { handled: true, code: error.code };
      }
    }
    if (error.key !== 'local_recovery_required' || context.progress?.localCutover) throw error;
    const root = requestedRoot(context.env);
    if (await retainedCutover(root)) throw error;
    // The installation can change while a command waits for the lock.
    const current = await readDescriptor(root, { allowV2: true }).catch(() => null);
    if (current?.version === 'cairn-local-installation-v2') throw error;
    throw new SetupError('local_legacy_recovery_required', error.code, error.params);
  }
}

async function bundledEngine(installerVersion) {
  let bytes, manifest;
  try {
    bytes = await readFile(new URL('../runtime/engine/manifest.json', import.meta.url));
    manifest = JSON.parse(bytes);
    if (typeof manifest?.package?.name !== 'string' || typeof manifest?.package?.version !== 'string') throw new Error('manifest');
  } catch { throw new SetupError('engine_bundle_invalid'); }
  return { id: engineIdFor(installerVersion, bytes), manifest };
}

async function routeLocalCommand(options, selection, context) {
  const [action, ...flags] = selection.argv;
  // The cutover command also renders recovery keys from its own catch block.
  const translate = context.t;
  const tWithDiagnostic = (key, params) => translate(key, key === 'local_recovery_required' && !params?.diagnostic
    ? { diagnostic: `${key} ${setupPackage.version}` } : params);
  tWithDiagnostic.locale = translate.locale;
  context = { ...context, t: tWithDiagnostic, bundledEngine: () => bundledEngine(context.installerVersion) };
  if (action === 'local-cutover') {
    if (selection.client || flags.length !== 1 || !['--activate', '--confirm', '--abort'].includes(flags[0])) {
      throw new SetupError('unknown_command', 2);
    }
    if (!context.supportedNode(context.nodeVersion)) throw new SetupError('node_required');
    const { cutoverActions, runInstalledCutover } = await import('./local-cutover-command.mjs');
    return { handled: true, code: await runInstalledCutover(cutoverActions[flags[0]], context) };
  }
  if (action === 'daemon') {
    context.beforeRouting?.();
    if (!options.local || selection.client || flags.length !== 1 || !['status', 'stop'].includes(flags[0]))
      throw new SetupError('unknown_command', 2);
    if (!context.supportedNode(context.nodeVersion)) throw new SetupError('node_required');
    return { handled: true, code: await daemonLocal(flags[0], context) };
  }
  if (!['raw', 'setup', 'status', 'uninstall', ...controls].includes(action)) { context.beforeRouting?.(); return { handled: false }; }
  if (action === 'raw') validateRawOptions(options, selection);
  else if (flags.some(flag => !['--dry-run', '--no-browser', '--no-clipboard', '--manual-token', '--reauthorize'].includes(flag)) ||
      (action !== 'setup' && flags.length)) { context.beforeRouting?.(); throw new SetupError('unknown_command', 2); }
  if (!context.supportedNode(context.nodeVersion)) { context.beforeRouting?.(); throw new SetupError('node_required'); }
  const { write, t } = context;
  if (options.withdrawCardEmbeddings) {
    const { withdrawProviderConsent } = await import('./local-cutover-release.mjs');
    return { handled: true, code: await withdrawProviderConsent(await localRoot(context.env), context) };
  }
  if (options.capture) {
    if (flags.includes('--dry-run')) {
      write(t('local_capture_preview'));
      return { handled: true, code: 2 };
    }
    context = { ...context, requireActiveCapture: true };
  }
  const setup = action === 'setup' && !flags.includes('--dry-run') && !options.cloud;
  const request = setup && options.noCapture || action === 'config' && options.localCapture === false;
  if (request || setup || options.localCapture === true) {
    let root, before;
    try {
      root = await localRoot(context.env, { create: !!request });
      before = await readDescriptor(root, { allowV2: true });
    } catch (error) {
      if (request) throw error;
      // The ordinary refusal names the damaged file and the way out.
      return continueLocal(options, selection, { ...context, unreadable: error });
    }
    // The same for a record that lost its upgrade: no command can use it.
    if (before?.version === 'cairn-local-installation-v2' && !before.migration?.cutover) return continueLocal(options, selection, context);
    const scope = selection.client;
    const { turnOffCapture, checkTurnOff } = await import('./local-cutover-capture-repair.mjs');
    if (options.capture || options.localCapture) Object.assign(context, { choices: await rememberChoices(root), unscoped: !scope });
    if (request || setup) {
      const skip = options.capture && !(await readDescriptor(root, { allowV2: true }))?.migration
        ? (scope ? [scope] : clientNames) : [];
      const code = await turnOffCapture(root, context, { request, setup, scope, options, skip, upgrading: !!before?.migration });
      if (code) return { handled: true, code };
      if (request) {
        let result;
        try {
          result = setup ? await continueLocal(options, selection, context) : { handled: true, code: 0 };
        } finally {
          const failed = await checkTurnOff(root, scope, context);
          if (failed) return { handled: true, code: failed };
          if (setup && !result) context.progress.savingOff = true;
          if (setup && result?.code) write(t('local_saving_setup_failed'));
        }
        return result;
      }
    }
  }
  return continueLocal(options, selection, context);
}

async function continueLocal(options, selection, context) {
  const [action, ...flags] = selection.argv;
  const { write, t, interactive, prompt } = context;
  const detection = await detectLocalMode(context);
  if (context.unreadable && !detection.descriptorError) throw context.unreadable;
  const { states, descriptor, union } = detection;
  context.registered = { ...descriptor?.clients };
  if (context.progress && (descriptor?.version === 'cairn-local-installation-v2' || detection.retainedStore)) {
    context.progress.localCutover = true;
  }
  if (action === 'setup' && (options.local || union === 'local' ||
      (!options.cloud && (descriptor?.migration?.cutover || detection.descriptorError))))
    validateLocalOptions(options, selection, descriptor);
  context.beforeRouting?.();
  if (action === 'setup' && !detection.descriptorError &&
      (options.local || union === 'unknown' || (!options.cloud && union !== 'cloud'))) {
    // A tool that setup will ask about is checked once the person has chosen it.
    const known = clientNames.filter(client => states[client].available && (selection.client ? selection.client === client :
      !interactive || flags.includes('--dry-run') || recorded(descriptor, client)));
    const asLocal = options.local || union === 'local';
    if (await clientsBlocked(known, options, detection, context, asLocal)) return { handled: true, code: 2 };
    if (asLocal) detection.checked = known;
  }
  const previewError = action === 'setup' && detection.descriptorError && flags.includes('--dry-run');
  if (!detection.descriptorError && (action === 'setup' || action === 'status' || action === 'uninstall' && options.local)) {
    const { root } = detection;
    const detach = !!descriptor && action === 'uninstall' && !options.purgeConfig;
    const record = await readPurge(root, { clean: !descriptor, detach }).catch(() => false);
    if (record === false || record && !descriptor && Object.values(states).some(state => state.entry)) {
      return refusal('local_purge_changed', detection, context, { diagnostic: `local_recovery_required ${setupPackage.version}` });
    }
    if (record?.pending) {
      if (action === 'uninstall' && options.purgeConfig) {
        if (!options.yes && (!interactive || !yes(await prompt(t('local_uninstall_confirm'))))) return { handled: true, code: 2 };
        return { handled: true, code: await withLocalLock(root, () => finishPurge(root, record, context), { purge: true }) };
      }
      write(t('local_purge_interrupted'));
      write.literal('npx @cairn-ink/memory uninstall --local --yes --purge-config');
      return { handled: true, code: 2 };
    }
    if (descriptor?.state === 'uninstalling' && await interruptedPurgeLock(root) && !options.purgeConfig) {
      write(t('local_purge_detaching'));
      write.literal('npx @cairn-ink/memory uninstall --local --yes --purge-config');
      return { handled: true, code: 2 };
    }
    if (record && !descriptor) {
      detection.retainedStore = detection.orphanEngine = false;
      if (action !== 'setup') {
        write(t('local_purged'));
        showKept(record, context);
        return { handled: true, code: 0 };
      }
      detection.purged = record;
    }
  }
  if (detection.retainedStore && !previewError && (['setup', 'status'].includes(action) || action === 'uninstall' && options.local)) {
    return refusal(detection.descriptorError?.key ?? 'local_orphan', detection, context);
  }
  let requestModel = action === 'setup' && options.local && !flags.includes('--dry-run');
  if (options.agreeCardEmbeddings && !Object.hasOwn(context.env, 'OPENAI_API_KEY')) {
    write.literal(t('local_provider_agree_needs_key'));
  }
  if (descriptor && !detection.descriptorError && (action === 'status' || action === 'setup' && options.local)) {
    const { showKeylessProviderNotice, showLegacyCutoverLimit } = await import('./local-cutover-command.mjs');
    if (!requestModel) await showKeylessProviderNotice(detection.root, descriptor, context);
    if (action === 'status' && descriptor.state === 'installed' && isLegacyCutoverInstaller(descriptor.installerVersion) &&
        !descriptor.migration?.cutover && ['linux', 'darwin'].includes(context.platform ?? process.platform)) {
      await showLegacyCutoverLimit(detection.root, descriptor, context);
    }
  }
  if (descriptor?.migration?.cutover && !detection.descriptorError) {
    if (action === 'raw') return { handled: true, code: await rawLocal(options, selection, detection, context) };
    if (action === 'setup' && options.cloud) return refusal('mode_conflict_local', detection, context);
    if (action === 'setup' && descriptor.state === 'uninstalling') {
      return refusal('local_operation_pending', detection, context);
    }
    const { installedCutoverState, checkSetupProvider, pendingCutover, showInstalledCutover } = await import('./local-cutover-command.mjs');
    const cutoverState = await installedCutoverState(detection.root, descriptor).catch(() => null);
    const target = cutoverState?.target;
    if (options.capture && !target) return refusal('local_capture_during_upgrade', detection, context);
    if (target && action === 'setup' && interactive && !selection.client && !options.noCapture &&
        !options.capture && !flags.includes('--dry-run')) {
      const settings = await captureSettings(detection.root);
      const kept = clientNames.filter(client => states[client].available && settings.clients[client]?.enabled !== false &&
        !mayEnable(settings, client, { current: true }) && (!descriptor.clients[client] || settings.clients[client]?.retry));
      // Saving cannot be turned on for a tool without the record of its hooks. Do not ask then.
      const maintenance = join(detection.root, '.cutover-' + descriptor.migration.cutover.id);
      const records = await Promise.all(kept.map(client => exists(join(maintenance, `capture-${client}.json`))));
      if (records.some(Boolean)) {
        const choices = await rememberChoices(detection.root);
        if ((await prompt(t('local_capture_resume'))).trim() === 'y') context = { ...context, choices, unscoped: true, requireActiveCapture: true };
      }
    }
    if (action === 'setup' && ['uninstalled', 'pending'].includes(descriptor.state)) {
      if (union === 'mixed' || union === 'cloud') return refusal(union === 'mixed' ? 'mode_mixed' : 'mode_conflict_cloud', detection, context);
      if (union === 'unknown') return refusal('mode_unknown', detection, context);
      if (flags.includes('--dry-run')) return { handled: true, code: await localDryRun(options, selection, detection, context) };
      // Reattaching needs a proven active store. Without one, give the issue advice before any
      // client-specific guidance, which could name a command that would then refuse.
      if (!target) return refusal('local_recovery_required', detection, context);
      if (descriptor.operation && selection.client && descriptor.operation.clients.some(client => client !== selection.client) &&
          target) {
        return refusal('local_reattach_resume', detection, context);
      }
      if (!await checkSetupProvider(detection.root, descriptor, context, requestModel)) return { handled: true, code: 2 };
      const { reattachActiveLocal } = await import('./local-cutover-reattach.mjs');
      return { handled: true, code: await reattachActiveLocal(options, selection, detection, context, requestModel) };
    }
    if (action === 'setup' && descriptor.state === 'installed') {
      if (target) {
        if (union === 'mixed') return refusal('mode_mixed', detection, context);
        for (const client of clientNames) if (states[client].changedHome) return refusal('local_client_home_changed', detection, context, { client, ...states[client].changedHome });
        if (union === 'unknown') return refusal('mode_unknown', detection, context);
        if (flags.includes('--dry-run')) return { handled: true, code: await localDryRun(options, selection, detection, context) };
        if (!await checkSetupProvider(detection.root, descriptor, context, requestModel)) return { handled: true, code: 2 };
        const { repairActiveLocal } = await import('./local-cutover-repair.mjs');
        return { handled: true, code: await repairActiveLocal(options, selection, detection, context, requestModel) };
      }
    }
    if (action === 'uninstall' && options.local) {
      const pending = !target && await pendingCutover(detection.root, descriptor);
      if (!target && options.purgeConfig && await canWithdraw(detection.root, descriptor)) {
        if (pending) refusal(pending, detection, context);
        return refusal('local_purge_withdraw_consent', detection, context);
      }
      if (!target) return refusal(pending || 'local_recovery_required', detection, context);
      if (options.purgeConfig) {
        if (!await canWithdraw(detection.root, descriptor)) return refusal('local_recovery_required', detection, context);
        try { await confirmedInstallation(detection.root, descriptor); }
        catch { return refusal('local_purge_withdraw_consent', detection, context); }
      }
      validateLocalOptions(options, selection, descriptor);
      return { handled: true, code: await uninstallLocal(options, selection, detection, context) };
    }
    if (action === 'status' && descriptor.state === 'uninstalled') return { handled: false, detection, statusCode: 0 };
    if (action === 'status' || action === 'setup') {
      if (!target && await lostActivation(detection.root, descriptor)) return refusal('local_recovery_required', detection, context);
      return { handled: true, code: await showInstalledCutover(detection.root, descriptor, context,
        { retryPrepare: action === 'setup' && !flags.includes('--dry-run') && !selection.client && !options.noCapture,
          requestModel }) };
    }
    if (!target) return refusal(await pendingCutover(detection.root, descriptor) ?? 'local_recovery_required', detection, context);
    if (action !== 'config' || options.localCapture === undefined) {
      const result = refusal('local_option_invalid', detection, context);
      if (action === 'uninstall') command(write, 'npx @cairn-ink/memory uninstall --local');
      return result;
    }
  }
  if (action === 'raw') return { handled: true, code: await rawLocal(options, selection, detection, context) };
  if (action === 'uninstall' && options.local) {
    validateLocalOptions(options, selection, descriptor);
    return { handled: true, code: await uninstallLocal(options, selection, detection, context) };
  }
  if (action === 'status') return { handled: false, detection, statusCode: detection.descriptorError || (!descriptor && (detection.orphanEngine || Object.values(states).some(state => state.entry))) ? 2 : 0 };
  if (action === 'config' && options.localCapture !== undefined) {
    if (union === 'mixed') return refusal('mode_mixed', detection, context);
    if (union === 'unknown') return refusal('mode_unknown', detection, context);
    if (union !== 'local' || !descriptor || descriptor.state !== 'installed') throw new SetupError('local_option_invalid', 2);
    for (const client of clientNames) if (states[client].changedHome) return refusal('local_client_home_changed', detection, context, { client, ...states[client].changedHome });
    const selected = clientNames.filter(client => descriptor.clients[client] && (!selection.client || selection.client === client));
    if (!selected.length) throw new SetupError('local_option_invalid', 2);
    const code = await withLocalLock(detection.root, async onChild => {
      await checkChoices(detection.root, context);
      const current = await readDescriptor(detection.root, { allowV2: true });
      if (descriptor.migration?.cutover) return refusal('local_capture_upgrade_on_unavailable', detection, context).code;
      // A cutover may have been prepared while the v1 command waited for the lock.
      if (current?.version === 'cairn-local-installation-v2') {
        if (!current.migration?.cutover && !await retainedCutover(detection.root)) {
          write(t('local_record_unreadable'));
          command(write, shellArgument(join(detection.root, 'installation.json')));
          write(recoveryText('local_recovery_required', t));
          return 2;
        }
        throw await pendingRefusal(detection.root, current);
      }
      if (JSON.stringify(current) !== JSON.stringify(descriptor)) throw new SetupError('local_recovery_required', 2);
      if (Object.values((await captureSettings(detection.root)).clients).some(r => r.currentOnly)) {
        write(t('local_capture_use_setup'));
        return 2;
      }
      await configureCapture(detection.root, current, selected, { ...context, onChild }, { enabled: options.localCapture });
      return 0;
    });
    return { handled: true, code };
  }
  if (controls.includes(action) || action === 'uninstall') {
    if (union === 'local') return refusal('local_control_unsupported', detection, context);
    if (union === 'mixed') return refusal('mode_mixed', detection, context);
    if (union === 'unknown' && Object.values(states).some(state => state.local)) {
      const [client, state] = Object.entries(states).find(([, state]) => state.unknown);
      return refusal('mode_unknown', detection, context, state.environmentCause && state.probe === environmentProbe(state.environmentCause) ?
        { client, probe: state.probe, environmentCause: state.environmentCause } : {});
    }
    return { handled: false };
  }
  const localOwnership = Object.values(states).some(state => state.local) || Boolean(descriptor?.operation);
  if (union === 'mixed') return refusal('mode_mixed', detection, context);
  if (!descriptor && !detection.descriptorError && (detection.orphanEngine || Object.values(states).some(state => state.entry))) return refusal('local_orphan', detection, context);
  if (union === 'unknown' && (options.cloud || !Object.values(states).some(state => state.changedHome)) && (options.local || localOwnership || Object.values(states).some(state => state.localUnknown))) {
    const [client, state] = Object.entries(states).find(([, state]) => state.unknown);
    return refusal('mode_unknown', detection, context, { client: client === 'claude' ? 'Claude Code' : 'Codex', probe: state.probe, environmentCause: state.probe === environmentProbe(state.environmentCause) ? state.environmentCause : undefined });
  }
  if (options.cloud && localOwnership) return refusal('mode_conflict_local', detection, context);
  let local = options.local || union === 'local' || (!options.cloud && (localOwnership || Boolean(detection.descriptorError)));
  if (options.local && union === 'cloud') return refusal('mode_conflict_cloud', detection, context);
  if (options.handoff && options.cloud && !local && !detection.descriptorError &&
      (selection.client ? !states[selection.client].available : !Object.values(states).some(s => s.available))) {
    // Desktop-only setup must not claim that the CLI memory installer ran.
    return { handled: false, handoffDesktop: true };
  }
  if (!Object.values(states).some(state => state.available)) { write(t('clients_missing')); return { handled: true, code: options.capture ? 2 : 0 }; }
  if (union === 'none' && !detection.descriptorError && !options.local && !options.cloud) {
    if (!interactive) return refusal('mode_required', detection, context);
    write(t('mode_local_description')); write(t('mode_cloud_description'));
    const choice = (await prompt(t('ask_mode'))).trim();
    if (!['1', '2'].includes(choice)) return refusal('mode_required', detection, context);
    local = choice === '1';
    if (local) {
      options = { ...options, local: true };
      requestModel = !flags.includes('--dry-run');
    }
  }
  if (!local) {
    if (detection.descriptorError) return refusal(detection.descriptorError.key, detection, context);
    return { handled: false };
  }
  validateLocalOptions(options, selection, descriptor);
  if (options.db || detection.purged) {
    const db = await canonicalPath(options.db ?? join(detection.root, 'data/memory.sqlite'));
    if (detection.purged && await overlapsKept(detection.purged, db)) return refusal('local_location_used', detection, context);
    if (inside(detection.root, db) && db !== join(detection.root, 'data/memory.sqlite')) throw new SetupError('local_option_invalid', 2);
    if (options.db) options = { ...options, db };
  }
  if ((context.platform ?? process.platform) === 'win32') return refusal('local_windows_unsupported', detection, context);
  if (flags.includes('--dry-run')) return { handled: true, code: await localDryRun(options, selection, detection, context) };
  if (detection.descriptorError) return refusal(detection.descriptorError.key, detection, context);
  for (const client of clientNames) if (states[client].changedHome) return refusal('local_client_home_changed', detection, context,
    { client, ...states[client].changedHome });
  if (descriptor?.operation && descriptor.operation.kind !== 'setup') return refusal('local_recovery_required', detection, context);
  const platform = context.platform ?? process.platform, supported = ['linux', 'darwin'].includes(platform);
  const legacyInstall = supported && platform === process.platform && descriptor?.state === 'installed' && descriptor.version === 'cairn-local-installation-v1';
  const cutoverEligible = legacyInstall && !context.reinstallCapture &&
    (isLegacyCutoverInstaller(descriptor.installerVersion) || await hasDeferredCutover(detection.root, descriptor));
  const database = descriptor?.database.path ?? options.db ?? join(detection.root, 'data/memory.sqlite');
  const explicit = supported && options.local && !selection.client && context.localFreshRoute !== 'legacy';
  const pendingOptOut = descriptor?.operation?.currentOnly === true;
  const reinstall = descriptor?.state === 'uninstalled';
  const unopened = (!descriptor || cutoverEligible || pendingOptOut || reinstall) && await absentCutoverStore(database);
  const preferences = (await captureSettings(detection.root)).clients;
  const restricted = pendingOptOut || Object.values(preferences).some(receipt => receipt.currentOnly);
  if (options.capture && restricted && !explicit) return refusal('local_capture_unscoped', detection, context);
  // Only a complete, registered handoff can proceed to verification without
  // changing preferences. It never authorizes setup to enable another client.
  const participants = clientNames.filter(client => descriptor?.clients[client] || states[client].available);
  const prepared = restricted && explicit && !options.noCapture && cutoverEligible && !unopened &&
    participants.length > 0 && participants.every(client => descriptor.clients[client] && preferences[client]?.currentOnly) &&
    await captureReady(detection.root, participants.map(client => ({ client })), context, { handoffOnly: true });
  if (prepared && await cutoverRoutable(detection.root, descriptor, context)) {
    if (options.capture) return refusal('local_capture_prepared', detection, context);
    const { runInstalledCutover } = await import('./local-cutover-command.mjs');
    return { handled: true, code: await runInstalledCutover('prepare-activation', context, { requestModel }) };
  }
  const choices = context.choices ?? (interactive && restricted ? await rememberChoices(detection.root) : undefined);
  const optIn = restricted && explicit && !options.noCapture &&
    (options.capture || (interactive && (await prompt(t('local_capture_resume'))).trim() === 'y'));
  if (prepared && !optIn) return refusal('local_capture_retry', detection, context);
  if (optIn) Object.assign(context, { choices, unscoped: true });
  const keepOff = restricted && !optIn;
  const decision = { preferences, optIn };
  const currentOnly = restricted;
  let fresh;
  if (explicit && !keepOff && !options.noCapture && (!descriptor || optIn) && unopened &&
      database === join(detection.root, 'data/memory.sqlite')) {
    const { assertNoLegacySiblings } = await import('./local-cutover-retirement.mjs');
    try {
      await assertNoLegacySiblings(database);
      fresh = { root: detection.root };
    } catch { /* Leave retirement of pre-existing artifacts to explicit confirmation. */ }
  }
  let finishUpgrade = (supported && (!descriptor || optIn)) || (legacyInstall && !cutoverEligible);
  if (cutoverEligible) {
    if (unopened || optIn) {
      const result = await setupLocal(options, selection, detection, context,
        { requireAbsentStore: unopened, finishUpgrade, fresh, currentOnly, decision });
      if (result !== retryAsCutover) return finishLocal(result, context, requestModel);
    }
    if (options.local && !options.noCapture && !options.capture && !keepOff && !selection.client) {
      // The upgrade would leave out a tool whose hooks are not installed. This setup installs them first.
      const missing = await captureNotInstalled(detection.root, clientNames.filter(client => descriptor.clients[client] && states[client].available), context).catch(() => false);
      if (!missing && await cutoverRoutable(detection.root, descriptor, context)) {
        const { runInstalledCutover } = await import('./local-cutover-command.mjs');
        return { handled: true, code: await runInstalledCutover('prepare-activation', context, { requestModel }) };
      }
      finishUpgrade ||= missing;
    }
  }
  const result = await setupLocal(options, selection, detection, context, { finishUpgrade, fresh, currentOnly, decision });
  return finishLocal(result, context, requestModel);
}

async function finishLocal(result, context, requestModel) {
  if (typeof result === 'number') return { handled: true, code: result };
  // Prepare acquires its own setup lock and may prompt for consent first.
  const { runFreshCutover } = await import('./local-cutover-command.mjs');
  return { handled: true, code: await runFreshCutover(result, context, requestModel) };
}
// The installed-state half of the cutover route in routeLocalMode.
async function cutoverRoutable(root, descriptor, context) {
  return await executableNode(descriptor.node) &&
    Object.values(descriptor.clients).every(client => !client || client.vector.node === descriptor.node) &&
    !(descriptor.clients.codex && await codexCaptureNeedsQualification(root, context).catch(() => true));
}
async function codexPrecheck(detection, context, { add = false, dryRun = false } = {}) {
  const { env, inspection, write, t } = context;
  try {
    await snapshot(detection.destinations.codex);
    await withCodexInspectionEnvironment({ ...inspection, env,
      plannedConfigPath: add ? detection.destinations.codex : undefined });
    return true;
  } catch (error) {
    const cause = codexEnvironmentCause(error);
    if (!cause) throw localFilesystemError(error, 'codex_mcp_unverified');
    // Dry runs normally spawn detection only. Help probes are permitted solely
    // when this pre-check failed, to exempt the non-mutating manual path.
    if (dryRun && !await codexCapabilities(env)) {
      write(t('codex_mcp_required')); write(t('local_manual_codex')); return true;
    }
    refusal('mode_unknown', detection, context, { client: 'codex', probe: environmentProbe(cause), environmentCause: cause });
    return false;
  }
}
function previewClients(options, selection, detection) {
  return detection.descriptor?.operation?.clients ?? clientNames.filter(client =>
    detection.states[client].available && (!selection.client || selection.client === client) &&
    (options.local || recorded(detection.descriptor, client)));
}
async function localDryRun(options, selection, detection, context) {
  const { descriptor, states } = detection, { write, t } = context;
  const cp = descriptor?.operation?.checkpoints.codex;
  if (!detection.descriptorError && !Object.values(states).some(state => state.changedHome) &&
      previewClients(options, selection, detection).includes('codex') &&
      !['done', 'manual', 'detached'].includes(cp?.state) &&
      !await codexPrecheck(detection, context, { add: descriptor?.operation?.kind !== 'uninstall', dryRun: true })) return 2;
  write(t('local_dry_run'));
  if (detection.descriptorError) {
    if (detection.retainedStore) {
      write(recoveryText(detection.descriptorError.key, t));
      return 0;
    }
    let { key } = detection.descriptorError;
    if (key === 'local_recovery_required') {
      key = descriptor?.version === 'cairn-local-installation-v2' ? 'local_record_unreadable' : 'local_legacy_recovery_required';
    }
    write(t(key)); command(write, shellArgument(join(detection.root, 'installation.json')));
  }
  if (descriptor?.operation) writeLocalResume(write, t, 'local_resume_hint');
  return 0;
}
const unchecked = detection => client => !detection.checked?.includes(client);
async function clientsBlocked(selected, options, { root }, context, local = true) {
  const choices = local && selected.length ? await captureSettings(root) : undefined;
  for (const client of selected) {
    const capture = !options.noCapture && (!local || options.capture || choices.clients[client]?.enabled !== false);
    if ((capture || client === 'codex') && await clientBlocked(client, context, { local, hosted: !local, capture, handoff: options.handoff })) {
      if (local && capture) context.write(context.t('local_capture_setup_off', { client: client === 'claude' ? 'Claude Code' : 'Codex', reason: 'unsafe_path' }));
      return true;
    }
  }
  return false;
}
async function setupClients(local, { client: requested }, { descriptor, states }, { write, t, prompt, interactive }) {
  const selected = [];
  for (const client of clientNames) {
    if (!states[client].available || (requested && requested !== client)) continue;
    if (recorded(descriptor, client)) { selected.push(client); continue; }
    if (interactive) {
      const answer = await prompt(t('connect_' + client));
      if (yes(answer) || (client === 'claude' && !answer.trim())) selected.push(client);
    } else if (local) selected.push(client);
    else {
      write(client === 'claude' ? 'Claude Code' : 'Codex');
      write(t('local_status_registration', { state: t('local_registration_missing') }));
      writeLocalResume(write, t, 'local_resume_hint');
    }
  }
  return selected;
}

export async function activeSetupClients(options, selection, detection, context) {
  const { descriptor, states } = detection;
  const { client } = selection;
  // Inferred local mode only repairs existing registrations on an installed store.
  const selected = !options.local && descriptor.state === 'installed'
    ? clientNames.filter(name => descriptor.clients[name] && (!client || client === name))
    : await setupClients(true, selection, detection, context);
  if (!selected.length) {
    if (client && !states[client].available) refusal('mode_unknown', detection, context, { client, probe: 'CLI' });
    else refusal(Object.values(states).some(state => state.available) ? 'clients_declined' : 'clients_missing', detection, context);
  }
  return await clientsBlocked(selected.filter(unchecked(detection)), options, detection, context) ? [] : selected;
}

async function setupLocal(options, selection, detection, context, { requireAbsentStore = false, finishUpgrade = false, fresh, currentOnly, decision }) {
  const { optIn, preferences } = decision;
  const enabled = optIn || options.capture ? true : undefined;
  if (optIn) context = { ...context, requireActiveCapture: true };
  const { write, t, env, runClaude, installerVersion, progress = {} } = context;
  write(t(fresh ? 'local_fresh_privacy' : 'local_legacy_privacy'));
  const pending = detection.descriptor?.operation?.clients;
  if (pending && selection.client && pending.some(client => client !== selection.client)) throw new SetupError('local_option_invalid', 2);
  const selected = pending ?? await setupClients(options.local, selection, detection, context);
  if (!selected.length) {
    if (context.requireActiveCapture) return refusal('local_capture_no_clients', detection, context).code;
    write(t(detection.descriptor ? 'local_done' : 'clients_declined'));
    return 0;
  }
  // Turning saving on in this run asks more of a tool than the first check did.
  if (await clientsBlocked(selected.filter(client => optIn || unchecked(detection)(client)), { ...options, capture: enabled }, detection, context)) return 2;
  if (selected.includes('codex') && !['done', 'manual'].includes(detection.descriptor?.operation?.checkpoints.codex?.state)) await checkCodexLock(dirname(detection.destinations.codex));
  let codexCapable;
  if (selected.includes('codex') && !['done', 'manual'].includes(detection.descriptor?.operation?.checkpoints.codex?.state)) {
    codexCapable = await codexCapabilities(env);
    if (codexCapable && !await codexPrecheck(detection, context, { add: true })) return 2;
  }
  for (const client of selected) if (mayEnable({ clients: preferences }, client, { explicit: enabled, first: currentOnly })) {
    try { await clientConfigDirectory(client, env); }
    catch (error) {
      if (!(error instanceof SetupError)) throw error;
      write(t(error.key, error.params));
      write(t('local_capture_setup_off', { client: client === 'claude' ? 'Claude Code' : 'Codex', reason: 'unsafe_path' }));
      return 2;
    }
  }
  progress.localOperation = true; progress.localAction = 'setup';
  await ownedLocalTree(detection.root);
  // CAIRN_SETUP_NPM_CACHE is caller-supplied test storage, not an owned
  // installation directory. S1 validates that absolute-directory seam when used.
  const root = await localRoot(env, { create: true });
  return withLocalLock(root, async updateChild => {
    await checkChoices(root, context);
    let descriptor = await readDescriptor(root);
    if ((descriptor || requireAbsentStore) && JSON.stringify(descriptor) !== JSON.stringify(detection.descriptor)) throw new SetupError('local_recovery_required', 2, { path: join(root, 'installation.json') });
    if (requireAbsentStore && !await absentCutoverStore(descriptor.database.path)) return retryAsCutover;
    if (!descriptor) {
      const record = await readPurge(root, { clean: true });
      if (JSON.stringify(record) !== JSON.stringify(detection.purged)) throw new SetupError('local_recovery_required', 2);
      if (record && await overlapsKept(record, await canonicalPath(options.db ?? join(root, 'data/memory.sqlite')))) {
        return refusal('local_location_used', detection, context).code;
      }
    }
    descriptor ??= newDescriptor(root, installerVersion, options);
    if (options.project !== undefined) descriptor.projectId = options.project;
    if (options.db && inside(root, await canonicalPath(options.db)) && options.db !== join(root, 'data/memory.sqlite')) throw new SetupError('local_option_invalid', 2);
    const { id: baseId, manifest } = await context.bundledEngine();
    if (!descriptor.operation) {
      descriptor.node = process.execPath;
      beginOperation(descriptor, 'setup', selected, detection.destinations,
        { engineId: baseId, node: process.execPath, databasePath: descriptor.database.path,
          ownerId: descriptor.ownerId, projectId: descriptor.projectId });
    }
    // Validate destinations again under the root lock, before publishing intent.
    for (const client of descriptor.operation.clients) {
      if (!detection.states[client].available) throw new SetupError('mode_unknown', 2, { client, probe: 'CLI' });
      if (descriptor.operation.checkpoints[client].destination !== detection.destinations[client]) throw new SetupError('local_client_home_changed', 2);
    }
    if (requireAbsentStore && isLegacyCutoverInstaller(descriptor.installerVersion)) {
      const deferred = await hasDeferredCutover(root, descriptor);
      const { privateWrite } = await cutoverImport('state');
      if (!await absentCutoverStore(descriptor.database.path)) return retryAsCutover;
      if (!deferred) {
        const provenance = { installerVersion: descriptor.installerVersion, createdAt: descriptor.createdAt,
          ownerId: descriptor.ownerId, databasePath: descriptor.database.path };
        await privateWrite(join(root, legacyProvenanceFile), JSON.stringify(provenance) + '\n');
      }
    }
    // Publish the opt-out with the first pending checkpoint, before npm or registration.
    if (currentOnly) descriptor.operation.currentOnly = true;
    descriptor.installerVersion = installerVersion;
    await writeDescriptor(root, descriptor);
    await mkdir(join(root, 'data'), { recursive: true, mode: 0o700 });
    for (const name of ['data', 'engine']) {
      await mkdir(join(root, name), { recursive: true, mode: 0o700 });
      await ownedDirectory(join(root, name));
    }
    await deletionPath(root, '.npmrc', { purge: true, databasePath: descriptor.database.path });
    const npmrc = await open(join(root, '.npmrc'), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    await npmrc.chmod(0o600);
    try { await npmrc.writeFile('registry=https://registry.npmjs.org/\n'); await npmrc.sync(); } finally { await npmrc.close(); }
    const references = publishedReferences(descriptor);
    for (const receipt of Object.values((await captureSettings(root)).clients)) references.add(receipt.engineId);
    // A user can apply a manual snippet after its checkpoint was cleared.
    // Never quarantine a generation the current native registration still uses,
    // even when a manual receipt describes a newer desired generation.
    for (const state of Object.values(detection.states)) {
      for (const candidate of [state.entry?.command, state.entry?.args?.[0]]) {
        const paths = [candidate];
        try { paths.push(await canonicalPath(candidate)); } catch { /* Not a managed executable. */ }
        for (const path of paths) {
          const prefix = join(root, 'engine') + sep;
          if (typeof path !== 'string' || !path.startsWith(prefix)) continue;
          const id = path.slice(prefix.length).split(sep)[0];
          if (engineIdPattern.test(id) && path === executableFor(root, id)) references.add(id);
        }
      }
    }
    const desiredId = descriptor.operation.checkpoints[selected[0]].desired.engineId;
    // Existing repair generations are reused until the bundled base changes.
    const candidate = descriptor.engine && engineBaseId(descriptor.engine.id) === baseId ? descriptor.engine.id : desiredId;
    if (!references.has(candidate)) await deletionPath(root, 'engine/' + candidate, { renameOnly: true, references, databasePath: descriptor.database.path });
    let installed;
    try {
      installed = await installEngine({ root, engineId: candidate, node: process.execPath, env, write, t,
        databasePath: descriptor.database.path, ownerId: descriptor.ownerId, projectId: descriptor.projectId, references,
        onChild: ({ kind, pid }) => updateChild(kind === 'npm' ? pid : null) });
    } catch (error) {
      descriptor.engine = null; await writeDescriptor(root, descriptor); throw error;
    } finally { await updateChild(null); }
    progress.local_engine = true;
    descriptor.engine = { id: installed.engineId, package: manifest.package.name, packageVersion: manifest.package.version, sha256: installed.sha256 };
    descriptor.node = process.execPath;
    for (const cp of Object.values(descriptor.operation.checkpoints)) if (!['done', 'manual'].includes(cp.state)) {
      cp.desired = { ...cp.desired, engineId: installed.engineId, node: process.execPath };
    }
    await writeDescriptor(root, descriptor);
    let manual = Object.values(descriptor.operation.checkpoints).some(cp => cp.state === 'manual');
    for (const client of descriptor.operation.clients) {
      const checkpoint = descriptor.operation.checkpoints[client];
      if (['done', 'manual'].includes(checkpoint.state)) continue;
      checkpoint.state = 'registering'; await writeDescriptor(root, descriptor);
      const state = client === 'claude' ? await registerClaude({ root, home: checkpoint.destination, checkpoint, run: runClaude, write, t }) :
        await registerCodex({ root, checkpoint, env, write, t, inspection: context.inspection, capable: codexCapable });
      if (state === 'done') progress['local_' + client] = true;
      recordClient(descriptor, client, checkpoint.desired);
      checkpoint.state = state; manual ||= state === 'manual'; await writeDescriptor(root, descriptor);
      if (state === 'done') write(t('local_registered', { client: client === 'claude' ? 'Claude Code' : 'Codex' }));

    }
    // Keep the setup journal until capture orchestration is durable too.
    const capture = await configureCapture(root, descriptor, descriptor.operation.clients, { ...context, onChild: updateChild },
      { enabled, privacyShown: true, fresh, currentOnly });
    descriptor.state = 'installed'; descriptor.operation = null; await writeDescriptor(root, descriptor);
    // Said only when the next setup --local prepares the upgrade (see routeLocalMode).
    const upgrade = finishUpgrade && !manual && isLegacyCutoverInstaller(descriptor.installerVersion) &&
      !await absentCutoverStore(descriptor.database.path) && await cutoverRoutable(root, descriptor, context);
    if (fresh?.identity && upgrade && capture.every(outcome => outcome.state === (optIn ? 'prepared' : 'on'))) {
      return { ...fresh, descriptor, capture, optIn, requireActiveCapture: context.requireActiveCapture };
    }
    if (manual && context.requireActiveCapture) return 1;
    if (currentOnly && !optIn && !capture.some(outcome => outcome.offerCapture)) {
      write(t(capture.some(value => value.cannotPrepare) ? 'local_capture_disabled_handoff' : 'local_capture_use_setup'));
      if (options.local && !options.noCapture) return manual ? 1 : 0;
    }
    if (fresh) write(t('local_fresh_kept_legacy'));
    if (context.requireActiveCapture && capture.some(outcome => outcome.state !== 'on')) {
      if (capture.some(outcome => outcome.state === 'off')) {
        write(t(currentOnly ? 'local_capture_disabled_handoff' : 'local_capture_legacy_off'));
      } else if (capture.every(outcome => outcome.prepared)) write(t('local_capture_prepared'));
      else write(t('local_capture_retry'));
      return 2;
    }
    return finishCaptureSetup(capture, context, { upgrade }) || (manual ? 1 : 0);
  });
}
export async function localStatus(detection, { write, t, env = process.env, platform = process.platform, verbose, emittedEnvironmentCauses = new Set() }) {
  if (!detection) return;
  const { descriptor, root, states } = detection;
  try {
    if (detection.descriptorError) { refusal(detection.descriptorError.key, detection, { write, t }); return; }
    if (!descriptor && (detection.retainedStore || detection.orphanEngine || Object.values(states).some(state => state.entry))) { refusal('local_orphan', detection, { write, t }); return; }
    const uninstalled = descriptor?.state === 'uninstalled';
    const receipts = uninstalled ? (await captureSettings(root)).clients : {};
    const registration = state => state.unknown || !state.available ? 'unknown' : state.entry ? 'registered' : 'missing';
    for (const client of clientNames) if (states[client].local || states[client].entry ||
        (uninstalled && !receipts[client]?.placeholder &&
          (registration(states[client]) === 'unknown' || receipts[client]))) {
      write(t('local_status_client', { client: client === 'claude' ? 'Claude Code' : 'Codex' }));
      const state = registration(states[client]);
      write(t('local_status_registration', { state: t('local_registration_' + state) }));
      await captureStatus(root, client, { write, t, env, platform, previousEngine: !descriptor?.migration?.cutover });
    }
    if (!descriptor) return;
    if (uninstalled) write(t(clientNames.every(client => registration(states[client]) === 'missing') ?
      'local_status_detached' : 'local_status_stale_registration'));
    else {
      write(t(descriptor.engine && await exists(executableFor(root, descriptor.engine.id)) ? 'local_status_engine' : 'local_status_unverified', { version: descriptor.installerVersion }));
      const nodeOK = await executableNode(descriptor.node);
      write(t(nodeOK ? 'local_status_node_ok' : 'local_status_node_missing'));
    }
    write(t(descriptor.database.external || root !== join(detection.destinations.claude, '.cairn-memory') ? 'local_status_data_private' : 'local_status_data'));
    if (verbose) {
      for (const value of [descriptor.database.path, descriptor.node, descriptor.engine ? executableFor(root, descriptor.engine.id) : null, descriptor.ownerId, descriptor.engine?.id]) if (value) write.literal(shellArgument(value));
      const failed = await readdir(join(root, 'engine')).catch(() => []);
      if (failed.some(name => /\.failed-\d+$/u.test(name))) {
        write(t('local_status_failed_dirs'));
        for (const name of failed.filter(name => /\.failed-\d+$/u.test(name))) write.literal(shellArgument(join(root, 'engine', name)));
      }
    }
  } finally {
    const cause = states.codex.environmentCause;
    if (cause && !emittedEnvironmentCauses.has(cause)) {
      write(t(cause)); emittedEnvironmentCauses.add(cause);
    }
  }
}

export function runLocalDaemon(action, root, descriptor, env, stdout) {
  const args = [executableFor(root, descriptor.engine.id), 'daemon', action, '--db', descriptor.database.path];
  const result = spawnSync(descriptor.node, args, {
    env: engineOperatorEnvironment(env), stdio: ['ignore', stdout, 'ignore'], windowsHide: true,
    // Bound only the CLI subprocess. The engine owns the daemon's TERM-only shutdown.
    timeout: 10000, killSignal: 'SIGKILL',
  });
  if (stdout === 'pipe') return { code: result.status ?? 1, stdout: result.stdout?.toString('utf8') };
  return result.status ?? 1;
}

async function daemonLocal(action, { env, write, t, progress }) {
  const root = await localRoot(env);
  const notInstalled = () => { write(t('not_installed')); return 2; };
  const recorded = await readDescriptor(root, { allowV2: true });
  if (recorded?.state !== 'installed') return notInstalled();
  if (progress && recorded.version === 'cairn-local-installation-v2') progress.localCutover = true;
  if (recorded.migration?.cutover) {
    // Refuse a pending cutover before taking the lock, so nothing is written.
    const { pendingCutover } = await import('./local-cutover-command.mjs');
    const pending = await pendingCutover(root, recorded);
    if (pending) throw new SetupError(pending, 2);
  }
  return withLocalLock(root, async () => {
    const descriptor = await readDescriptor(root, { allowV2: true });
    if (descriptor?.state !== 'installed') return notInstalled();
    if (descriptor.migration?.cutover) {
      const { runActiveDaemon } = await import('./local-cutover-command.mjs');
      const result = await runActiveDaemon(action, root, descriptor, action === 'status' ? {
        started_at: t('local_provider_calls_started_at'),
        counts: t('local_provider_calls_counts'),
      } : undefined);
      if (result.stdout) write.literal(result.stdout.trimEnd());
      return result.code;
    }
    if (descriptor.version === 'cairn-local-installation-v2') throw new SetupError('local_recovery_required', 2);
    return runLocalDaemon(action, root, descriptor, env, 'inherit');
  });
}

async function uninstallLocal(options, selection, detection, context) {
  const { write, t, prompt, interactive, env, runClaude, inspection, progress = {} } = context;
  const pendingSetup = detection.descriptor?.operation?.kind === 'setup';
  if (pendingSetup && selection.client) return refusal('local_operation_pending', detection, { write, t }).code;
  if (selection.client && detection.descriptor && !['installed', 'uninstalling'].includes(detection.descriptor.state)) throw new SetupError('local_option_invalid', 2);
  const selected = detection.descriptor?.operation?.kind === 'uninstall' ? detection.descriptor.operation.clients :
    clientNames.filter(client => (!selection.client || selection.client === client) &&
      (detection.states[client].available || recorded(detection.descriptor, client)));
  if (selection.client && detection.descriptor?.operation?.kind === 'uninstall' && selected.some(client => client !== selection.client)) throw new SetupError('local_option_invalid', 2);
  for (const client of selected) {
    const state = detection.states[client];
    if (state.changedHome) { refusal('local_client_home_changed', detection, { write, t }, { client, action: 'uninstall', ...state.changedHome }); return 2; }
    if (detection.descriptor?.operation?.checkpoints[client]?.state === 'detached') continue;
    if (!state.available) { refusal('mode_unknown', detection, { write, t }, { client, probe: 'CLI' }); return 2; }
  }
  if (selected.includes('codex') && detection.descriptor?.operation?.checkpoints.codex?.state !== 'detached') await checkCodexLock(dirname(detection.destinations.codex));
  await ownedLocalTree(detection.root);
  const cutover = detection.descriptor?.migration?.cutover || await retainedCutover(detection.root, detection.orphanEngine);
  if (cutover) progress.localCutover = true;
  write(t('local_uninstall_plan'));
  if (!cutover) write(t('local_data_kept'));
  if ((options.purgeConfig || detection.descriptor?.operation?.kind !== 'uninstall') && !options.yes && (!interactive || !yes(await prompt(t('local_uninstall_confirm'))))) return 2;
  progress.localAction = 'uninstall';
  progress.localUninstallCommand = 'npx @cairn-ink/memory uninstall --local' + (options.yes ? ' --yes' : '') +
    (selection.client ? ' --client ' + selection.client : '') + (options.purgeConfig ? ' --purge-config' : '');
  if (selected.includes('codex') && detection.descriptor?.operation?.checkpoints.codex?.state !== 'detached' &&
      !await codexPrecheck(detection, context)) return 2;
  progress.localOperation = true;
  const root = await localRoot(env, { create: true });
  return withLocalLock(root, async onChild => {
    const active = detection.descriptor?.migration?.cutover;
    const descriptor = await readDescriptor(root, { allowV2: true }).catch(error => {
      if (detection.descriptorError && error.key === 'local_recovery_required') return null;
      throw error;
    });
    // A cutover prepared while this command waited for the lock gets the pending refusal.
    if (!active && descriptor?.version === 'cairn-local-installation-v2') {
      const pending = await pendingRefusal(root, descriptor);
      if (options.purgeConfig && await canWithdraw(root, descriptor, { underLock: true })) {
        if (pending.key !== 'local_recovery_required') refusal(pending.key, detection, context);
        return refusal('local_purge_withdraw_consent', detection, context).code;
      }
      throw pending;
    }
    if (!descriptor && await retainedCutover(root, true)) {
      return refusal(detection.descriptorError?.key ?? 'local_orphan', { ...detection, retainedStore: true }, context).code;
    }
    const previous = await readPurge(root, { detach: !!descriptor && !options.purgeConfig });
    if (previous?.pending) throw new SetupError('local_recovery_required', 2);
    if (options.purgeConfig && !active) {
      if (await retainedCutover(root, false, previous ? keptPaths(previous) : [])) throw new SetupError('local_recovery_required', 2);
      for (const name of [legacyProvenanceFile, '.npmrc', 'installation.json']) {
        await deletionPath(root, name, { purge: true, databasePath: descriptor?.database.path });
      }
    }
    let activeTarget, activeDaemon, disableCapture, launcherMaintenance, purgeActive;
    if (active) {
      if (JSON.stringify(descriptor) !== JSON.stringify(detection.descriptor)) throw new SetupError('local_recovery_required', 2);
      const { activeCutoverTarget, activeDaemonStopped, runActiveDaemon } = await import('./local-cutover-command.mjs');
      activeTarget = await activeCutoverTarget(root, descriptor);
      if (!activeTarget) throw new SetupError('local_recovery_required', 2);
      const { maintenanceFor } = await import('./local-cutover-reclaim.mjs');
      const { disableActiveCapture } = await import('./local-cutover-detach.mjs');
      const maintenance = maintenanceFor(root, active.id);
      if (options.purgeConfig) {
        try { await confirmedInstallation(root, descriptor); }
        catch {
          if (await canWithdraw(root, descriptor, { underLock: true })) return refusal('local_purge_withdraw_consent', detection, context).code;
          throw new SetupError('local_recovery_required', 2);
        }
        purgeActive = await prepareActivePurge(root, descriptor, activeTarget);
      }
      if (clientNames.every(client => !descriptor.clients[client] || selected.includes(client))) {
        await checkLauncher(root, maintenance);
        launcherMaintenance = maintenance;
      }
      disableCapture = client => disableActiveCapture(root, maintenance, descriptor, client, context);
      activeDaemon = async () => activeDaemonStopped(await runActiveDaemon('stop', root, descriptor));
    }
    if (descriptor?.operation?.kind === 'setup') {
      const previous = descriptor.operation;
      descriptor.state = 'uninstalling';
      descriptor.operation = { kind: 'uninstall', clients: selected, startedAt: new Date().toISOString(),
        checkpoints: Object.fromEntries(selected.map(client => [client, previous.checkpoints[client] ?
          { ...previous.checkpoints[client], state: 'detaching' } :
          { state: 'detaching', destination: client === 'claude' ? descriptor.clients[client]?.home ?? detection.destinations[client] :
            descriptor.clients[client]?.configPath ?? detection.destinations[client], previous: descriptor.clients[client]?.vector ?? null, desired: null }])) };
      await writeDescriptor(root, descriptor);
    } else if (descriptor && selected.length && descriptor.operation?.kind !== 'uninstall') {
      beginOperation(descriptor, 'uninstall', selected, detection.destinations); await writeDescriptor(root, descriptor);
    }
    for (const client of selected) {
      const cp = descriptor?.operation?.checkpoints[client];
      if (cp?.state === 'detached') continue;
      if (cp) { cp.state = 'detaching'; await writeDescriptor(root, descriptor); }
      if (disableCapture) await disableCapture(client);
      else await configureCapture(root, descriptor, [client], { ...context, onChild }, { uninstall: true });
      if (client === 'claude') await detachClaude({ home: detection.destinations.claude, run: runClaude });
      else if (!active || detection.states.codex.entry) {
        await detachCodex({ home: dirname(detection.destinations.codex), env, inspection, write, t });
      }
      if (descriptor) { recordClient(descriptor, client, null); await writeDescriptor(root, descriptor); }
      write(t('local_uninstall_receipt')); write.literal(client + ': cairn-local');
    }
    if (descriptor) {
      if (Object.values(descriptor.clients).some(Boolean)) {
        descriptor.state = 'installed'; descriptor.operation = null; await writeDescriptor(root, descriptor);
        if (options.purgeConfig) throw new SetupError('local_option_invalid', 2);
      } else {
        const after = await detectLocalMode({ env, runClaude, inspection });
        if (Object.values(after.states).some(state => state.unknown || state.entry) ||
            Object.values(descriptor.operation?.checkpoints ?? {}).some(cp => cp.state !== 'detached')) {
          if (after.states.codex.environmentCause) write(t(after.states.codex.environmentCause));
          write(t('local_uninstall_retained')); write.literal(shellArgument(join(root, 'engine'))); return 2;
        }
        // Engine records pin their runtime path. Retain it with disabled identity
        // so an identical setup request can reactivate without rewriting authority.
        const retained = await retainedCapture(root);
        if (activeDaemon && descriptor.state !== 'uninstalled') {
          if (!await activeDaemon()) {
            write(t('local_uninstall_retained')); write.literal(shellArgument(join(root, 'engine'))); return 2;
          }
        } else if (!retained && descriptor.engine && descriptor.node) {
          try { runLocalDaemon('stop', root, descriptor, env, 'ignore'); }
          catch { /* Best effort. Engine removal proceeds regardless of the stop outcome. */ }
        }
        if (!retained) {
          const engine = await deletionPath(root, 'engine', { databasePath: activeTarget ?? descriptor.database.path });
          await rm(engine, { recursive: true, force: true });
        }
        if (launcherMaintenance) await removeLauncher(root, launcherMaintenance, activeTarget);
        descriptor.state = 'uninstalled'; descriptor.engine = null; descriptor.node = null; descriptor.operation = null;
        await writeDescriptor(root, descriptor);
      }
    } else {
      write(t('local_uninstall_retained')); write.literal(shellArgument(join(root, 'engine')));
      write.literal('rm -rf -- ' + shellArgument(join(root, 'engine')));
    }
    if (options.purgeConfig) {
      const removed = path => { write(t('local_uninstall_receipt')); write.literal(shellArgument(path)); };
      if (purgeActive) return purgeActive(context);
      for (const name of [legacyProvenanceFile, '.npmrc', 'installation.json']) {
        const path = await deletionPath(root, name, { purge: true, databasePath: activeTarget ?? descriptor?.database.path });
        if (name === 'installation.json' && previous && descriptor) await recordLegacyPurge(root, previous, descriptor.database.path);
        if (await exists(path)) { await rm(path); removed(path); }
      }
    }
    write(t('local_uninstall_done'));
    if (options.purgeConfig && previous) { showKept(previous, context); return 0; }
    if (!cutover) write(t('local_data_kept'));
    write.literal(shellArgument(activeTarget ?? descriptor?.database.path ?? join(root, 'data/memory.sqlite'))); return 0;
  }, { purge: options.purgeConfig });
}
