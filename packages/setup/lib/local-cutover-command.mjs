import { clientBlocked } from './client-permissions.mjs';
import { dirname, join } from 'node:path';
import { boundedJSON, executableNode, localRoot, readDescriptor, withLocalLock } from './local-descriptor.mjs';
import { installEngine, readBundledCoreLocal } from './local-engine.mjs';
import { captureTargetFor } from './local-cutover-journal.mjs';
import { SetupError } from './errors.mjs';
import { availableClient } from './codex.mjs';
import { entriesMissing, entriesNotExchangeable, entriesReturn, generations } from './local-cutover-detach.mjs';
import { shellArgument } from './output.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';
import { codexUnsupported, currentCodexCheck, currentSavingStatus, captureReady, captureSettings, captureSkippedOverLimitRecords, checkUpgradedCodex, noteUnsavedConversations, replacedFolder, showCapture, showEntriesBack, showStoppedClaude, showUnsavedCodex } from './local-capture.mjs';

const lines = {
  verified: 'Local cutover verified. Confirm to switch clients and remove the legacy store and migration backup.',
  active: 'Local cutover active. Restart your MCP clients.',
  aborted: 'Local cutover aborted. Legacy service restored.',
  paused: 'Local cutover paused. Close local Cairn sessions, then retry.',
  cutover_attempt_changed: t => t('local_cutover_attempt_changed'),
  cutover_candidate_stale: t => t('local_cutover_candidate_changed'),
  cutover_not_prepared: t => t('local_cutover_not_prepared'),
  cutover_activation_confirmed: 'Local cutover can no longer be aborted. Run local-cutover --confirm to finish.',
  cutover_model_configured: 'Local cutover is unavailable for model-configured installations. Legacy service remains active. To keep it working after January 14, update it in place. If an upgrade is already prepared, first run npx @cairn-ink/memory@latest local-cutover --abort. Then run npx @cairn-ink/memory@latest setup --local --client claude (or --client codex).',
  cutover_legacy_content_unrepresentable: 'Local cutover cannot migrate all data in this installation. Legacy service remains active.',
  // An abort refused for this reason keeps the earlier text: its next steps start with an abort.
  cutover_model_configured_abort: 'Local cutover is unavailable for model-configured installations. Legacy service remains active.',
};

