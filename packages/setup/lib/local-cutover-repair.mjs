import { join } from 'node:path';
import { checkLauncher, ensureLauncher } from './local-launcher.mjs';
import { SetupError } from './errors.mjs';
import { observedVector, registerClaude } from './local-claude.mjs';
import { registerCodex } from './local-codex.mjs';
import { clientReceipt, descriptorContents, readDescriptor, sameVector, withLocalLock, writeDescriptor } from './local-descriptor.mjs';
import { activeSetupClients } from './local-mode.mjs';
import { engineBaseId, installEngine, readBundledCoreLocal } from './local-engine.mjs';
import { coreLocalEngineIdPattern } from './local-engine-generation.mjs';
import { activeCutoverTarget, activeDaemonStopped, runActiveDaemon } from './local-cutover-command.mjs';
import { maintenanceFor } from './local-cutover-reclaim.mjs';
import { checkChoices, finishCaptureSetup } from './local-capture.mjs';
import { repairActiveCapture } from './local-cutover-capture-repair.mjs';
import { activationVector, chooseProviderConsent, recordProviderConsent, showProviderAgreementAfterUpgrade, showProviderDisclosure } from './local-cutover-release.mjs';
import { readLocalRepair, upgradeLocalCardVectors } from './local-card-vector-upgrade.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';

const clients = ['claude', 'codex'];
const label = client => client === 'claude' ? 'Claude Code' : 'Codex';
const recovery = () => new SetupError('local_recovery_required', 2);

