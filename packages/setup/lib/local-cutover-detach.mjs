import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { clearPositions } from './local-capture.mjs';
import { AuthError, SetupError } from './errors.mjs';
import { captureTargetFor, cutoverId } from './local-cutover-journal.mjs';
import { boundedJSON, canonicalPath, ownedDirectory, parseStrictJSON } from './local-descriptor.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';

const recovery = () => new SetupError('local_recovery_required', 2);
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const caption = client => client === 'claude' ? 'Claude Code' : 'Codex';
const command = (node, executable, directory, event) => [
  '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH', node, executable,
  'hook', '--installation', directory, '--event', event,
].map(quote).join(' ');

export async function generations(home) {
  const { privateRead } = await cutoverImport('state');
  const armed = [];
  if (!await ownedDirectory(home, { missing: true })) return armed;
  if (await canonicalPath(home) !== home) throw new Error('unsafe_path');
  for (const name of await readdir(home)) {
    if (!name.startsWith('core-')) continue;
    const directory = join(home, name);
    await ownedDirectory(directory);
    const path = join(directory, 'binding.json');
    const text = await privateRead(path, { missing: true });
    if (text === undefined) continue;
    const binding = JSON.parse(text);
    if (binding.phase === 'armed') armed.push({ binding, path });
  }
  return armed;
}

async function activeCaptureRecord(root, maintenance, descriptor, client, stopping) {
  const journal = await boundedJSON(join(maintenance, 'capture-' + client + '.json'), 8 * 1024 * 1024, { privateFile: true })
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  // Hooks consult binding.json directly. A lost journal is not proof that
  // capture is disabled, nor may one journal authorize another generation.
  const home = join(root, 'capture', client);
  if (await ownedDirectory(join(root, 'capture'), { missing: true }) &&
      await ownedDirectory(home, { missing: true })) {
    const generations = (await readdir(home)).filter(name => name.startsWith('core-'));
    // A stop already staged every generation. A surviving journal can
    // remove its own hooks, but with none we cannot attest to that cleanup.
    if ((!stopping || !journal) && generations.some(name => name !== 'core-' + journal?.generation)) throw recovery();
    if (!journal) {
      const legacy = await boundedJSON(join(home, 'installation.json'), 65536, { privateFile: true });
      if (legacy?.phase !== 'disabled' || legacy.request?.installationDirectory !== home) throw recovery();
    }
  }
  if (journal === undefined) return;
  const { cutover } = descriptor.migration;
  if (journal.version !== 'capture-activation-v1' || journal.client !== client ||
      journal.attempt !== cutover.attemptId || !cutoverId(journal.generation) ||
      !['capture-armed', 'capture-native-published'].includes(journal.stage)) throw recovery();
  const legacy = join(root, 'capture', client), directory = join(legacy, 'core-' + journal.generation);
  const legacyPath = join(legacy, 'installation.json');
  const original = await boundedJSON(legacyPath, 65536, { privateFile: true });
  if (original?.phase !== 'disabled' || original.request?.clientConfigPath !== journal.settings ||
      original.request.installationDirectory !== legacy ||
      original.request.databasePath !== cutover.sourcePath ||
      original.request.client !== (client === 'claude' ? 'claude-code' : 'codex')) throw recovery();
  return { journal, legacy, directory, request: original.request, target: captureTargetFor(cutover.sourcePath, cutover.attemptId) };
}

function mergePublishedHooks(current, published, events, binding, directory, node, desired, preSwitch) {
  const original = parseStrictJSON(published).hooks;
  const config = current ? parseStrictJSON(current) : {};
  if (!Object.hasOwn(config, 'hooks')) {
    if (!desired) return current;
    config.hooks = {};
  }
  if (typeof config.hooks !== 'object' || !config.hooks || Array.isArray(config.hooks)) throw recovery();
  if (desired && config.enabledPlugins?.['cairn-memory@cairn-memory'] === true) throw recovery();
  let changed = false;
  for (const event of events) {
    const suffix = ['hook', '--installation', directory, '--event', event].map(quote).join(' ');
    const expected = original[event]?.flatMap(group => group.hooks).filter(hook => hook.command?.endsWith(suffix));
    if (expected?.length !== 1) throw recovery();
    const previous = [expected[0].command];
    const next = desired && command(desired.node, desired.executable, directory, event);
    if (next) previous.push(next);
    if (preSwitch) {
      previous.push(command(preSwitch.node, preSwitch.executable, directory, event));
    }
    if (node) previous.push(command(node, binding.executable, directory, event));
    if (!preSwitch || !next) {
      if (next) {
        previous.push(command(desired.node, binding.executable, directory, event));
        if (node) previous.push(command(node, desired.executable, directory, event));
      }
    }
    const groups = config.hooks[event] ?? [];
    if (!Array.isArray(groups)) throw recovery();
    if (next && binding.phase === 'armed') {
      const owned = groups.flatMap(group => {
        if (!Array.isArray(group?.hooks)) throw recovery();
        return group.hooks.filter(hook => previous.includes(hook?.command)).map(hook => ({ group, hook }));
      });
      if (owned.length !== 1 || Object.keys(owned[0].group).length !== 1 || Object.keys(owned[0].hook).length !== 3 ||
          owned[0].hook.type !== expected[0].type || owned[0].hook.timeout !== expected[0].timeout) throw recovery();
      if (owned[0].hook.command === next) continue;
    }
    const retained = groups.flatMap(group => {
      if (!Array.isArray(group?.hooks)) throw recovery();
      const hooks = group.hooks.filter(hook => hook?.type !== 'command' || !previous.includes(hook.command));
      if (hooks.length === group.hooks.length) return [group];
      changed = true;
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (next) {
      retained.push({ hooks: [{ ...expected[0], command: next }] });
      changed = true;
    }
    if (retained.length) config.hooks[event] = retained;
    else delete config.hooks[event];
  }
  if (desired) for (const [event, groups] of Object.entries(config.hooks)) {
    if (!Array.isArray(groups)) throw recovery();
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) throw recovery();
      for (const hook of group.hooks) {
        if (typeof hook?.command === 'string' &&
            /cairn[-_/ ]?memory|integrations\/codex\/entry\.mjs|scripts\/launch-capture\.mjs|local-setup-cli\.mjs/iu.test(hook.command) &&
            (!events.includes(event) || hook.command !== command(desired.node, desired.executable, directory, event))) throw recovery();
      }
    }
  }
  return changed ? JSON.stringify(config, null, 2) + '\n' : current;
}