const prepareRefusals = {
  cutover_model_configured: 'cutover_model_configured',
  cutover_legacy_content_unrepresentable: 'cutover_legacy_content_unrepresentable',
  cutover_activation_confirmed: 'cutover_activation_confirmed',
  cutover_platform: 'local_cutover_platform',
  cutover_arguments: 'local_cutover_prepare_failed',
  cutover_installation_required: 'local_cutover_installation_required',
  cutover_journal_required: 'local_recovery_required',
  cutover_client_unavailable: 'local_cutover_client_unavailable',
  cutover_client_changed: 'local_cutover_client_changed',
  cutover_candidate_changed: 'local_cutover_candidate_unverified',
  cutover_candidate_stale: 'local_cutover_stale_prepare',
  setup_migration_bundle_invalid: 'engine_bundle_invalid',
  state_busy: 'local_cutover_state_busy',
  cutover_daemon_busy: 'local_cutover_daemon_busy',
  cutover_daemon_unavailable: 'local_cutover_daemon_unavailable',
  cutover_busy: 'local_cutover_store_busy',
  cutover_store_busy: 'local_cutover_store_busy',
  legacy_busy: 'local_cutover_store_busy',
  cutover_exclusion_unavailable: 'local_cutover_exclusion_unavailable',
  cutover_lease_unavailable: 'local_cutover_exclusion_unavailable',
  pid_namespace_unverified: 'local_cutover_exclusion_unavailable',
  legacy_quiescence_required: 'local_cutover_exclusion_unavailable',
  cutover_lease_lost: 'local_cutover_store_changed',
  legacy_missing_file: 'local_cutover_store_missing',
  legacy_unsafe_path: 'local_cutover_unsafe_store',
  cutover_unsafe_path: 'local_cutover_unsafe_state',
  cutover_unsafe_artifact: 'local_cutover_unsafe_state',
  invalid_state_path: 'local_cutover_unsafe_state',
  invalid_state_type: 'local_cutover_unsafe_state',
  state_symlink: 'local_cutover_unsafe_state',
  state_owner: 'local_cutover_unsafe_state',
  state_permissions: 'local_cutover_unsafe_state',
  state_path_changed: 'local_cutover_unsafe_state',
  state_changed: 'local_cutover_unsafe_state',
  state_too_large: 'local_cutover_unsafe_state',
  cutover_activation_changed: 'local_cutover_unsafe_state',
  cutover_maintenance_changed: 'local_cutover_unsafe_state',
  cutover_capture_changed: 'local_cutover_capture_unverified',
  cutover_capture_pending: 'local_cutover_capture_unverified',
  cutover_capture_active: 'local_cutover_capture_unverified',
  cutover_capture_journal_required: 'local_cutover_capture_unverified',
  cutover_capture_evidence_incomplete: 'local_cutover_capture_unverified',
  cutover_raw_evidence_incomplete: 'local_cutover_capture_unverified',
  cutover_target_changed: 'local_cutover_target_unverified',
  legacy_backup_archival_only: 'local_cutover_backup_unverified',
  legacy_backup_exists: 'local_cutover_backup_unverified',
  legacy_backup_io: 'local_cutover_backup_unverified',
  legacy_backup_no_authority: 'local_cutover_backup_unverified',
  legacy_backup_stale: 'local_cutover_backup_unverified',
  legacy_backup_unpublished: 'local_cutover_backup_unverified',
  legacy_cross_version: 'local_cutover_unsupported_store',
  legacy_downgrade: 'local_cutover_unsupported_store',
  legacy_unknown_layout: 'local_cutover_unsupported_store',
  legacy_foreign_store: 'local_cutover_invalid_store',
  legacy_incomplete: 'local_cutover_invalid_store',
  legacy_integrity_mismatch: 'local_cutover_invalid_store',
  legacy_invalid_input: 'local_cutover_invalid_store',
  legacy_raw_format_unrepresentable: 'cutover_legacy_content_unrepresentable',
  legacy_raw_privacy_unrepresentable: 'cutover_legacy_content_unrepresentable',
  legacy_receipt_marker_unrepresentable: 'cutover_legacy_content_unrepresentable',
  legacy_safety_unrepresentable: 'cutover_legacy_content_unrepresentable',
};

function writePrepareRefusal(error, { write, t }) {
  if (error instanceof SetupError && !error.cause) {
    write(t(error.key, error.params));
    if (error.key === 'local_lock_stale' || error.key === 'codex_lock_stale') {
      write.literal('rm -- ' + shellArgument(error.params.path));
    } else if (error.key === 'lock_retry') write.literal(shellArgument(error.params.path));
    return;
  }
  const cause = error.cause ?? error;
  const reason = cause.code ?? cause.message;
  const key = Object.hasOwn(prepareRefusals, reason) ? prepareRefusals[reason] : 'local_cutover_prepare_failed';
  if (reason === 'cutover_candidate_stale') write.literal(t('local_cutover_candidate_changed'));
  if (Object.hasOwn(lines, key)) write.literal(t(key));
  else write(t(key));
}

export const cutoverActions = Object.freeze({
  '--activate': 'prepare-activation',
  '--confirm': 'confirm-activation',
  '--abort': 'abort',
});

function writeCutoverState(state, { write, t }) {
  write.literal(lines[state]);
  if (state === 'verified') {
    write.literal('npx @cairn-ink/memory local-cutover --confirm');
    write(t('local_cutover_abort_before_confirm'));
    write.literal('npx @cairn-ink/memory local-cutover --abort');
  }
}

