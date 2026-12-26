import { dirname, join } from 'node:path';
import { SetupError } from './errors.mjs';
import { executableFor, newDescriptor, readDescriptor, withLocalLock } from './local-descriptor.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';
import { entriesReturn, generations, reconcileActiveCapture } from './local-cutover-detach.mjs';
import { activeCodexQualification, captureSettings, captureSkippedOverLimitRecords, clientConfigDirectory, disableLegacy,
  keepCaptureOff, label, legacyCaptureRecord, mayEnable, recordCaptureChoice, replacedFolder, showCapture } from './local-capture.mjs';

const nativeSettings = (client, env) => async () => join(await clientConfigDirectory(client, env),
  client === 'claude' ? 'settings.json' : 'hooks.json');
const tools = ['claude', 'codex'];
const read = root => readDescriptor(root, { allowV2: true });
const names = (context, clients) => clients.length > 1 ? context.t('shared_clients') : label(clients[0]);

// A paused record will come back on its own. An active upgrade also keeps
// a copy of that record, but can no longer restore it.
async function captureState(root, descriptor, client) {
  const home = join(root, 'capture', client);
  const cutover = descriptor?.migration?.cutover;
  const maintenance = cutover && join(root, '.cutover-' + cutover.id);
  let waiting = false, saved = false, cancel = false;
  if (cutover) {
    const { readActivation } = await import('./local-cutover-retirement.mjs');
    const receipt = await readActivation(maintenance, cutover);
    waiting = receipt?.phase !== 'active';
    cancel = !receipt || ['staging', 'exchanging'].includes(receipt.phase);
    if (waiting) {
      const { privateRead } = await cutoverImport('state');
      saved = await privateRead(join(maintenance, client + '.json'), { missing: true }) !== undefined;
    }
  }
  const record = await legacyCaptureRecord(root, client);
  const armed = await generations(home);
  const legacy = record && record.phase !== 'disabled';
  return { home, maintenance, waiting, cancel, record, legacy, armed,
    unfinished: Boolean(saved || legacy || armed.length) };
}

async function stopTool(root, descriptor, client, receipt, state, context) {
  const { home, maintenance } = state;
  const { stateLock } = await cutoverImport('lock');
  const { privateWrite } = await cutoverImport('state');
  const timer = setTimeout(() => context.write(context.t('local_saving_wait', { client: label(client) })), 2000);
  try {
    await stateLock(join(home, '.setup.lock'), async () => {
      clearTimeout(timer);
      const record = await legacyCaptureRecord(root, client);
      if (record && !['disabling', 'disabled'].includes(record.phase)) {
        await privateWrite(join(home, 'installation.json'), JSON.stringify({ ...record, phase: 'disabling' }, null, 2) + '\n');
      }
      for (const { binding, path } of await generations(home)) {
        await privateWrite(path, JSON.stringify({ ...binding, phase: 'staged' }) + '\n');
      }
    // Ctrl-C ends one wait. The next tool is stopped too when it is not busy.
    }, context.signal?.aborted ? {} : { timeoutMs: 45000, signal: context.signal });
  } finally { clearTimeout(timer); }
  // Both cleanup paths take the tool lock themselves.
  if (state.legacy) return disableLegacy(root, client, receipt, context);
  if (maintenance) await reconcileActiveCapture(root, maintenance, descriptor, client, {
    enabled: false, stopping: true, nativePath: nativeSettings(client, context.env), context,
  });
}

async function unfinished(root, descriptor, settings, selected) {
  const pending = [];
  for (const client of selected) {
    if (settings.clients[client]?.enabled !== false) continue;
    if ((await captureState(root, descriptor, client)).unfinished) pending.push(client);
  }
  return pending;
}

function retry(context, clients, scope, recorded) {
  context.write(context.t(recorded ? 'local_saving_pending' : 'local_saving_not_recorded', { client: names(context, [clients].flat()) }));
  context.write.literal('npx @cairn-ink/memory config --local-capture off' + (scope ? ' --client ' + scope : ''));
  return 2;
}

