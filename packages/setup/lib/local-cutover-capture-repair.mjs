import { dirname, join } from 'node:path';
import { executableFor } from './local-descriptor.mjs';
import { reconcileActiveCapture } from './local-cutover-detach.mjs';
import { activeCodexQualification, captureSettings, captureSkippedOverLimitRecords, clientConfigDirectory, disableCapturePreference, showCapture } from './local-capture.mjs';

// pending: no tool's hooks save anything until this setup, or a later one, is finished.
export async function repairActiveCapture(root, maintenance, descriptor, engineId, repairing, selected,
  { noCapture, reattach = false, pending = false }, context, previousCapture = {}) {
  const settings = await captureSettings(root);
  const executable = join(dirname(executableFor(root, engineId)), 'capture-cli.mjs');
  const repaired = [], outcomes = [];
  const stopped = () => repairing.filter(client => pending && !(noCapture && selected.includes(client)) &&
    (settings.clients[client]?.enabled || repaired.some(item => item.client === client && item.outcome.status === 'active')) &&
    (client === 'claude' || (context.platform ?? process.platform) === 'linux'));
  const unfinished = (clients = stopped()) => {
    if (clients.length) context.write(context.t('local_capture_unsaved', { clients: clients.length > 1
      ? context.t('shared_clients') : clients[0] === 'claude' ? 'Claude Code' : 'Codex' }));
  };
  for (const client of repairing) {
    const report = selected.includes(client);
    const receipt = settings.clients[client];
    const disabled = report && noCapture;
    const enabled = disabled ? false : receipt?.enabled || (reattach ? false : undefined);
    const nativePath = async () => join(await clientConfigDirectory(client, context.env),
      client === 'claude' ? 'settings.json' : 'hooks.json');
    let outcome;
    try {
      outcome = await reconcileActiveCapture(root, maintenance, descriptor, client, {
        enabled, nativePath, desired: { executable, node: process.execPath }, previous: previousCapture[client], context,
      });
      if (disabled) await disableCapturePreference(root, descriptor, client);
    } catch (error) {
      if (!report || disabled || ['local_saving_busy', 'codex_lock'].includes(error.key)) { unfinished(); throw error; }
      outcome = { status: 'blocked', reason: error.reason ?? 'configuration_conflict', failed: true };
    }
    if (report) repaired.push({ client, receipt, outcome });
  }
  // Said last: a tool that is still busy stops the repair of the others too.
  const failed = repaired.some(({ outcome }) => outcome.failed);
  for (const { client, receipt, outcome } of repaired) {
    if (failed && outcome.status === 'active' && stopped().includes(client)) continue;
    if (outcome.status === 'active' && client === 'codex') {
      outcome.qualification = await activeCodexQualification(receipt?.node ?? process.execPath,
        outcome.request.installation.qualificationConfigPath, context);
    }
    const skippedOverLimitRecords = await captureSkippedOverLimitRecords(root, client);
    outcomes.push({ client, requested: outcome.status !== 'disabled', failed: outcome.failed,
      ...showCapture(client, outcome, context, skippedOverLimitRecords) });
  }
  if (failed) unfinished();
  return outcomes;
}
