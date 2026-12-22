import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { lstat, readdir } from 'node:fs/promises';
import { codexHome } from './codex.mjs';
import { claudeCapabilities, observedVector, readClaudeServers, registerClaude } from './local-claude.mjs';
import { codexCapabilities, inspectLocalCodexServers, recoverCutoverCodexLock, registerCodex } from './local-codex.mjs';
import { activateCapture, stageStore } from './local-cutover-activation.mjs';
import { captureTargetFor } from './local-cutover-journal.mjs';
import { cutoverRefusal as refuse, withColdStoreLease } from './local-cutover-lease.mjs';
import { maintenanceFor, removeActivationBackup } from './local-cutover-reclaim.mjs';
import { beginActivation, retireLegacy } from './local-cutover-retirement.mjs';
import { canonicalPath, descriptorContents, parseStrictJSON, readDescriptor, writeDescriptor, requireLocalLock, sameVector, withLocalLock } from './local-descriptor.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';
import { checkLauncher, ensureLauncher } from './local-launcher.mjs';
import { SetupError } from './errors.mjs';

const { checkedPath, privateRead, privateRemove, privateWrite, syncDirectory } = await cutoverImport('state');
const { captureStoreIdentity } = await cutoverImport('binding');
const { pinColdFile } = await cutoverImport('paths');
const { documentCardsReady, localProviderConsentFile,
  localModelKey, localProviderConsentText, localProviderConsentVersion } = await cutoverImport('provider');

export function activationVector(descriptor, target, engineId = descriptor.migration?.targetEngineId, node = descriptor.node) {
  return { engineId, node, databasePath: target, ownerId: descriptor.ownerId, projectId: descriptor.projectId };
}

export async function checkActivationClients({ root, descriptor, env, context, target, resume = false, rollback = false }) {
  const { runClaude, inspection, t } = context ?? {};
  // Candidate commands would be stale after auto-abort. Keep the consent
  // writer live and suppress only the provisional registration snippets.
  const quiet = () => {};
  const write = context?.freshCutover && target && !rollback ? Object.assign(quiet, { literal: quiet }) : context?.write;
  if (typeof write !== 'function' || typeof t !== 'function') throw refuse('cutover_arguments');
  const clients = [];
  for (const [name, record] of Object.entries(descriptor.clients)) {
    if (!record) continue;
    const candidate = activationVector(descriptor, target);
    const previous = rollback ? candidate : record.vector;
    const desired = rollback ? record.vector : candidate;
    let entry, register;
    if (name === 'claude') {
      if (record.home !== await canonicalPath(env.HOME || homedir()) || typeof runClaude !== 'function' ||
          !await claudeCapabilities(runClaude)) throw refuse('cutover_client_unavailable');
      entry = (await readClaudeServers(record.home, { includeLaunchOptions: true }))['cairn-local'];
      register = () => registerClaude({ root, home: record.home, checkpoint: { previous, desired }, run: runClaude,
        write, t, allowCoreLocal: true });
    } else {
      if (dirname(record.configPath) !== await canonicalPath(codexHome(env)) ||
          !await codexCapabilities(env)) throw refuse('cutover_client_unavailable');
      if (resume) await recoverCutoverCodexLock(dirname(record.configPath), root);
      entry = (await inspectLocalCodexServers({ ...inspection, home: dirname(record.configPath), env,
        includeLaunchOptions: true })).find(item => item.name === 'cairn-local');
      register = () => registerCodex({ root, checkpoint: { previous, desired, destination: record.configPath },
        env, inspection, capable: true, write, t, allowCoreLocal: true, cutover: true });
    }
    if (entry?.customEnvironment) throw refuse('cutover_model_configured');
    if (entry?.enabled === false) throw refuse('cutover_client_changed');
    const observed = observedVector(root, entry, true);
    const installed = resume && sameVector(observed, desired);
    if (!entry && !resume) throw Object.assign(refuse('cutover_client_changed'), { missingClient: name });
    if (!installed && !sameVector(observed, previous) && !(resume && !entry)) throw refuse('cutover_client_changed');
    clients.push({ name, installed, register });
  }
  return clients;
}

