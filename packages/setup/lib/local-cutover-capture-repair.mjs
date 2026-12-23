import { dirname, join } from 'node:path';
import { executableFor } from './local-descriptor.mjs';
import { reconcileActiveCapture } from './local-cutover-detach.mjs';
import { activeCodexQualification, captureSettings, captureSkippedOverLimitRecords, clientConfigDirectory, disableCapturePreference, showCapture } from './local-capture.mjs';

// pending: no tool's hooks save anything until this setup, or a later one, is finished.
export async function repairActiveCapture(root, maintenance, descriptor, engineId, repairing, selected,
  { noCapture, reattach = false, pending = false }, context, previousCapture = {}) {
  const settings = await captureSettings(root);
  const executable = join(dirname(executableFor(root, engineId)), 'capture-cli.mjs');
  const repaired = [], outcomes = [], active = new Set();
  const stopped = () => repairing.filter(client => pending && !(noCapture && selected.includes(client)) &&
    (settings.clients[client]?.enabled || active.has(client)) &&
    (client === 'claude' || (context.platform ?? process.platform) === 'linux'));
  // A tool that waits for the rest of the setup is not said to be on.
  const say = async complete => {
    const waiting = complete ? [] : stopped();
    for (const { client, receipt, outcome } of repaired) {
      if (outcome.status === 'active' && waiting.includes(client)) continue;
      if (outcome.status === 'active' && client === 'codex') {
        outcome.qualification = await activeCodexQualification(receipt?.node ?? process.execPath,
          outcome.request.installation.qualificationConfigPath, context);
      }
      const skippedOverLimitRecords = await captureSkippedOverLimitRecords(root, client);
      outcomes.push({ client, requested: outcome.status !== 'disabled', failed: outcome.failed,
        ...showCapture(client, outcome, context, skippedOverLimitRecords) });
    }
    if (waiting.length) context.write(context.t('local_capture_unsaved', { clients: waiting.length > 1
      ? context.t('shared_clients') : waiting[0] === 'claude' ? 'Claude Code' : 'Codex' }));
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
      if (outcome.status === 'active') active.add(client);
      if (disabled) await disableCapturePreference(root, descriptor, client);
    } catch (error) {
      if (!report || disabled || ['local_saving_busy', 'codex_lock', 'auth_interrupted'].includes(error.key)) {
        await say(false).catch(() => {});
        throw error;
      }
      outcome = { status: 'blocked', reason: error.reason ?? 'configuration_conflict', failed: true };
    }
    if (report) repaired.push({ client, receipt, outcome });
  }
  // Said last: a tool that is still busy stops the repair of the others too.
  await say(!repaired.some(({ outcome }) => outcome.failed));
  return outcomes;
}
