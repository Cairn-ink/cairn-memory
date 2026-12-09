import { SetupError } from './errors.mjs';
import { observedVector, registerClaude } from './local-claude.mjs';
import { checkCodexLock, registerCodex } from './local-codex.mjs';
import { dirname, join } from 'node:path';
import { beginOperation, executableFor, ownedLocalTree, readDescriptor, recordClient, sameVector, withLocalLock, writeDescriptor } from './local-descriptor.mjs';
import { finishCaptureSetup } from './local-capture.mjs';
import { checkCoreLocalConfig, engineBaseId, installEngine, readBundledCoreLocal } from './local-engine.mjs';
import { coreLocalEngineIdPattern } from './local-engine-generation.mjs';
import { activeCutoverTarget, activeDaemonStopped, runActiveDaemon } from './local-cutover-command.mjs';
import { maintenanceFor } from './local-cutover-reclaim.mjs';
import { activeVector } from './local-cutover-journal.mjs';
import { assertTombstone } from './local-cutover-retirement.mjs';
import { repairActiveCapture } from './local-cutover-capture-repair.mjs';
import { chooseProviderConsent, recordProviderConsent, showProviderAgreementAfterUpgrade, showProviderDisclosure } from './local-cutover-release.mjs';
import { readLocalRepair, upgradeLocalCardVectors } from './local-card-vector-upgrade.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';

const clients = ['claude', 'codex'];
const label = client => client === 'claude' ? 'Claude Code' : 'Codex';
const recovery = () => new SetupError('local_recovery_required', 2);

function beforeSwitch(checkpoint, intent) {
  if (checkpoint.previous && intent?.to === checkpoint.desired.engineId) {
    return { ...checkpoint.previous, engineId: intent.from };
  }
  return null;
}