function providerConsentPath(root, descriptor) {
  const cutover = descriptor?.migration?.cutover;
  return cutover && join(maintenanceFor(root, cutover.id), localProviderConsentFile);
}

export async function readProviderConsentVersion(root, descriptor) {
  const path = providerConsentPath(root, descriptor);
  if (!path) return 0;
  const text = await privateRead(path, { missing: true });
  const version = localProviderConsentVersion(text, descriptor.ownerId, descriptor.projectId);
  if (version === null) throw refuse('cutover_model_configured');
  return version;
}

export async function hasProviderConsent(root, descriptor) {
  return (await readProviderConsentVersion(root, descriptor)) > 0;
}

export function showProviderDisclosure({ write, t }, recordConsent) {
  write(t('local_privacy') + (recordConsent ? '\n' + t('local_provider_consent_v2') : ''));
}

export async function chooseProviderConsent(root, descriptor, context, requestModel) {
  const { recordConsent } = await activationModelConfigured(root, descriptor, context.env, requestModel);
  if (!recordConsent) return 0;
  const { write, t, prompt, interactive, agreeCardEmbeddings } = context;
  if (context.freshPrivacyShown) write(t('local_provider_consent_v2'));
  else showProviderDisclosure(context, true);
  if (agreeCardEmbeddings) return 2;
  if (!interactive) {
    (write.literal ?? write)(t('local_provider_agree_hint'));
    return 1;
  }
  const answer = await prompt(t('local_provider_agree_prompt'), { eof: '' });
  return /^(?:y|yes)$/iu.test((answer ?? '').trim()) ? 2 : 1;
}

export async function showProviderAgreementAfterUpgrade(root, descriptor, context, requestModel) {
  const { agreeCardEmbeddings, env, write, t } = context;
  if (requestModel && agreeCardEmbeddings && localModelKey(env, 'presence') &&
      await readProviderConsentVersion(root, descriptor) === 1) {
    (write.literal ?? write)(t('local_provider_agree_after_upgrade'));
  }
}

export async function recordProviderConsent(root, descriptor, { write, t, freshPrivacyShown }, requestedVersion = 2) {
  requireLocalLock(root);
  const path = providerConsentPath(root, descriptor);
  const version = await readProviderConsentVersion(root, descriptor);
  if (version >= requestedVersion) return;
  const text = localProviderConsentText(descriptor.ownerId, descriptor.projectId, requestedVersion);
  await privateWrite(path, text, { exclusive: version === 0, async checkpoint(phase) {
    if (phase === 'temporary-written' && await readProviderConsentVersion(root, descriptor) !== version) {
      throw refuse('cutover_model_configured');
    }
  } });
  if (await readProviderConsentVersion(root, descriptor) !== requestedVersion) throw refuse('cutover_model_configured');
  if (!freshPrivacyShown) write(t('local_provider_restart'));
}

export async function purgeProviderConsent(root, descriptor) {
  requireLocalLock(root);
  if (await readProviderConsentVersion(root, descriptor)) await privateRemove(providerConsentPath(root, descriptor));
}

async function removableConsent(root, descriptor) {
  const path = providerConsentPath(root, descriptor);
  if (!path) return;
  const directory = dirname(path);
  // The consent leaf and the maintenance directory must both be private
  // ordinary entries. In particular, never resolve a symlinked directory.
  const maintenance = await checkedPath(directory, { directory: true, missing: true });
  const leaf = maintenance && await checkedPath(path, { missing: true });
  return { path, directory, leaf };
}

export async function canWithdrawProviderConsent(root, descriptor) {
  try { return Boolean(await removableConsent(root, descriptor)); }
  catch { return false; }
}