async function refuseChangedEntries(root, descriptor, context) {
  const changed = descriptor?.state === 'installed' ? await entriesNotExchangeable(root, descriptor).catch(() => []) : [];
  for (const { client, settings } of changed) {
    context.write(context.t('local_cutover_entries_changed', { client: client === 'claude' ? 'Claude Code' : 'Codex' }));
    context.write.literal(settings);
  }
  const choices = changed.length ? (await captureSettings(root).catch(() => ({ clients: {} }))).clients : {};
  if (changed.length) showEntriesBack(context, changed.map(tool => ({ ...tool, off: choices[tool.client]?.enabled === false })), { first: descriptor.migration?.cutover ? ['local-cutover --abort'] : [], last: ['setup --local'] });
  return changed.length > 0;
}

// This engine saves only for tools that were connected before the upgrade.
function noteLeftOutTools(descriptor, { write, t }) {
  for (const [client, label] of [['claude', 'Claude Code'], ['codex', 'Codex']]) {
    if (descriptor.clients[client] || !availableClient(client)) continue;
    write(t('local_cutover_left_out', { client: label }));
    for (const step of ['local-cutover --abort', 'setup --local --client ' + client, 'setup --local']) write.literal('npx @cairn-ink/memory ' + step);
  }
}

export async function installedCutoverState(root, descriptor) {
  const { migration } = descriptor;
  if (!migration?.cutover) return null;
  const [{ maintenanceFor }, { readActivation }] = await Promise.all([
    import('./local-cutover-reclaim.mjs'), import('./local-cutover-retirement.mjs'),
  ]);
  const { cutover } = migration, maintenance = maintenanceFor(root, cutover.id);
  const receipt = await readActivation(maintenance, cutover);
  let target;
  if (receipt?.phase === 'active') {
    const { captureStoreIdentity } = await cutoverImport('binding');
    target = captureTargetFor(cutover.sourcePath, cutover.attemptId);
    const { device, inode } = await captureStoreIdentity(target);
    if (receipt.target !== device + ':' + inode) throw new Error('cutover_target_changed');
  }
  return { state: receipt?.phase === 'active' ? 'active'
    : !receipt && migration.state === 'verified' && !cutover.aborting ? 'verified' : 'paused',
  canResumePrepare: !receipt && migration.state !== 'verified' && !cutover.aborting,
  canResumeConfirm: (!!receipt || cutover.aborting) && receipt?.phase !== 'active', maintenance, cutover, target, receipt,
  canAbortConfirm: ['staging', 'exchanging'].includes(receipt?.phase) };
}

const injectionNames = ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH'];
const daemonInjection = env => injectionNames.some(name => typeof env[name] === 'string' && env[name] !== '');

export async function activeCutoverTarget(root, descriptor) {
  return (await installedCutoverState(root, descriptor))?.target;
}

async function unactivatedLegacySource({ maintenance, cutover }) {
  const [{ hasCaptureActivation }, { legacySourceRetained }] = await Promise.all([
    import('./local-cutover-activation.mjs'), import('./local-cutover-retirement.mjs'),
  ]);
  return !await hasCaptureActivation(maintenance) && legacySourceRetained(cutover);
}

async function writePausedRecovery(root, descriptor, { write, t }, state) {
  if (descriptor?.migration?.state !== 'paused-recovery') return;
  state ??= await installedCutoverState(root, descriptor).catch(() => null);
  if (state?.canResumePrepare && await unactivatedLegacySource(state).catch(() => false)) {
    write(t('local_cutover_paused_recovery'));
  }
}

// Prepare met an activation receipt. Only the installer that saved this
// candidate can finish the confirmation. Another one can go back while the
// receipt still allows it.
async function writeActivationPending(root, { write, t }) {
  let line = 'paused';
  try {
    const descriptor = await readDescriptor(root, { allowV2: true });
    const current = await installedCutoverState(root, descriptor);
    if (current.state === 'active') line = 'active';
    else if (descriptor.migration.targetEngineId === (await readBundledCoreLocal()).engineId) {
      write(t('local_cutover_finishing'));
      return;
    } else if (current.canAbortConfirm) {
      write(t('local_cutover_stale_prepare'));
      return;
    }
  } catch { /* An unreadable state keeps the general pause. */ }
  write.literal(lines[line]);
}