export async function reattachActiveLocal(options, selection, { root, descriptor, destinations, states }, context, requestModel = false) {
  const { write, t, interactive, prompt, env, runClaude, inspection, progress = {} } = context;
  const { documentCardsReady } = await cutoverImport('provider');
  if ((!documentCardsReady && Object.hasOwn(env, 'OPENAI_API_KEY')) || options.project !== undefined) {
    throw new SetupError('local_option_invalid', 2);
  }
  let selected = [...(descriptor.operation?.clients ?? [])];
  if (descriptor.operation) {
    if (descriptor.operation.kind !== 'setup' || (selection.client && selected.some(client => client !== selection.client)))
      throw recovery();
  } else for (const client of clients) {
    if (!states[client].available || (selection.client && selection.client !== client)) continue;
    if (interactive) {
      const answer = (await prompt(t('connect_' + client))).trim();
      if (!/^(?:y|yes)$/iu.test(answer) && (client !== 'claude' || answer)) continue;
    }
    selected.push(client);
  }
  if (!selected.length) { showProviderDisclosure(context, false); write(t('local_done')); return 0; }
  for (const client of selected) {
    const checkpoint = descriptor.operation?.checkpoints[client];
    if (!states[client].available || states[client].localUnknown ||
        (checkpoint && checkpoint.destination !== destinations[client])) throw recovery();
  }
  if (selected.includes('codex')) await checkCodexLock(dirname(destinations.codex));
  let repair = await readLocalRepair(root, descriptor);
  const old = descriptor.migration.targetEngineId;
  const intent = repair.engineSwitch;
  if (intent && (repair.pendingUpgrade || Object.keys(intent).length !== 3 || intent.version !== 1 ||
      typeof intent.from !== 'string' || typeof intent.to !== 'string' ||
      !coreLocalEngineIdPattern.test(intent.from) || !coreLocalEngineIdPattern.test(intent.to) ||
      (intent.from !== old && intent.to !== old))) throw recovery();
  const manifest = await readBundledCoreLocal();
  const preferred = intent?.to ?? old;
  const candidate = engineBaseId(preferred) === manifest.engineId ? preferred : manifest.engineId;
  const observed = Object.fromEntries(clients.map(client => [client, observedVector(root, states[client].entry, true)]));
  const outside = clients.filter(client => !selected.includes(client) &&
    observed[client] && activeVector(descriptor, observed[client]));
  let verified;
  if (outside.length && (selection.client || !descriptor.operation)) {
    // A failed verification can also switch generations. Probe without
    // allowing installEngine to allocate a repair generation in this case.
    if (candidate === old && (!descriptor.node || descriptor.node === process.execPath)) {
      await ownedLocalTree(root);
      verified = await checkCoreLocalConfig({ appDirectory: join(root, 'engine', old, 'app'),
        manifest, engineId: old, node: process.execPath }).catch(() => undefined);
      if (verified) verified = { engineId: old, sha256: manifest.archive.sha256 };
    }
    if (!verified) {
      for (const client of outside) write(t('local_status_client', { client: label(client) }));
      throw new SetupError('local_operation_pending', 2);
    }
  }
  async function readCurrent(expected = descriptor) {
    const current = await readDescriptor(root, { allowV2: true });
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw recovery();
    const observed = await readLocalRepair(root, current);
    if (observed.fence !== repair.fence || observed.journal !== repair.journal) throw recovery();
    return current;
  }
  if (repair.upgradeFence && !repair.pendingUpgrade) {
    await withLocalLock(root, async () => upgradeLocalCardVectors(root, await readCurrent(), context, { resumeOnly: true }));
    repair = await readLocalRepair(root, descriptor);
  }
  const { pendingUpgrade } = repair;
  const consent = intent || pendingUpgrade ? 0 : await chooseProviderConsent(root, descriptor, context, requestModel);
  if (!consent && !intent) showProviderDisclosure(context, false);
  progress.localOperation = true;
  progress.localAction = 'setup';
  const result = await withLocalLock(root, async onChild => {
    const current = await readCurrent();
    const { migration, database } = current;
    const target = await activeCutoverTarget(root, current);
    if (!target) throw recovery();
    await assertTombstone(database.path);
    const references = new Set([old, ...(intent ? [intent.from, intent.to] : [])]);
    for (const client of clients) {
      const checkpoint = current.operation?.checkpoints[client];
      for (const vector of [checkpoint?.previous, checkpoint?.desired, current.clients[client]?.vector, observed[client]]) {
        if (vector) references.add(vector.engineId);
      }
    }
    let installed = verified;
    if (!installed) {
      try {
        installed = await installEngine({ root, node: process.execPath, candidate: true,
          engineId: candidate, references,
          env, write, t, onChild: ({ kind, pid }) => onChild(kind === 'npm' ? pid : null) });
      } finally { await onChild(null); }
    }
    progress.local_engine = true;
    const next = installed.engineId;
    const restart = current.operation && (current.node !== process.execPath || next !== old);
    const desired = { engineId: next, node: process.execPath, databasePath: target,
      ownerId: current.ownerId, projectId: current.projectId };
    const previous = {};
    let switchIntent = intent;
    if (restart) {
      const expected = { ...desired, engineId: old, node: current.node };
      const { checkpoints, clients: earlierClients } = current.operation;
      const earlierDesired = checkpoints[earlierClients[0]].desired;
      if (outside.length) {
        selected = clients.filter(client => selected.includes(client) || outside.includes(client));
        if (outside.includes('codex')) await checkCodexLock(dirname(destinations.codex));
      }
      if (pendingUpgrade || clients.some(client => current.clients[client] && !selected.includes(client))) throw recovery();
      for (const client of selected) {
        const checkpoint = checkpoints[client];
        const receipt = current.clients[client];
        if ((checkpoint && !sameVector(checkpoint.desired, expected)) ||
            (receipt && (!sameVector(receipt.vector, expected) || (receipt.home ?? receipt.configPath) !== destinations[client])) ||
            (checkpoint?.previous && (intent?.to !== old ||
              !sameVector(checkpoint.previous, { ...expected, node: checkpoint.previous.node })))) throw recovery();
        const prior = checkpoint && beforeSwitch(checkpoint, intent);
        previous[client] = sameVector(observed[client], prior) ? prior : checkpoint?.desired ?? receipt?.vector ?? earlierDesired;
      }
      const sources = new Set(Object.values(previous).map(vector => vector.engineId));
      const from = [...sources].find(id => id !== old) ?? old;
      // A fence must stay bound to the descriptor on either side of publication.
      // It can retain only one source generation for all previous vectors.
      if (sources.size > 1 || (from !== old && next !== old)) throw new SetupError('local_operation_pending', 2);
      switchIntent = { version: 1, from, to: next };
    }
    if (!intent) {
      await upgradeLocalCardVectors(root, current, context, { resumeOnly: consent !== 2 });
      if (pendingUpgrade) await showProviderAgreementAfterUpgrade(root, current, context, requestModel);
    }
    const maintenance = maintenanceFor(root, migration.cutover.id);
    const intentPath = join(maintenance, 'repair.json');
    if (!current.operation || restart) {
      if (restart || (intent && next !== intent.to)) {
        const { privateWrite } = await cutoverImport('state');
        switchIntent = restart ? switchIntent : { version: 1, from: old, to: next };
        await privateWrite(intentPath, JSON.stringify(switchIntent) + '\n');
      }
      if (restart && !activeDaemonStopped(await runActiveDaemon('stop', root, current))) {
        throw new SetupError('local_cutover_daemon_busy', 2);
      }
      if (restart) for (const client of selected) current.clients[client] = null;
      current.node = process.execPath;
      migration.targetEngineId = next;
      current.engine = { id: next, package: manifest.package.name,
        packageVersion: manifest.package.version, sha256: installed.sha256 };
      beginOperation(current, 'setup', selected, destinations, desired);
      // Descriptor vectors must use the current target engine. The fence keeps
      // the previous engine while the checkpoint keeps its exact Node path.
      if (restart) for (const client of selected) {
        current.operation.checkpoints[client].previous = { ...previous[client], engineId: next };
      }
      await writeDescriptor(root, current);
    }
    let manual = false;
    const previousCapture = {};
    for (const client of selected) {
      const saved = current.operation.checkpoints[client];
      const prior = beforeSwitch(saved, switchIntent);
      const receipt = current.clients[client]?.vector;
      const checkpoint = { ...saved, previous: sameVector(observed[client], receipt) ? receipt : prior };
      if (prior) previousCapture[client] = { node: prior.node,
        executable: join(dirname(executableFor(root, prior.engineId)), 'capture-cli.mjs') };
      const state = client === 'claude'
        ? await registerClaude({ root, home: checkpoint.destination, checkpoint, run: runClaude, write, t, allowCoreLocal: true })
        : await registerCodex({ root, checkpoint, env, inspection, write, t, allowCoreLocal: true });
      if (state !== 'done') { manual = true; continue; }
      recordClient(current, client, checkpoint.desired);
      await writeDescriptor(root, current);
      progress['local_' + client] = true;
      write(t('local_registered', { client: label(client) }));
    }
    if (manual) return 1;
    const capture = await repairActiveCapture(root, maintenance, current, installed.engineId, selected, selected,
      { ...options, reattach: true }, { ...context, onChild }, previousCapture);
    if (capture.some(outcome => outcome.failed)) return finishCaptureSetup(capture, context);
    if (await activeCutoverTarget(root, current) !== target) throw recovery();
    await assertTombstone(database.path);
    if (consent) await recordProviderConsent(root, current, context, consent);
    current.state = 'installed';
    current.operation = null;
    current.installerVersion = context.installerVersion;
    await writeDescriptor(root, current);
    if (switchIntent) {
      const { privateRemove, syncDirectory } = await cutoverImport('state');
      await privateRemove(intentPath);
      await syncDirectory(maintenance);
      if (intent) return { descriptor: current, capture };
    }
    return finishCaptureSetup(capture, context);
  });
  if (typeof result === 'number') return result;
  // Reattachment publishes the new engine before reopening consent, with no
  // setup lock or repair fence held while the user answers.
  repair = await readLocalRepair(root, result.descriptor);
  if (repair.fence !== undefined || repair.pendingUpgrade) throw recovery();
  const choice = await chooseProviderConsent(root, result.descriptor, context, requestModel);
  if (!choice) showProviderDisclosure(context, false);
  await withLocalLock(root, async () => {
    const current = await readCurrent(result.descriptor);
    await upgradeLocalCardVectors(root, current, context, { resumeOnly: choice !== 2 });
    if (choice) await recordProviderConsent(root, current, context, choice);
  });
  return finishCaptureSetup(result.capture, context);
}