export async function repairActiveLocal(options, selection, detection, context, requestModel = false) {
  const { root, descriptor, destinations, states } = detection;
  const { env, runClaude, inspection, t, write, progress = {} } = context;
  const selected = await activeSetupClients(options, selection, detection, context);
  if (!selected.length) return 2;
  progress.localOperation = true;
  progress.localAction = 'repair';
  let repair = await readLocalRepair(root, descriptor);
  async function withCurrent(expected, work) {
    return withLocalLock(root, async onChild => {
      await checkChoices(root, context);
      const current = await readDescriptor(root, { allowV2: true });
      if (JSON.stringify(current) !== JSON.stringify(expected)) throw recovery();
      const observed = await readLocalRepair(root, current);
      if (observed.fence !== repair.fence || observed.journal !== repair.journal) throw recovery();
      return work(current, onChild);
    });
  }
  if (repair.upgradeFence && !repair.pendingUpgrade) {
    await withCurrent(descriptor, current => upgradeLocalCardVectors(root, current, context, { resumeOnly: true }));
    repair = await readLocalRepair(root, descriptor);
  }
  const { engineSwitch: intent, pendingUpgrade } = repair;
  const consent = intent || pendingUpgrade ? 0 : await chooseProviderConsent(root, descriptor, context, requestModel);
  if (!consent && !intent) showProviderDisclosure(context, false);
  const result = await withCurrent(descriptor, async (current, onChild) => {
    const target = await activeCutoverTarget(root, current);
    if (!target || !current.node) throw recovery();
    const { migration } = current;
    const maintenance = maintenanceFor(root, migration.cutover.id);
    await checkLauncher(root, maintenance);
    const intentPath = join(maintenance, 'repair.json');
    const { privateWrite, privateRemove, syncDirectory } = await cutoverImport('state');
    const old = migration.targetEngineId;
    const manifest = await readBundledCoreLocal();
    const install = async (preferred = old, references = [old]) => {
      try {
        return await installEngine({ root, node: process.execPath,
          engineId: engineBaseId(preferred) === manifest.engineId ? preferred : manifest.engineId,
          candidate: true, references, env, write, t,
          onChild: ({ kind, pid }) => onChild(kind === 'npm' ? pid : null) });
      } finally { await onChild(null); }
    };
    if (intent && (pendingUpgrade || Object.keys(intent).length !== 3 || intent.version !== 1 ||
        !coreLocalEngineIdPattern.test(intent.from) || !coreLocalEngineIdPattern.test(intent.to) ||
        (intent.from !== old && intent.to !== old))) throw recovery();

    const installed = await install(intent?.to, [old, ...(intent ? [intent.from, intent.to] : [])]);
    progress.local_engine = true;
    const next = installed.engineId;
    const switchGeneration = next !== old || intent !== null || current.node !== process.execPath;
    // Only existing registrations must move together behind the repair fence.
    const repairing = switchGeneration ? clients.filter(client => current.clients[client]) : selected;
    const additions = switchGeneration ? selected.filter(client => !current.clients[client]) : [];
    const desired = activationVector(current, target, next, process.execPath);
    const engine = { id: next, package: manifest.package.name, packageVersion: manifest.package.version, sha256: installed.sha256 };
    // Include additions as well as the first publication behind the fence.
    // Without a switch a manual client can keep its longer original receipt.
    const publication = structuredClone(current);
    publication.node = process.execPath;
    publication.migration.targetEngineId = next;
    if (switchGeneration || current.engine.id !== next) publication.engine = engine;
    for (const client of [...repairing, ...additions]) {
      const previous = publication.clients[client];
      const updated = previous ? { ...previous, vector: desired } : clientReceipt(client, destinations[client], desired);
      if (switchGeneration || !previous || Buffer.byteLength(JSON.stringify(updated)) >= Buffer.byteLength(JSON.stringify(previous))) {
        publication.clients[client] = updated;
      }
    }
    try { descriptorContents(root, publication, 'local_repair_too_large'); }
    catch (error) {
      if (error.key !== 'local_repair_too_large') throw error;
      write(t('local_repair_too_large'));
      return 2;
    }
    if (!intent) {
      await upgradeLocalCardVectors(root, current, context, { resumeOnly: consent !== 2 });
      if (pendingUpgrade) await showProviderAgreementAfterUpgrade(root, current, context, requestModel);
    }
    if (switchGeneration) {
      for (const client of repairing) {
        if (!states[client].available || states[client].localUnknown) throw recovery();
      }
      await privateWrite(intentPath, JSON.stringify({ version: 1, from: intent?.from ?? old, to: next }) + '\n');
      const answer = await runActiveDaemon('stop', root, current);
      // No answer means that setup could not look, so waiting would not help.
      if (!activeDaemonStopped(answer)) throw new SetupError(answer.stdout ? 'local_cutover_daemon_busy' : 'local_cutover_daemon_unavailable', 2);
    }
    const expected = { ...desired, node: current.node, engineId: intent?.from ?? old };
    let published = !switchGeneration;
    async function register(client) {
      const receipt = current.clients[client];
      // A detached client has no previous entry that setup may replace.
      let previous = receipt?.vector ?? null;
      if (receipt) {
        const existing = observedVector(root, states[client].entry, true);
        if (sameVector(existing, expected) || (intent && sameVector(existing, { ...desired, engineId: intent.to }))) previous = existing;
      }
      const checkpoint = { previous, desired, destination: destinations[client] };
      const state = client === 'claude'
        ? await registerClaude({ root, home: checkpoint.destination, checkpoint, run: runClaude, write, t, allowCoreLocal: true })
        : await registerCodex({ root, checkpoint, env, inspection, write, t, allowCoreLocal: true });
      if (state !== 'done') return false;
      if (!receipt) {
        current.clients[client] = clientReceipt(client, checkpoint.destination, desired);
        // Recorded at once: a later tool, or the repair of its hooks, may stop this setup.
        if (published) await writeDescriptor(root, current);
      }
      progress['local_' + client] = true;
      write(t('local_registered', { client: label(client) }));
      return true;
    }
    const registered = [];
    for (const client of repairing) if (await register(client)) registered.push(client);
    const manual = registered.length !== repairing.length;
    if (!registered.length || (switchGeneration && manual)) return 1;
    const repairCapture = (group, pending = false) => repairActiveCapture(root, maintenance, current, next, group, selected,
      { ...options, pending }, { ...context, onChild });
    const capture = await repairCapture(registered, switchGeneration);
    if ((switchGeneration || consent === 2) && capture.some(outcome => outcome.failed)) return finishCaptureSetup(capture, context);
    // Active installations from older installers still record the legacy engine.
    if (switchGeneration || current.engine.id !== next) {
      current.engine = engine;
    }
    for (const client of registered) current.clients[client].vector = { ...desired };
    current.node = process.execPath;
    migration.targetEngineId = next;
    if (consent && !manual && !additions.length) await recordProviderConsent(root, current, context, consent);
    await writeDescriptor(root, current);
    if (switchGeneration) {
      await privateRemove(intentPath);
      await syncDirectory(maintenance);
      published = true;
    }
    // A refused addition must leave the published generation available to its siblings.
    if (additions.length) {
      for (const client of additions) if (!await register(client)) return 1;
      capture.push(...await repairCapture(additions));
      if (capture.some(outcome => outcome.failed)) return finishCaptureSetup(capture, context);
      if (consent) await recordProviderConsent(root, current, context, consent);
      await writeDescriptor(root, current);
    }

    if (!manual && !capture.some(outcome => outcome.failed)) await ensureLauncher(root, maintenance);
    return intent ? { descriptor: current, capture } : finishCaptureSetup(capture, context) || (manual ? 1 : 0);
  });
  if (typeof result === 'number') return result;
  // An existing switch owns admission until registration completes. Ask only
  // after its descriptor is published and its fence and setup lock are gone.
  repair = await readLocalRepair(root, result.descriptor);
  if (repair.fence !== undefined || repair.pendingUpgrade) throw recovery();
  const choice = await chooseProviderConsent(root, result.descriptor, context, requestModel);
  if (!choice) showProviderDisclosure(context, false);
  await withCurrent(result.descriptor, async current => {
    await upgradeLocalCardVectors(root, current, context, { resumeOnly: choice !== 2 });
    if (choice) await recordProviderConsent(root, current, context, choice);
  });
  return finishCaptureSetup(result.capture, context);
}