export async function withdrawProviderConsent(root, { env, write, t }) {
  const absent = () => { write(t('local_provider_withdraw_absent')); return 0; };
  try { await lstat(root); }
  catch (error) { if (error.code === 'ENOENT') return absent(); throw error; }
  return withLocalLock(root, async () => {
    const descriptor = await readDescriptor(root, { allowV2: true }).catch(() => null);
    if (!providerConsentPath(root, descriptor)) {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => {
        throw new SetupError('local_provider_withdraw_unconfirmed', 2);
      });
      if (entries.some(entry => entry.name.startsWith('.cutover-') && (entry.isDirectory() || entry.isSymbolicLink()))) {
        throw new SetupError('local_provider_withdraw_unconfirmed', 2);
      }
      return absent();
    }
    try {
      const { path, directory, leaf } = await removableConsent(root, descriptor);
      if (!leaf) return absent();
      await privateRemove(path);
      await syncDirectory(directory);
    } catch {
      throw new SetupError('local_provider_withdraw_failed', 2);
    }
    const { installedCutoverState } = await import('./local-cutover-command.mjs');
    const cutover = await installedCutoverState(root, descriptor).catch(() => null);
    if (cutover?.state === 'active') {
      write(t('local_provider_withdraw_deleted'));
      write(t('local_provider_withdraw_in_flight'));
    } else {
      write(t('local_provider_withdraw_pending_deleted'));
      write(t('local_provider_withdraw_pending_engine'));
    }
    if (localModelKey(env, 'presence')) write(t('local_provider_withdraw_key'));
    return 0;
  });
}

export async function hasLegacyProviderConfiguration(root) {
  for (const client of ['claude', 'codex']) {
    const text = await privateRead(join(root, 'capture', client, 'installation.json'), { missing: true });
    if (text === undefined) continue;
    const { request } = parseStrictJSON(text);
    if (!request || request.interpretationConsent) return true;
  }
  return false;
}

export async function activationModelConfigured(root, descriptor, env, requestModel = false) {
  const offered = requestModel && localModelKey(env, 'presence');
  const version = await readProviderConsentVersion(root, descriptor);
  const consented = version > 0;
  if (((consented || offered) && !documentCardsReady) || await hasLegacyProviderConfiguration(root)) {
    throw refuse('cutover_model_configured');
  }
  return { keyed: consented || offered, recordConsent: offered && version < 2 };
}

export async function assertSupportedLegacyContents(path, { keyless = true, fresh } = {}) {
  const file = pinColdFile(path);
  if (fresh) {
    if (fresh.identity !== [file.stat.dev, file.stat.ino].join(':')) throw refuse('cutover_store_changed');
    const { assertNoLegacySiblings } = await import('./local-cutover-retirement.mjs');
    await assertNoLegacySiblings(path);
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file.path, { readOnly: true });
  let timeless = 0;
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN');
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
    // An earlier model configuration can have left user content behind,
    // even if neither client has a provider key configured now.
    const unsupported = ['private_cards', 'card_notes', 'session_episodes', 'staged_capture_evidence',
      'assets', 'method_packages', 'role_profiles'];
    if (fresh) unsupported.push('memories', 'raw_conversations', 'raw_messages', 'raw_parts');
    for (const table of unsupported) {
      if (exists.get(table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
        throw refuse('cutover_legacy_content_unrepresentable');
      }
    }
    if (exists.get('raw_messages')) {
      // Before the local range index, receive time could stand in for event
      // time. A stored timestamp alone cannot prove those sessions are timed.
      const hasRanges = exists.get('local_raw_session_ranges');
      timeless = db.prepare(`SELECT count(*) AS total FROM raw_conversations c
        ${hasRanges ? `LEFT JOIN local_raw_session_ranges r
          USING (owner_id, scope, project_id, client, session_key)` : ''}
        WHERE EXISTS (SELECT 1 FROM raw_messages m WHERE m.conversation_id = c.id
          ${hasRanges ? 'AND (r.session_key IS NULL OR r.unknown_time = 1 OR m.occurred_at IS NULL)' : ''})`).get().total;
    }
  } finally { db.close(); }
  file.check();
  if (keyless && timeless > 0) {
    throw new SetupError('cutover_timeless_raw', 2, { timeless });
  }
  return timeless;
}