async function choiceDescriptor(root, descriptor, context, options) {
  const result = descriptor ?? newDescriptor(root, context.installerVersion, options);
  if (result.engine || result.migration) return result;
  const desired = Object.values(result.operation?.checkpoints ?? {}).find(cp => cp.desired)?.desired;
  const id = desired?.engineId ?? (await context.bundledEngine()).id;
  return { ...result, engine: { id } };
}

// The installation lock protects a single group choice. No tool lock,
// registration, store or installed executable is needed to publish it.
export async function turnOffCapture(root, context, { scope, request = false, setup = false, options = {}, skip = [], upgrading = true, locked = false } = {}) {
  const selected = request && scope && !setup ? [scope] : tools.filter(name => !skip.includes(name));
  const covered = scope ? [scope] : tools;
  if (!request) {
    const settings = await captureSettings(root);
    if (!selected.some(client => settings.clients[client]?.enabled === false)) return 0;
    const descriptor = await read(root);
    try {
      if (!(await unfinished(root, descriptor, settings, selected)).length) return 0;
    } catch { return retry(context, selected.find(client => settings.clients[client]?.enabled === false), scope, true); }
  }
  let recorded = !request;
  try {
    const stop = async onChild => {
      const descriptor = await read(root);
      const settings = await captureSettings(root);
      if (request) {
        // A failed first install may already have a pending descriptor or
        // have been detached without ever publishing a capture receipt.
        const pending = descriptor?.state === 'pending' && tools.every(client => {
          const checkpoint = descriptor.operation.checkpoints[client];
          return checkpoint ? !checkpoint.previous : !descriptor.clients[client];
        });
        const first = setup && !descriptor?.migration && (!descriptor || pending || descriptor.state === 'uninstalled') &&
          context.localFreshRoute !== 'legacy' && !Object.keys(settings.clients).length &&
          ['linux', 'darwin'].includes(context.platform ?? process.platform);
        await recordCaptureChoice(root, await choiceDescriptor(root, descriptor, context, options), settings, covered, false, { first });
        recorded = true;
      }
      const failed = [];
      let pending;
      for (const client of selected) {
        const receipt = settings.clients[client];
        if (receipt?.enabled !== false) continue;
        try {
          const state = await captureState(root, descriptor, client);
          if (state.waiting && state.unfinished) {
            if (!upgrading) {
              // The upgrade was prepared while this command waited for the lock.
              const { pendingCutover } = await import('./local-cutover-command.mjs');
              pending = await pendingCutover(root, descriptor);
              if (pending) break;
            }
            context.write(context.t(state.cancel ? 'local_disable_abort' : 'local_disable_finish'));
            context.write.literal('npx @cairn-ink/memory local-cutover ' + (state.cancel ? '--abort' : '--confirm'));
            context.write.literal('npx @cairn-ink/memory ' + (state.cancel ? 'setup --local --no-capture' : 'config --local-capture off') +
              (scope ? ' --client ' + scope : ''));
            return 2;
          }
          if (!state.waiting && (state.unfinished || request && covered.includes(client) && state.maintenance && state.record)) {
            const result = await stopTool(root, descriptor, client, receipt, state, { ...context, onChild });
            if (result === 'missing') {
              if (setup) context.reinstallCapture = true;
              else failed.push(client);
            }
          }
        } catch { failed.push(client); }
      }
      if (pending) throw new SetupError(pending, 2);
      if (failed.length) return retry(context, failed, scope, true);
      if (request && !setup) for (const client of selected) {
        if (descriptor?.clients[client]) showCapture(client, { status: 'disabled' }, context);
      }
      return 0;
    };
    return locked ? await stop(context?.onChild) : await withLocalLock(root, stop);
  } catch (error) {
    if (['local_lock_stale', 'lock_retry', 'local_cutover_pending', 'local_cutover_interrupted'].includes(error.key)) throw error;
    // Running the same command again does not repair a damaged record.
    if (!recorded && error.key === 'local_recovery_required') throw error;
    return retry(context, covered[0], scope, recorded);
  }
}