// The refusal key for commands that need the active store while a cutover is
// verified, or its prepare was interrupted, and confirmation has not started:
// no activation receipt, no capture activation, no published activation
// target (it precedes every client switch) and the legacy store unretired.
// Any other state keeps the recovery refusal, so --abort is never suggested
// once confirmation has begun, even if its receipt was lost.
export async function pendingCutover(root, descriptor) {
  try {
    const state = await installedCutoverState(root, descriptor);
    if (!state || state.state === 'active' || state.canResumeConfirm || state.cutover.aborting) return null;
    if (!await unactivatedLegacySource(state)) return null;
    const step = descriptor.migration.state;
    if (step === 'verified') return 'local_cutover_pending';
    if (['staged', 'quiesced', 'backup-proved', 'migrated'].includes(step)) return 'local_cutover_interrupted';
    return null;
  } catch { return null; }
}

// macOS has no local daemon: each session runs its own stdio engine, and the
// daemon command reports the platform instead of JSON. Nothing is left to stop.
export function activeDaemonStopped(result) {
  if (result.code !== 0) return false;
  if (result.stdout === 'daemon_platform\n') return true;
  try { return !JSON.parse(result.stdout).still_running; }
  catch { return false; }
}

export async function runActiveDaemon(action, root, descriptor, providerCallLabels) {
  const target = await activeCutoverTarget(root, descriptor).catch(() => undefined);
  if (!target) throw new SetupError(await pendingCutover(root, descriptor) ?? 'local_recovery_required', 2);
  try {
    const { runDaemonCommand } = await cutoverImport('liveness');
    let stdout = '';
    const code = await runDaemonCommand([action, '--db', target], { write: text => { stdout += text; } });
    if (code === 0 && process.platform === 'linux' && providerCallLabels) {
      const { readProviderStatus } = await cutoverImport('providerStatus');
      const calls = await readProviderStatus(target);
      if (calls.length) stdout = JSON.stringify({ ...JSON.parse(stdout), provider_calls: calls,
        provider_call_labels: providerCallLabels }) + '\n';
    }
    return { code, stdout };
  } catch {
    // The legacy subprocess suppresses internal daemon diagnostics.
    return { code: 1, stdout: '' };
  }
}

export async function showKeylessProviderNotice(root, descriptor, { env, write, t }) {
  if (descriptor.state !== 'installed' || !descriptor.migration?.cutover || !Object.hasOwn(env, 'OPENAI_API_KEY')) return;
  if (!await activeCutoverTarget(root, descriptor).catch(() => undefined)) return;
  const { hasProviderConsent } = await import('./local-cutover-release.mjs');
  if (await hasProviderConsent(root, descriptor)) return;
  const { documentCardsReady } = await cutoverImport('provider');
  write.literal(t(documentCardsReady ? 'local_keyless_provider_ready' : 'local_keyless_provider_later'));
}

function writeTimelessRawNotice({ write, t }, count) {
  write.literal(t(count === 1 ? 'local_cutover_timeless_raw_one' : 'local_cutover_timeless_raw_many', { count }));
}

export async function showLegacyCutoverLimit(root, descriptor, context) {
  const { activationModelConfigured, assertSupportedLegacyContents } = await import('./local-cutover-release.mjs');
  const { withColdStoreLease } = await import('./local-cutover-lease.mjs');
  const { path } = descriptor.database;
  let count;
  try {
    const { keyed } = await activationModelConfigured(root, descriptor, context.env);
    if (keyed) return;
    count = await withColdStoreLease(path, async assertLease => {
      const timeless = await assertSupportedLegacyContents(path, { keyless: false });
      await assertLease();
      return timeless;
    });
  } catch {
    // Status leaves a running or unreadable legacy store alone.
    return;
  }
  if (count > 0) writeTimelessRawNotice(context, count);
}