export async function confirmActivation({ root, maintenance, descriptor, manifest, env, context,
  receipt, drain, reattest, proveRetired, onCheckpoint }) {
  const { cutover } = descriptor.migration;
  const target = captureTargetFor(cutover.sourcePath, cutover.attemptId);
  await checkLauncher(root, maintenance);
  // Measure the exact publication before switching any clients. Abort still
  // needs the original engine and registration receipts until retirement.
  const active = structuredClone(descriptor);
  active.engine = { id: descriptor.migration.targetEngineId, package: manifest.package.name,
    packageVersion: manifest.package.version, sha256: manifest.archive.sha256 };
  for (const client of Object.values(active.clients)) {
    if (client) client.vector = activationVector(descriptor, target);
  }
  descriptorContents(root, active);
  const clients = await checkActivationClients({ root, descriptor, env, context, target,
    resume: !!receipt });
  const notify = state => onCheckpoint(state, structuredClone(cutover));
  const { captureSettings, mayEnable } = await import('./local-capture.mjs');
  const settings = await captureSettings(root);
  const captureClients = [];
  for (const { name } of clients) {
    if (await privateRead(join(maintenance, name + '.json'), { missing: true }) !== undefined) captureClients.push(name);
    else if (settings.clients[name]?.currentOnly && settings.clients[name].enabled && !settings.clients[name].retry) throw refuse('cutover_capture_pending');
  }
  const handoff = (client, stagedStore, checkSource, stageOnly) => activateCapture({
    root, maintenance, descriptor, manifest, client, reattest: checkSource, stagedStore, stageOnly, onCheckpoint,
  });

  if (!receipt || receipt.phase === 'staging') {
    drain();
    await withColdStoreLease(cutover.sourcePath, async assertLease => {
      const checkSource = () => reattest(assertLease);
      await checkSource();
      if (!receipt) {
        receipt = await beginActivation(maintenance, cutover, context.freshCutover);
        await notify('activation-staging');
      }
      const stagedStore = await stageStore(cutover, checkSource);
      await notify('activation-target-published');
      for (const client of captureClients) await handoff(client, stagedStore, checkSource, true);
    });
  }

  // Probe the verified bytes until retirement and reclamation are complete.
  // Once activated, legitimate MCP writes can change those bytes.
  const preCommit = receipt.phase === 'staging' || receipt.phase === 'exchanging' ||
    receipt.phase === 'sealed';
  const identity = preCommit ? (await stageStore(cutover)).identity : await captureStoreIdentity(target);
  const targetIdentity = [identity.device, identity.inode].join(':');
  const checkTarget = async () => {
    const current = await captureStoreIdentity(target);
    if (current.device !== identity.device || current.inode !== identity.inode) throw refuse('cutover_target_changed');
  };
  for (const { name, installed, register } of clients) {
    if (installed) continue;
    await checkTarget();
    if (await register() !== 'done') throw refuse('cutover_client_unavailable');
    await notify('activation-mcp-' + name);
  }
  // Leave the legacy pathname and backup in place until both native CLIs
  // verify their new vectors. Keep write authority gated until the cold-store
  // proof succeeds, so a late legacy write can still be rolled back safely.
  await checkLauncher(root, maintenance);
  const advance = await retireLegacy({ maintenance, cutover, receipt, targetIdentity, drain, reattest, proveRetired,
    onCheckpoint, fresh: context.freshCutover, beforeSeal: () => checkLauncher(root, maintenance) });
  if (receipt.phase === 'sealed') {
    await checkLauncher(root, maintenance);
    await removeActivationBackup(maintenance, cutover.attemptId);
    await notify('activation-backup-removed');
    await advance('reclaimed', 'activation-reclaimed');
  }
  for (const client of captureClients) {
    const enabled = mayEnable(settings, client, { current: true, live: true });
    await handoff(client, { target, identity }, checkTarget, !enabled);
  }
  await checkLauncher(root, maintenance);
  if (receipt.phase !== 'active') await advance('active', 'activation-active');
  if (descriptor.engine.id !== active.engine.id) await writeDescriptor(root, active);
  await ensureLauncher(root, maintenance);
  return { state: 'active', targetPath: target };
}