export async function reconcileActiveCapture(root, maintenance, descriptor, client, { enabled, desired, nativePath, previous, stopping = false, publish, context }) {
  const record = await activeCaptureRecord(root, maintenance, descriptor, client, stopping);
  if (!record) return { status: 'disabled' };
  const { journal, request, directory, target, legacy } = record;
  if (nativePath && await nativePath() !== journal.settings) throw recovery();
  const [{ stateLock }, { nativeSettingsLock }, { nativeSnapshot, nativeWrite, events }, { trustedBinding, captureStoreIdentity },
    { privateRead, privateWrite }] = await Promise.all(['lock', 'settings', 'files', 'binding', 'state'].map(cutoverImport));
  // A hook keeps this lock while it saves, and other hooks can wait for it first.
  const turn = async work => {
    // Ctrl-C ends only this wait. With a free lock, setup finishes the change that it has begun.
    const wait = context?.signal?.aborted ? {} : { timeoutMs: 45000, signal: context?.signal };
    const notice = context?.write && setTimeout(() => context.write(context.t('local_saving_wait', { client: caption(client) })), 2000);
    try {
      return await stateLock(join(legacy, '.setup.lock'), () => { clearTimeout(notice); return work(); }, wait);
    } catch (error) {
      if (context?.signal?.aborted) throw new AuthError('interrupted');
      throw error.message === 'state_busy' ? new SetupError('local_saving_busy', 2, { client: caption(client) }) : error;
    } finally { clearTimeout(notice); }
  };
  const settingsLock = journal.settings + '.cairn-local.lock';
  const held = error => { throw error.message === 'state_busy' ? new SetupError('codex_lock', 2, { path: settingsLock }) : error; };
  return nativeSettingsLock(settingsLock, request, () =>
    turn(async () => {
      const path = join(directory, 'binding.json');
      const binding = trustedBinding(parseStrictJSON(await privateRead(path)), directory);
      const { cutover } = descriptor.migration;
      if (binding.database !== target || binding.attemptId !== journal.attempt || binding.generation !== journal.generation ||
          binding.migrationId !== cutover.result.migrationId || binding.attestation !== cutover.result.attestation ||
          binding.legacyDigest !== journal.legacyDigest || binding.authority.client !== request.client ||
          binding.authority.storeId !== cutover.source.storeId || binding.sourceRoot !== request.sourceRoot ||
          binding.authority.namespace.ownerId !== descriptor.ownerId ||
          (binding.authority.namespace.projectId || null) !== descriptor.projectId) throw recovery();
      if (!stopping) {
        const { device, inode } = await captureStoreIdentity(target);
        if (device !== binding.device || inode !== binding.inode) throw recovery();
      }
      const enable = enabled ?? binding.phase === 'armed';
      const before = await nativeSnapshot(journal.settings, request);
      let after;
      try {
        after = mergePublishedHooks(before.text, journal.published, events(request.client), binding, directory,
          descriptor.node, enable ? desired : undefined, previous);
      } catch (error) {
        if (enable && binding.phase === 'armed') error.reason = 'configuration_changed';
        throw error;
      }
      // A tool that stays on is never staged. An interrupted engine change must not look like a turn-off.
      if (binding.phase === 'armed' && !enable)
        await privateWrite(path, JSON.stringify({ ...binding, phase: 'staged' }) + '\n');
      if (enable && binding.phase !== 'armed') await clearPositions(join(legacy, 'state'));
      if (enable) await publish?.();
      if (after !== before.text) await nativeWrite(journal.settings, after, before, request);
      if (enable && (binding.phase !== 'armed' || desired.executable !== binding.executable))
        await privateWrite(path, JSON.stringify({ ...binding, executable: desired.executable, phase: 'armed' }) + '\n');
      return enable ? { status: 'active', request } : { status: 'disabled', staged: true };
    })).catch(held);
}

export async function disableActiveCapture(root, maintenance, descriptor, client, { t, write, signal }) {
  await reconcileActiveCapture(root, maintenance, descriptor, client, { enabled: false, context: { t, write, signal } });
  write(t('local_capture_status', { client: caption(client), state: 'off', reason: 'off' }));
}