export async function checkSetupProvider(root, descriptor, context, requestModel, { pending = false } = {}) {
  const { activationModelConfigured, chooseProviderConsent, recordProviderConsent } = await import('./local-cutover-release.mjs');
  try {
    const model = await activationModelConfigured(root, descriptor, context.env, requestModel);
    if (pending && model.recordConsent) {
      if ((await installedCutoverState(root, descriptor))?.state !== 'verified' ||
          descriptor.migration.targetEngineId !== (await readBundledCoreLocal()).engineId) {
        throw new SetupError('local_recovery_required', 2);
      }
      const consent = await chooseProviderConsent(root, descriptor, context, requestModel);
      if (!consent) return true;
      await withLocalLock(root, async () => {
        const current = await readDescriptor(root, { allowV2: true });
        if (JSON.stringify(current) !== JSON.stringify(descriptor)) throw new SetupError('local_recovery_required', 2);
        if ((await installedCutoverState(root, current))?.state !== 'verified' ||
            current.migration.targetEngineId !== (await readBundledCoreLocal()).engineId) {
          throw new SetupError('local_recovery_required', 2);
        }
        await recordProviderConsent(root, current, context, consent);
      });
    }
    return true;
  } catch (error) {
    if (error.code !== 'cutover_model_configured') throw error;
    context.write.literal(context.t('cutover_model_configured'));
    return false;
  }
}