export async function checkTurnOff(root, scope, context) {
  const selected = scope ? [scope] : tools;
  try {
    const descriptor = await read(root);
    const settings = await captureSettings(root);
    for (const client of selected) {
      if (settings.clients[client]?.enabled !== false || (await captureState(root, descriptor, client)).unfinished)
        return retry(context, client, scope, true);
    }
    return 0;
  } catch { return retry(context, selected[0], scope, true); }
}

// pending: no tool's hooks save anything until this setup, or a later one, is finished.
export async function repairActiveCapture(root, maintenance, descriptor, engineId, repairing, selected,
  options, context, previousCapture = {}) {
  const settings = await captureSettings(root);
  const executable = join(dirname(executableFor(root, engineId)), 'capture-cli.mjs');
  const repaired = [], outcomes = [], saving = new Set(repairing.filter(client => settings.clients[client]?.enabled));
  // A tool that waits for the rest of the setup is not said to be on.
  const say = async complete => {
    const waiting = repairing.filter(client => options.pending && !complete && saving.has(client));
    for (const { client, receipt, outcome, offerCapture } of repaired) {
      if (outcome.status === 'active' && waiting.includes(client)) continue;
      if (outcome.status === 'active' && client === 'codex' && selected.includes(client)) {
        outcome.qualification = await activeCodexQualification(receipt?.node ?? process.execPath,
          outcome.request.installation.qualificationConfigPath, context);
      }
      const skippedOverLimitRecords = await captureSkippedOverLimitRecords(root, client);
      const folder = outcome.status === 'active' ? await replacedFolder(root, client) : undefined;
      const advice = [];
      // Once a line waits, the lines after it wait too. Their order stays the same.
      const write = line => advice.length ? advice.push(line) : context.write(line);
      write.literal = context.write.literal;
      outcomes.push({ client, advice, offerCapture, requested: outcome.status !== 'disabled', failed: outcome.failed,
        entries: outcome.reason === 'configuration_changed' && await entriesReturn(root, maintenance, client, descriptor.node),
        ...showCapture(client, outcome, { ...context, write, advice, folder }, skippedOverLimitRecords) });
    }
    if (waiting.length)
      context.write(context.t('local_capture_unsaved', { clients: names(context, waiting) }));
  };
  for (const client of repairing) {
    const report = selected.includes(client);
    const receipt = settings.clients[client];
    const requested = report && context.requireActiveCapture;
    const live = !!context.registered?.[client] && (await generations(join(root, 'capture', client))).length > 0;
    const enabled = mayEnable(settings, client, { explicit: requested, current: true, live });
    const nativePath = nativeSettings(client, context.env);
    let outcome;
    try {
      outcome = await reconcileActiveCapture(root, maintenance, descriptor, client, {
        enabled, nativePath,
        publish: requested && enabled ? () => recordCaptureChoice(root, descriptor, settings, [client], true, { context }) : undefined,
        desired: { executable, node: process.execPath }, previous: previousCapture[client], context,
      });
      if (outcome.status === 'active') saving.add(client);
    } catch (error) {
      if (!report || options.noCapture || ['local_saving_busy', 'codex_lock', 'auth_interrupted'].includes(error.key)) {
        await say(false).catch(() => {});
        throw error;
      }
      outcome = { status: 'blocked', reason: error.reason ?? 'configuration_conflict', failed: true };
    }
    let offerCapture;
    if (!requested && receipt?.enabled !== false && outcome.status === 'disabled') {
      await keepCaptureOff(root, descriptor, settings, client);
      offerCapture = outcome.staged ? 'setup' : 'unavailable';
    }
    if (report || offerCapture) repaired.push({ client, receipt, outcome, offerCapture });
  }
  // Said last: a tool that is still busy stops the repair of the others too.
  await say(!repaired.some(({ outcome }) => outcome.failed));
  return outcomes;
}
