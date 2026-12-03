import { SetupError } from './errors.mjs';
import { registerClaude } from './local-claude.mjs';
import { checkCodexLock, registerCodex } from './local-codex.mjs';
import { dirname, join } from 'node:path';
import { beginOperation, readDescriptor, recordClient, withLocalLock, writeDescriptor } from './local-descriptor.mjs';
import { finishCaptureSetup } from './local-capture.mjs';
import { engineBaseId, installEngine, readBundledCoreLocal } from './local-engine.mjs';
import { coreLocalEngineIdPattern } from './local-engine-generation.mjs';
import { activeCutoverTarget } from './local-cutover-command.mjs';
import { maintenanceFor } from './local-cutover-reclaim.mjs';
import { assertTombstone } from './local-cutover-retirement.mjs';
import { repairActiveCapture } from './local-cutover-capture-repair.mjs';
import { chooseProviderConsent, recordProviderConsent, showProviderAgreementAfterUpgrade, showProviderDisclosure } from './local-cutover-release.mjs';
import { readLocalRepair, upgradeLocalCardVectors } from './local-card-vector-upgrade.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';

const clients = ['claude', 'codex'];
const label = client => client === 'claude' ? 'Claude Code' : 'Codex';
const recovery = () => new SetupError('local_recovery_required', 2);

export async function reattachActiveLocal(options, selection, { root, descriptor, destinations, states }, context, requestModel = false) {
  const { write, t, interactive, prompt, env, runClaude, inspection, progress = {} } = context;
  const { documentCardsReady } = await cutoverImport('provider');
  if ((!documentCardsReady && Object.hasOwn(env, 'OPENAI_API_KEY')) || options.project !== undefined) {
    throw new SetupError('local_option_invalid', 2);
  }
  const selected = descriptor.operation?.clients ?? [];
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
  const { engineSwitch: intent, pendingUpgrade } = repair;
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
    const manifest = await readBundledCoreLocal();
    const old = migration.targetEngineId;
    if (intent && (pendingUpgrade || Object.keys(intent).length !== 3 || intent.version !== 1 ||
        !coreLocalEngineIdPattern.test(intent.from) || !coreLocalEngineIdPattern.test(intent.to) ||
        (intent.from !== old && intent.to !== old))) throw recovery();
    const preferred = intent?.to ?? old;
    let installed;
    try {
      installed = await installEngine({ root, node: process.execPath, candidate: true,
        engineId: engineBaseId(preferred) === manifest.engineId ? preferred : manifest.engineId,
        references: [old, ...(intent ? [intent.from, intent.to] : [])],
        env, write, t, onChild: ({ kind, pid }) => onChild(kind === 'npm' ? pid : null) });
    } finally { await onChild(null); }
    progress.local_engine = true;
    if (current.operation && (current.node !== process.execPath || installed.engineId !== old)) throw recovery();
    if (pendingUpgrade || consent === 2) {
      await upgradeLocalCardVectors(root, current, context, { resumeOnly: pendingUpgrade });
      if (pendingUpgrade) await showProviderAgreementAfterUpgrade(root, current, context, requestModel);
    }
    const maintenance = maintenanceFor(root, migration.cutover.id);
    const intentPath = join(maintenance, 'repair.json');
    // Only the setup checkpoint publishes intent. Both serving paths refuse
    // admission until the descriptor finishes reattachment.
    if (!current.operation) {
      if (intent && installed.engineId !== intent.to) {
        const { privateWrite } = await cutoverImport('state');
        await privateWrite(intentPath, JSON.stringify({ version: 1, from: old, to: installed.engineId }) + '\n');
      }
      current.node = process.execPath;
      migration.targetEngineId = installed.engineId;
      current.engine = { id: installed.engineId, package: manifest.package.name,
        packageVersion: manifest.package.version, sha256: installed.sha256 };
      beginOperation(current, 'setup', selected, destinations, { engineId: installed.engineId,
        node: current.node, databasePath: target, ownerId: current.ownerId, projectId: current.projectId });
      await writeDescriptor(root, current);
    }
    let manual = false;
    for (const client of selected) {
      const checkpoint = current.operation.checkpoints[client];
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
      { ...options, reattach: true }, { ...context, onChild });
    if (capture.some(outcome => outcome.failed)) return finishCaptureSetup(capture, context);
    if (await activeCutoverTarget(root, current) !== target) throw recovery();
    await assertTombstone(database.path);
    if (consent) await recordProviderConsent(root, current, context, consent);
    current.state = 'installed';
    current.operation = null;
    current.installerVersion = context.installerVersion;
    await writeDescriptor(root, current);
    if (intent) {
      const { privateRemove, syncDirectory } = await cutoverImport('state');
      await privateRemove(intentPath);
      await syncDirectory(maintenance);
      return { descriptor: current, capture };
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
  if (choice) await withLocalLock(root, async () => {
    const current = await readCurrent(result.descriptor);
    if (choice === 2) await upgradeLocalCardVectors(root, current, context);
    await recordProviderConsent(root, current, context, choice);
  });
  return finishCaptureSetup(result.capture, context);
}