export async function showInstalledCutover(root, descriptor, context, { retryPrepare = false, requestModel = false } = {}) {
  const { write } = context;
  let current;
  try { current = await installedCutoverState(root, descriptor); }
  catch {
    write.literal(lines.paused);
    return 2;
  }
  if (!current) return 2;
  if (retryPrepare && current.canResumeConfirm) {
    // A plain setup may verify the upgrade, but cannot resume publishing
    // capture hooks after an opt-out. Leave confirmation to the operator.
    if (!current.cutover.aborting && Object.values((await captureSettings(root)).clients).some(r => r.currentOnly)) {
      await writeActivationPending(root, context);
      return 2;
    }
    return runInstalledCutover(current.cutover.aborting ? 'abort' : 'confirm-activation', context,
      { expectedResume: { migration: descriptor.migration, receipt: current.receipt } });
  }
  if (retryPrepare && (current.canResumePrepare || current.state === 'verified')) {
    const manifest = await readBundledCoreLocal().catch(() => undefined);
    const reprepare = manifest && descriptor.migration.targetEngineId !== manifest.engineId &&
      await unactivatedLegacySource(current).catch(() => false);
    if (reprepare || current.canResumePrepare) {
      return runInstalledCutover('prepare-activation', context, { requestModel, reprepare: Boolean(reprepare) });
    }
  }
  if (retryPrepare && current.state === 'verified' && !await checkSetupProvider(root, descriptor, context, requestModel, { pending: true })) return 2;
  // Hooks and memory tools refuse everything until an interrupted setup is finished.
  if (current.state === 'active' && (descriptor.state === 'pending' || descriptor.state === 'installed' &&
      await optionalJSON(join(current.maintenance, 'repair.json')).catch(() => true) !== undefined)) {
    write(context.t('local_setup_unfinished'));
    write.literal('npx @cairn-ink/memory setup --local');
    return 2;
  }
  const refused = current.state !== 'active' && await refuseChangedEntries(root, descriptor, context);
  if (!refused) {
    if (current.state === 'verified') noteLeftOutTools(descriptor, context);
    writeCutoverState(current.state, context);
    if (current.state === 'paused') await writePausedRecovery(root, descriptor, context, current);
  }
  if (current.state !== 'active') {
    await noteUnsavedConversations(root, context).catch(() => {});
    return current.state === 'paused' || refused && retryPrepare ? 2 : 0;
  }
  // The engine serves MCP in-process when injected Node or loader settings
  // would otherwise reach the shared daemon (daemon-entry.mjs daemonSkipped).
  if ((context.platform ?? process.platform) === 'linux' && daemonInjection(context.env ?? process.env)) {
    write(context.t('local_mcp_in_process'));
  }
  const bundled = (await readBundledCoreLocal().catch(() => undefined))?.engineId;
  // The hooks and the memory tools start with the Node that setup found. An update of Node can remove it.
  const nodeOK = await executableNode(descriptor.node);
  if (!nodeOK) write(context.t('local_status_node_missing'));
  const missing = [];
  for (const [client, label] of [['claude', 'Claude Code'], ['codex', 'Codex']]) {
    const journal = await optionalJSON(join(current.maintenance, `capture-${client}.json`));
    if (journal?.attempt !== current.cutover.attemptId ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(journal.generation ?? '')) {
      // This engine cannot save for a tool that was connected later. Setup says so too.
      // Hooks read only the binding: without the journal, an armed one can still save. Then nothing is said here.
      if (descriptor.clients[client] && !(await generations(join(root, 'capture', client))).length) {
        const chosen = await currentSavingStatus(root, client, context);
        showCapture(client, { status: 'disabled' }, context);
        if (chosen) write(context.t('local_capture_client_added', { client: label }));
      }
      continue;
    }
    const binding = await optionalJSON(join(root, 'capture', client, 'core-' + journal.generation, 'binding.json'));
    const armed = binding?.phase === 'armed';
    // A hook from an earlier installer cannot read the choice. It saves until its binding is staged.
    const earlier = armed && !(bundled && binding.executable?.startsWith(join(root, 'engine', bundled)));
    const enabled = await currentSavingStatus(root, client, earlier ? { ...context, write: { literal() {} } } : context);
    if (earlier && enabled === false) {
      write(context.t('local_capture_disable_interrupted', { client: label }));
      continue;
    }
    if (enabled === undefined && !earlier) continue;
    if (enabled === false || !armed) {
      showCapture(client, { status: 'disabled' }, context);
      continue;
    }
    if (!nodeOK) {
      showCapture(client, { status: 'blocked', reason: 'runtime_unavailable' }, { ...context, advice: [] });
      continue;
    }
    if (await clientBlocked(client, context, { saving: true, sourceRoot: binding.sourceRoot })) continue;
    // Setup records that it turned saving on. Without that record nothing is known about what the settings should hold.
    const chosen = await captureSettings(root).then(({ clients }) => clients[client]?.enabled === true, () => true);
    if (chosen && await entriesMissing(journal, join(root, 'capture', client, 'core-' + journal.generation), binding.executable).catch(() => false)) {
      showCapture(client, { status: 'blocked', reason: 'configuration_changed' }, { ...context, advice: [] });
      write(context.t('local_capture_entries_missing', { client: label }));
      write.literal(journal.settings);
      missing.push(await entriesReturn(root, current.maintenance, client, descriptor.node));
      continue;
    }
    const skippedOverLimitRecords = await captureSkippedOverLimitRecords(root, client);
    const unsupported = await codexUnsupported(join(dirname(binding.executable), '../..'), client, context);
    const check = client === 'codex' && !unsupported ?
      await currentCodexCheck(binding, descriptor.node, context, join(root, 'capture', client, 'core-' + journal.generation)) : undefined;
    const folder = await replacedFolder(root, client, binding);
    if (unsupported) {
      showCapture(client, { status: 'active' }, { ...context, unsupported, folder }, skippedOverLimitRecords);
    } else if (folder || check && check.status !== 'qualified') {
      showCapture(client, { status: 'active', qualification: check ?? { status: 'qualified' } }, { ...context, folder }, skippedOverLimitRecords);
    } else if (skippedOverLimitRecords > 0) {
      write(`${label} ${context.t('local_capture_skipped_over_limit_records', { count: skippedOverLimitRecords })}`);
    }
    if (client === 'codex') await showUnsavedCodex(root, { ...context, unsupported });
    else if (!folder) await showStoppedClaude(root, context);
    if (check?.diagnostics) {
      if (!folder && check.diagnostics.skips >= 3) write(context.t('local_capture_codex_skips'));
      // The text about the last kind promises that new conversations are saved. An update does not bring back a folder.
      for (const kind of folder ? ['refused'] : ['format', 'refused', ...(check.status === 'changed' ? [] : ['stopped'])]) {
        const count = check.diagnostics[kind];
        if (count > 0) write(context.t('local_capture_codex_' + kind, { count }));
      }
    }
    const failure = await optionalJSON(join(root, 'capture', client, 'core-' + journal.generation, 'last-model-failure.json'));
    if (/^[a-z_]{1,64}$/u.test(failure?.code ?? '')) {
      write(`${label} capture archived Raw without saving memories for a chunk (${failure.code}).`);
    }
  }
  if (missing.length) showEntriesBack(context, missing);
  return 0;
}

