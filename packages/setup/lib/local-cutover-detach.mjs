import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { clearPositions, dropEarlierPositions, legacyCaptureRecord } from './local-capture.mjs';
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

// Whether an entry of the engine in use is gone from the tool's settings, for example because an older or another file
// took their place. Without all of them nothing is saved. Settings that cannot be read say nothing about the entries.
export async function entriesMissing({ settings, published }, directory, executable) {
  let present;
  try {
    // Without the folder the tool itself is gone.
    const file = (await readdir(dirname(settings))).includes(basename(settings));
    present = JSON.parse(file && (await readFile(settings, 'utf8')).trim() || '{}');
  } catch { return false; }
  const named = (config, event, program = []) => [config?.hooks?.[event]].flat().flatMap(group => group?.hooks ?? []).some(hook =>
    typeof hook?.command === 'string' && hook.command.endsWith([...program, 'hook', '--installation', directory, '--event', event].map(quote).join(' ')));
  const original = parseStrictJSON(published);
  return Object.keys(original.hooks).some(event => named(original, event) && !named(present, event, [executable]));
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

// Uninstall removes only the entries that setup made. Setup then refuses the plugin and every other Cairn hook, and no
// tool saves until that is corrected. Try both on a copy of the settings, and name the file that has to be corrected first.
export async function entriesReturn(root, maintenance, client, node) {
  let journal;
  try {
    journal = await boundedJSON(join(maintenance, `capture-${client}.json`), 8 * 1024 * 1024, { privateFile: true });
    const { events, nativeSnapshot } = await cutoverImport('files');
    const { request } = await boundedJSON(join(root, 'capture', client, 'installation.json'), 65536, { privateFile: true });
    const directory = join(root, 'capture', client, 'core-' + journal.generation);
    const binding = { ...await boundedJSON(join(directory, 'binding.json'), 65536, { privateFile: true }), phase: 'staged' };
    const merge = (text, desired) => mergePublishedHooks(text, journal.published, events(client), binding, directory, node, desired);
    const { text } = await nativeSnapshot(journal.settings, request);
    merge(merge(text), { node, executable: binding.executable });
    return { client };
  } catch { return { client, conflict: journal?.settings }; }
}

// The upgrade exchanges each entry of the earlier engine for a new one, and stops for good when one is gone or changed.
// Neither tool saves by then. Look before the upgrade starts, and again before it is confirmed.
export async function entriesNotExchangeable(root, descriptor) {
  const cutover = descriptor.migration?.cutover, found = [];
  const [{ nativeVector }, { events, mergeNative, nativeSnapshot }, { setupRequest }, { maintenanceFor }] = await Promise.all([
    import('./local-cutover-activation.mjs'), cutoverImport('files'), cutoverImport('request'), import('./local-cutover-reclaim.mjs'),
  ]);
  const maintenance = cutover && maintenanceFor(root, cutover.id);
  const saved = path => boundedJSON(path, 8 * 1024 * 1024, { privateFile: true })
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  for (const client of ['claude', 'codex']) {
    if (!descriptor.clients[client]) continue;
    // An exchange that has begun is compared with its own journal.
    if (maintenance && await saved(join(maintenance, `capture-${client}.json`))) continue;
    const record = maintenance && await saved(join(maintenance, client + '.json')) || await legacyCaptureRecord(root, client);
    if (record?.phase !== 'active') continue;
    const request = setupRequest(record.request), settings = request.clientConfigPath;
    let text;
    try {
      ({ text } = await nativeSnapshot(settings, request));
      nativeVector(text, request, record, descriptor.node, 'cli', 'directory');
      continue;
    } catch { /* Say below what has to be done. */ }
    try {
      // Uninstall removes only these entries. Setup refuses the plugin and every other Cairn hook that is left.
      const config = text === '' ? {} : parseStrictJSON(text);
      for (const event of events(request.client)) for (const group of config.hooks?.[event] ?? []) {
        const own = command(record.nodeExecutable, join(record.runtimeRoot, 'integrations/client/raw/local-setup-cli.mjs'),
          request.installationDirectory, event);
        group.hooks = group.hooks.filter(hook => hook.command !== own);
      }
      mergeNative(JSON.stringify(config), request, false, { own: false });
      found.push({ client, settings });
    } catch { found.push({ client, settings, conflict: settings }); }
  }
  return found;
}

export async function reconcileActiveCapture(root, maintenance, descriptor, client, { enabled, desired, nativePath, previous, stopping = false, publish, context }) {
  const record = await activeCaptureRecord(root, maintenance, descriptor, client, stopping);
  if (!record) return { status: 'disabled' };
  const { journal, request, directory, target, legacy } = record;
  if (nativePath && await nativePath() !== journal.settings) throw recovery();
  const [{ stateLock }, { nativeSettingsLock }, { nativeSnapshot, nativeWrite, events }, { trustedBinding, captureStoreIdentity, sameInode },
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
      if (!stopping && !sameInode(await captureStoreIdentity(target), binding)) throw recovery();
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
      // Earlier installers left such positions when they upgraded.
      else if (enable && desired.executable !== binding.executable) await dropEarlierPositions(legacy, binding.authority);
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