async function optionalJSON(path) {
  try { return await boundedJSON(path, 65536, { privateFile: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function runFreshCutover(fresh, context, requestModel) {
  const { write, t } = context;
  const run = action => runInstalledCutover(action, { ...context, freshPrivacyShown: true },
    { fresh, requestModel: action === 'prepare-activation' && requestModel });
  if (await run('prepare-activation') === 0 && await run('confirm-activation') === 0) {
    if (fresh.optIn) for (const { client, qualification } of fresh.capture) {
      showCapture(client, { status: 'active', qualification }, context);
    }
    write(t('local_fresh_active'));
    return 0;
  }
  const code = await run('abort');
  if (code) return code;
  write(t('local_fresh_kept_legacy'));
  if (fresh.optIn) {
    for (const { client } of fresh.capture) showCapture(client, { status: 'disabled' }, context);
    const prepared = await captureReady(fresh.root, fresh.capture, context, { handoffOnly: true });
    write(t(prepared ? 'local_capture_prepared' : 'local_capture_use_setup'));
    return 2;
  }
  // An explicit request on a brand-new root starts with legacy hooks.
  // A concurrent config off may have removed them before prepare took its lock.
  if (fresh.requireActiveCapture && !await captureReady(fresh.root, fresh.capture, context)) {
    const { clients } = await captureSettings(fresh.root);
    const off = fresh.capture.some(({ client }) => clients[client]?.enabled === false);
    write(t(off && !Object.values(clients).some(r => r.currentOnly) ? 'local_capture_legacy_off' : 'local_capture_retry'));
    return 2;
  }
  write(t('local_next_finish_upgrade'));
  write.literal('npx @cairn-ink/memory setup --local');
  return 0;
}

// A finished upgrade also leaves the previous engine's records disabled.
async function noteUnfinishedUpgrade(root, context) {
  const descriptor = await readDescriptor(root, { allowV2: true });
  if ((await installedCutoverState(root, descriptor))?.state !== 'active') await noteUnsavedConversations(root, context);
}

export async function runInstalledCutover(action, context, { requestModel = false, reprepare = false, fresh, expectedResume } = {}) {
  const { env, platform, write, t } = context;
  if (action !== 'abort' && !['linux', 'darwin'].includes(platform ?? process.platform)) {
    if (action === 'prepare-activation') write(t('local_cutover_platform'));
    else write.literal(lines.paused);
    return 2;
  }
  let root;
  try {
    root = fresh?.root ?? await localRoot(env);
    if (action === 'prepare-activation') {
      const { turnOffCapture } = await import('./local-cutover-capture-repair.mjs');
      if (await turnOffCapture(root, context)) return 2;
    }
    if (!fresh && action !== 'abort' && await refuseChangedEntries(root, await readDescriptor(root, { allowV2: true }), context)) {
      await noteUnfinishedUpgrade(root, context).catch(() => {});
      return 2;
    }
    const manifest = action === 'abort' ? undefined : await readBundledCoreLocal();
    const { runLocalCutover } = await import('./local-cutover.mjs');
    if (action === 'prepare-activation' && reprepare) {
      // Let the normal prepare path stage the candidate and handle consent from the restored descriptor.
      await runLocalCutover({ root, manifest, action: 'reclaim-stale-prepare', env, platform, context });
      write.literal(context.t('local_cutover_reprepare'));
    }
    const result = await runLocalCutover({ root, manifest, action, env, platform, context, requestModel, fresh, expectedResume,
      ...(action === 'prepare-activation' && {
        stageCandidate: async ({ descriptor, updateChild }) => {
          try {
            const installed = await installEngine({ root, engineId: manifest.engineId, node: descriptor.node,
              references: descriptor.migration ? [descriptor.migration.targetEngineId] : [],
              candidate: true, env, onChild: ({ kind, pid }) => updateChild(kind === 'npm' ? pid : null) });
            if (installed.engineId !== manifest.engineId) throw new Error('cutover_candidate_changed');
          } finally {
            await updateChild(null);
          }
        },
      }) });
    if (fresh) {
      const expected = { 'prepare-activation': 'verified', 'confirm-activation': 'active', abort: 'aborted' };
      return result.state === expected[action] ? 0 : 2;
    }
    if (result.state === 'verified') noteLeftOutTools(await readDescriptor(root, { allowV2: true }), context);
    writeCutoverState(result.state, context);
    if (result.state !== 'active') await noteUnsavedConversations(root, context).catch(() => {});
    else if (action === 'confirm-activation') {
      // Hooks save for a tool whose binding is armed, unless the person turned it off.
      const folderOf = async client => {
        const [armed] = await generations(join(root, 'capture', client));
        if (armed && await currentSavingStatus(root, client, { ...context, write: { literal() {} } })) return replacedFolder(root, client, armed.binding);
      };
      const [claude, codex] = await Promise.all(['claude', 'codex'].map(client => folderOf(client).catch(() => {})));
      if (claude) showCapture('claude', { status: 'active' }, { ...context, folder: claude });
      await checkUpgradedCodex(root, { ...context, folder: codex }).catch(() => {});
    }
    return 0;
  } catch (error) {
    if (error.key === 'local_lock_stale') {
      write(t(error.key));
      write.literal('rm -- ' + shellArgument(error.params.path));
      return 2;
    }
    if (fresh && action !== 'abort') return 2;
    if (fresh && ['cutover_client_changed', 'cutover_client_unavailable'].includes((error.cause ?? error).code)) {
      writePrepareRefusal(error, context);
      const client = (error.cause ?? error).missingClient;
      write.literal('npx @cairn-ink/memory setup --local' + (client ? ' --client ' + client : ''));
      await noteUnfinishedUpgrade(root, context).catch(() => {});
      return 2;
    }
    if (error.key === 'cutover_timeless_raw') {
      writeTimelessRawNotice(context, error.params.timeless);
    } else if (error.key === 'codex_lock_empty') {
      write(t('codex_lock_empty'));
      write.literal('rm -- ' + shellArgument(error.params.path));
    } else if (action === 'prepare-activation') {
      if ((error.cause ?? error).code === 'cutover_activation_pending') await writeActivationPending(root, context);
      else writePrepareRefusal(error, context);
    } else {
      const refusal = error.params?.code ?? error.code;
      const status = Object.hasOwn(lines, refusal) ? refusal : 'paused';
      const line = lines[action === 'abort' && status === 'cutover_model_configured' ? 'cutover_model_configured_abort' : status];
      write.literal(typeof line === 'function' ? line(t) : line);
    }
    if (root && (error.cause ?? error).code !== 'cutover_candidate_stale') {
      const descriptor = await readDescriptor(root, { allowV2: true }).catch(() => null);
      await writePausedRecovery(root, descriptor, context);
    }
    if (root) await noteUnfinishedUpgrade(root, context).catch(() => {});
    return 2;
  }
}
