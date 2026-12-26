// Installer orchestration only. Authority, hook merging and capture belong to
// the installed engine; keep its identity and pinned runtime across uninstall.
import { clientWritable, clientBlocked } from './client-permissions.mjs';
import { createHmac, randomUUID } from 'node:crypto';
import { LOCAL_CAPTURE_FLAG } from './constants.mjs';
import { cutoverImport } from './local-cutover-runtime.mjs';
import { spawn } from 'node:child_process';
import { link, mkdir, mkdtemp, open, rename, lstat, readdir, readFile, rm, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { boundedJSON, canonicalPath, executableFor, ownedDirectory, localFilesystemError, parseStrictJSON, validPath, engineIdPattern, pidIsDead } from './local-descriptor.mjs';
import { countUnclearRuns } from '../runtime/integrations/codex/unclear-runs.mjs';
import { countReplaced } from '../runtime/integrations/codex/running-host-darwin.mjs';
import { SetupError } from './errors.mjs';

export const RAW_CAP = 200000000;
const file = root => join(root, 'capture-settings.json');
const fail = () => { throw new SetupError('local_recovery_required', 2); };
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
export async function captureSettings(root) {
  let value;
  try { value = await boundedJSON(file(root), 65536, { privateFile: true }); }
  catch (error) { if (error.code === 'ENOENT') return { version: 1, clients: {} }; fail(); }
  if (value?.version !== 1 || !value.clients || typeof value.clients !== 'object' || Array.isArray(value.clients) || Object.keys(value).sort().join(',') !== 'clients,version' ||
      Object.keys(value.clients).some(client => !['claude', 'codex'].includes(client))) fail();
  for (const receipt of Object.values(value.clients)) {
    if (!receipt || typeof receipt.enabled !== 'boolean' || typeof receipt.noticed !== 'boolean' ||
        !engineIdPattern.test(receipt.engineId) || !validPath(receipt.node)) fail();
  }
  return value;
}
// All three writes are installer metadata. Refuse aliases of the store and
// its sidecars before opening any file, including existing symlink targets.
async function metadataPath(path, database) {
  const resolved = await canonicalPath(path), store = await canonicalPath(database);
  const stores = await Promise.all([database, store].flatMap(base =>
    ['', '-wal', '-shm', '-journal'].map(suffix => canonicalPath(base + suffix))));
  if ([store, ...stores].includes(resolved) || /\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$/iu.test(resolved)) fail();
  if (await exists(path)) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail();
  }
}
async function atomicMetadata(path, database, create, text) {
  await ownedDirectory(dirname(path));
  if (await canonicalPath(dirname(path)) !== dirname(path)) fail();
  await metadataPath(path, database);
  const temporary = path + `.tmp-${process.pid}`;
  await metadataPath(temporary, database);
  let handle, created = false;
  try {
    handle = await create(temporary); created = true;
    await handle.writeFile(text); await handle.sync();
    await handle.close(); handle = undefined;
    await metadataPath(path, database);
    await rename(temporary, path);
  } finally {
    try { await handle?.close(); }
    finally { if (created) await rm(temporary, { force: true }); }
  }
}
async function save(root, settings, database) {
  if (Buffer.byteLength(JSON.stringify(settings, null, 2) + '\n') > 65536) fail();
  await atomicMetadata(file(root), database,
    temporary => open(temporary, 'wx', 0o600), JSON.stringify(settings, null, 2) + '\n');
}
async function staleRequests(root, database) {
  await ownedDirectory(root);
  for (const name of await readdir(root)) {
    const match = /^capture-(?:claude|codex)-request\.json\.tmp-([1-9]\d*)$/u.exec(name);
    if (match && pidIsDead(Number(match[1]))) {
      const path = join(root, name);
      await metadataPath(path, database);
      await rm(path, { force: true });
    }
  }
}
async function directory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await ownedDirectory(path);
  if (await canonicalPath(path) !== path) fail();
}
// Client-owned configuration can be readable by others, but never writable.
export async function clientConfigDirectory(client, env, { create = false } = {}) {
  const path = client === 'claude' ? env.CLAUDE_CONFIG_DIR ?? join(await canonicalPath(env.HOME), '.claude') :
    env.CODEX_HOME ?? join(await canonicalPath(env.HOME), '.codex');
  const resolved = typeof path === 'string' ? resolve(path) : path;
  try {
    if (!validPath(path) || await canonicalPath(path) !== resolved) throw new SetupError('local_root_invalid', 2);
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    let stat;
    try { stat = await lstat(path.replace(/\/+$/u, '') || '/'); }
    catch (error) { if (!create && error.code === 'ENOENT') return resolved; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink() || clientWritable(resolved, stat) ||
        (process.getuid && stat.uid !== process.getuid())) {
      throw new SetupError('local_root_invalid', 2, { code: 'insecure_directory' });
    }
    if (await canonicalPath(path) !== resolved) throw new SetupError('local_root_invalid', 2);
    return resolved;
  } catch (error) { throw localFilesystemError(error, 'local_root_invalid'); }
}
export const engineOperatorEnvironment = env => ({
  PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME, TMPDIR: env.TMPDIR, LANG: 'C.UTF-8',
});

// Output is a bounded content-free engine DTO, never a child diagnostic. Kill
// the process group so a timed-out format probe cannot leave a schema child.
export async function engineChild(node, args, { env = process.env, onChild = async () => {}, timeout = 170000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(node, args, { detached: process.platform !== 'win32',
      env: engineOperatorEnvironment(env),
      stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '', stopped = false;
    const kill = () => { stopped = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const timer = setTimeout(kill, timeout);
    const tracking = Promise.resolve(onChild(child.pid)).catch(kill);
    child.stdout.on('data', chunk => { if (text.length + chunk.length > 65536) kill(); else text += chunk; });
    child.on('error', () => { stopped = true; });
    child.on('close', async code => {
      clearTimeout(timer); await tracking; await onChild(null);
      let value; try { value = JSON.parse(text); } catch { /* No arbitrary text escapes. */ }
      resolve(!stopped && value && typeof value.status === 'string' ? { ...value, exitCode: code } :
        { status: 'blocked', reason: stopped ? 'child_unavailable' : 'unexpected_failure', exitCode: code });
    });
  });
}
const engineRoot = (root, receipt) => dirname(dirname(executableFor(root, receipt.engineId)));
const cli = (root, receipt) => join(engineRoot(root, receipt), 'integrations/client/raw/local-setup-cli.mjs');
// An engine from an earlier setup finds the running Codex through /proc only: on macOS its hooks save nothing.
export const codexUnsupported = async (engine, client, { platform = process.platform }) => client === 'codex' && platform === 'darwin' &&
  !await exists(join(engine, 'integrations/codex/running-host-darwin.mjs'));
async function invoke(root, receipt, args, context) {
  return engineChild(receipt.node, [cli(root, receipt), ...args], context);
}
// This release's list of Codex formats. An engine from an earlier setup can
// know fewer formats, and the current engine ignores its verdicts.
const CODEX_FORMATS = new URL('../runtime/integrations/codex/qualification.mjs', import.meta.url).href;
export async function codexCaptureNeedsQualification(root, context, { requireQualified = false } = {}) {
  const receipt = (await captureSettings(root)).clients.codex;
  if (!receipt?.enabled || receipt.retry) return false;
  const packageRoot = engineRoot(root, receipt);
  const qualification = pathToFileURL(join(packageRoot, 'integrations/codex/qualification.mjs')).href;
  const status = pathToFileURL(join(packageRoot, 'integrations/client/raw/local-codex-qualification.mjs')).href;
  const support = join(root, 'capture-support/codex');
  const verdicts = (await readdir(join(support, 'qualification')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).map(name => name.slice(0, -5));
  // A first qualification can remain pending during cutover. A newer pending
  // or failed observation after a successful verdict sends setup to repair.
  // An engine with an older list cannot be repaired. The upgrade replaces it.
  // Another check does not help while the server runs an unknown format.
  const script = `const config = ${JSON.stringify(join(support, 'installation.json'))};
    const { localCodexQualificationStatus } = await import(${JSON.stringify(status)});
    const q = await import(${JSON.stringify(qualification)});
    const { KNOWN_FORMATS } = await import(${JSON.stringify(CODEX_FORMATS)});
    const older = JSON.stringify(q.KNOWN_FORMATS) !== JSON.stringify(KNOWN_FORMATS);
    const current = await localCodexQualificationStatus(config);
    const hosts = await q.observedHosts(config), [host] = hosts;
    const server = hosts.find(({ kind }) => kind === 'app-server');
    const unknown = server && (await q.cachedQualification(config, server)).status === 'changed';
    let needsRepair = false;
    if (${requireQualified} && current.status !== 'qualified') needsRepair = true;
    if (!older && !unknown && host && ['pending', 'failed'].includes(current.status)) {
      for (const identity of ${JSON.stringify(verdicts)}) {
        const verdict = await q.cachedQualification(config, { ...host, identity });
        if (verdict.status === 'qualified') { needsRepair = true; break; }
      }
    }
    console.log(JSON.stringify({ status: needsRepair ? 'requalify' : 'unchanged' }));`;
  const result = await engineChild(receipt.node, ['--input-type=module', '-e', script], { ...context, timeout: 10000 });
  return result.exitCode !== 0 || result.status !== 'unchanged';
}
// The upgrade moves only hooks that are installed. A tool that does not have
// them yet could never be saved again after the upgrade.
export async function captureNotInstalled(root, clients, context) {
  const receipts = (await captureSettings(root)).clients;
  for (const client of clients) {
    const receipt = receipts[client];
    if (!receipt?.enabled || receipt.retry) continue;
    const record = await legacyCaptureRecord(root, client).catch(() => null);
    if (record === undefined || record && record.phase !== 'active') return true;
  }
  return false;
}
// Codex runs its conversations in a background server. The server has its own
// copy of the program, so the command on PATH is not the one the hooks see.
// Check both. The server comes last: it decides the result and the status.
async function codexQualificationScript(module, config, env) {
  const home = await clientConfigDirectory('codex', env).catch(() => null);
  const server = home && join(home, 'packages/app-server-daemon/current/bin/codex');
  const observed = kind => JSON.stringify(join(dirname(config), `qualification/observed-${kind}.json`));
  return `const q=await import(${JSON.stringify(module)}), {realpath,stat,utimes}=await import('node:fs/promises');
    const config=${JSON.stringify(config)}, hosts=[await q.resolveCLI(process.env)];
    // A damaged record of a check stops saving too, but it is no sign that Codex changed.
    await q.repairVerdicts?.(config).catch(()=>{});
    try {
      const binaryPath=await realpath(${JSON.stringify(server)});
      hosts.push({binaryPath,identity:await q.binaryIdentity(binaryPath),kind:'app-server'});
    } catch {/* This Codex has not started a background server. */}
    let verdict;
    for(const host of hosts) if(host) {
      await q.observeHost(config,host);
      verdict=await q.qualifyBinary(config,host);
    }
    if(hosts[1]) {
      const cli=await stat(${observed('cli')}).then(info=>Math.ceil(info.mtimeMs),()=>0);
      const last=new Date(Math.max(Date.now(),cli)+1);
      await utimes(${observed('app-server')},last,last).catch(()=>{});
    }`;
}
async function qualification(root, receipt, context) {
  const module = pathToFileURL(join(engineRoot(root, receipt), 'integrations/codex/qualification.mjs')).href;
  const script = await codexQualificationScript(module, join(root, 'capture-support/codex/installation.json'), context.env) + `
    console.log(JSON.stringify({status:verdict?.status??'pending'}));`;
  return engineChild(receipt.node, ['--input-type=module', '-e', script], { ...context, timeout: 90000 });
}
async function setupVerdict(config) {
  const { observedVerdict } = await cutoverImport('codexVerdicts');
  return observedVerdict(config);
}

export async function activeCodexQualification(node, config, context) {
  const script = await codexQualificationScript(CODEX_FORMATS, config, context.env) + `
    console.log(JSON.stringify({status:verdict?.status??'pending'}));`;
  await engineChild(node, ['--input-type=module', '-e', script], { ...context, timeout: 90000 });
  return setupVerdict(config);
}
// An upgrade also ends the previous engine's verdicts. Check Codex again, and
// report it only when Codex conversations cannot be saved.
export async function checkUpgradedCodex(root, context) {
  const receipt = (await captureSettings(root)).clients.codex;
  let qualification = { status: 'qualified' };
  if (receipt?.enabled && !receipt.retry)
    qualification = await activeCodexQualification(receipt.node, join(root, 'capture-support/codex/installation.json'), context);
  if (context.folder || qualification.status !== 'qualified') showCapture('codex', { status: 'active', qualification }, context);
}
// An upgrade that waits for a confirmation pauses saving for every tool. The
// previous engine can also be unable to read the Codex that runs now.
export async function noteUnsavedConversations(root, context) {
  const { clients } = await captureSettings(root), unsaved = [];
  for (const client of ['claude', 'codex']) {
    const receipt = clients[client];
    if (!receipt?.enabled || receipt.retry) continue;
    const record = await boundedJSON(join(root, 'capture', client, 'installation.json'), 65536, { privateFile: true }).catch(() => null);
    let stopped = record?.phase === 'disabled';
    if (!stopped && client === 'codex') {
      // Read only the saved verdicts: the store can be the reason for a refusal.
      const module = pathToFileURL(join(engineRoot(root, receipt), 'integrations/client/raw/local-codex-qualification.mjs')).href;
      const script = `const { localCodexQualificationStatus } = await import(${JSON.stringify(module)});
        console.log(JSON.stringify(await localCodexQualificationStatus(${JSON.stringify(join(root, 'capture-support/codex/installation.json'))})));`;
      const verdict = await engineChild(receipt.node, ['--input-type=module', '-e', script], { ...context, timeout: 10000 });
      stopped = verdict.status === 'failed';
    }
    if (stopped) unsaved.push(client === 'claude' ? 'Claude Code' : 'Codex');
  }
  if (unsaved.length) {
    context.write(context.t('local_capture_unsaved', { clients: unsaved.length > 1 ? context.t('shared_clients') : unsaved[0] }));
  }
}
// The engine reports the last Codex program that setup or a hook met, and an
// engine of this release whether saving goes on with it. An older engine has no
// report, and its status stays as it was.
export async function currentCodexCheck({ executable, supportPath }, node, context, directory) {
  const module = join(dirname(executable), 'capture-codex-check.mjs');
  if (!await exists(module)) return;
  const beside = name => JSON.stringify(pathToFileURL(join(dirname(executable), name)).href);
  const script = `const {codexCheckStatus}=await import(${JSON.stringify(pathToFileURL(module).href)});
    let result = await codexCheckStatus(${JSON.stringify(supportPath)});
    const {observedVerdict} = await import(${beside('capture-codex-qualification.mjs')});
    if (observedVerdict && result.reason !== 'unsafe_binary') result = await observedVerdict(${JSON.stringify(supportPath)});
    const {codexDiagnostics} = await import(${beside('capture-state.mjs')});
    if (codexDiagnostics && ${!!directory}) result.diagnostics = await codexDiagnostics(${JSON.stringify(directory)});
    console.log(JSON.stringify(result));`;
  return engineChild(node, ['--input-type=module', '-e', script], { ...context, timeout: 10000 });
}
// An earlier engine turns saving on only while its records hold the present number of the disk.
// Linux can give the same disk another number at each start. The folder itself is known by its inode.
// Returns whether a record was corrected, so that the engine can try again.
async function renumberPreparation(installation, database) {
  const profile = join(installation, 'host-profile.json'), prepared = profile + '.prepared.json', activation = profile + '.activation.json';
  let changed = false;
  try {
    const folder = await lstat(join(installation, 'state'), { bigint: true });
    if (!folder.isDirectory()) return false;
    const present = record => record.phase === 'ready' && typeof record.rootDevice === 'string' && record.rootInode === String(folder.ino) ?
      { ...record, rootDevice: String(folder.dev) } : record;
    // The engine compares the copies of the first record word for word.
    const copies = files => ({ ...files, preparationText: JSON.stringify(present(JSON.parse(files.preparationText))) });
    for (const [path, correct] of [[activation, record => ({ ...record, before: copies(record.before), after: copies(record.after) })], [prepared, present]]) {
      if (!await exists(path)) continue;
      const record = await boundedJSON(path, 65536, { privateFile: true }), text = JSON.stringify(correct(record));
      if (text === JSON.stringify(record)) continue;
      await atomicMetadata(path, database, temporary => open(temporary, 'wx', 0o600), text);
      changed = true;
    }
  } catch { return false; } // The engine names what is wrong with a damaged record.
  return changed;
}
async function requestFor(root, descriptor, client, receipt, context) {
  const nativeHome = await clientConfigDirectory(client, context.env, { create: true });
  const sourceRoot = join(nativeHome, client === 'claude' ? 'projects' : 'sessions');
  await mkdir(sourceRoot, { recursive: true, mode: 0o700 });
  if (await canonicalPath(sourceRoot) !== sourceRoot) fail(); // The engine validates source ownership/mode.
  await directory(join(root, 'capture'));
  await directory(join(root, 'capture-usage'));
  await directory(join(root, 'capture-support'));
  const support = join(root, 'capture-support', client);
  await directory(support);
  if (client === 'codex') {
    const config = join(support, 'installation.json');
    await metadataPath(config, descriptor.database.path);
    if (!await exists(config)) {
      await atomicMetadata(config, descriptor.database.path,
        temporary => open(temporary, 'wx', 0o600), '{}\n');
    }
    await boundedJSON(config, 65536, { privateFile: true });
    await directory(join(support, 'qualification'));
  }
  return { version: 'local-raw-setup-request-v1', installationDirectory: join(root, 'capture', client),
    databasePath: descriptor.database.path,
    namespace: { ownerId: descriptor.ownerId, scope: descriptor.projectId === null ? 'personal' : 'project', projectId: descriptor.projectId },
    client: client === 'claude' ? 'claude-code' : 'codex', sourceRoot,
    clientConfigPath: join(nativeHome, client === 'claude' ? 'settings.json' : 'hooks.json'), usageRoot: join(root, 'capture-usage'),
    installation: client === 'claude' ? { pluginRoot: support } : { qualificationConfigPath: join(support, 'installation.json') },
    rawMode: 'local-plain-v1', rawCapBytes: RAW_CAP, dailyCap: 1000, providerApiKeyEnv: 'OPENAI_API_KEY',
    interpretationConsent: false, plaintextRawConsent: true, foregroundConsent: true };
}
const tools = ['claude', 'codex'];
export const label = client => client === 'claude' ? 'Claude Code' : 'Codex';

function preference(settings, descriptor, client) {
  if (settings.clients[client]) return settings.clients[client];
  const desired = descriptor.operation?.checkpoints[client]?.desired;
  return settings.clients[client] = {
    enabled: true, noticed: false,
    engineId: descriptor.migration?.sourceEngineId ?? descriptor.engine?.id ?? desired?.engineId,
    node: descriptor.node ?? desired?.node ?? process.execPath,
  };
}

// A retry describes publication, never consent. Only an explicit choice
// replaces the token, including a repeated choice of the same value.
export async function recordCaptureChoice(root, descriptor, settings, clients, enabled, { first = false, context } = {}) {
  // A request without --client also answers for a tool that was never
  // connected. It keeps waiting for its own request and no longer counts as off.
  const waiting = enabled && context?.unscoped ? tools.filter(client => !clients.includes(client) &&
    settings.clients[client]?.placeholder && !descriptor.clients[client]) : [];
  for (const client of [...clients, ...waiting]) {
    const missing = !settings.clients[client];
    const entry = preference(settings, descriptor, client);
    if (!engineIdPattern.test(entry.engineId) || !validPath(entry.node)) fail();
    if (missing && !descriptor.clients[client]) entry.placeholder = true;
    if (first) entry.currentOnly = true;
    entry.enabled = enabled;
    entry.decision = randomUUID();
    if (waiting.includes(client)) entry.retry = true;
    else delete entry.retry;
  }
  await save(root, settings, descriptor.database.path);
  if (context?.choices) for (const client of [...clients, ...waiting]) context.choices[client] = settings.clients[client].decision;
}

export async function rememberChoices(root) {
  const { clients } = await captureSettings(root);
  return Object.fromEntries(tools.map(client => [client, clients[client]?.decision]));
}

export async function checkChoices(root, context) {
  if (!context?.choices) return;
  const { clients } = await captureSettings(root);
  if (tools.some(client => clients[client]?.decision !== context.choices[client])) {
    const first = Object.values(clients).some(receipt => receipt.currentOnly);
    const advice = context.progress?.localCutover ? 'local_capture_after_upgrade' :
      first ? 'local_capture_use_setup' : 'local_capture_legacy_off';
    throw new SetupError(advice, 2);
  }
}

export function mayEnable(settings, client, { explicit = false, current = false, live = false, first = false } = {}) {
  const entry = settings.clients[client];
  if (entry?.enabled === false) return explicit && !current;
  if (explicit || live) return true;
  return !entry?.retry && !first && !Object.values(settings.clients).some(item => item.currentOnly || !item.enabled);
}

export async function keepCaptureOff(root, descriptor, settings, client) {
  const receipt = preference(settings, descriptor, client);
  receipt.retry = true;
  await save(root, settings, descriptor.database.path);
}

export async function clearPositions(state) {
  if (!await ownedDirectory(state, { missing: true })) return;
  for (const name of ['sessions', 'starts']) {
    const directory = join(state, name);
    if (!await ownedDirectory(directory, { missing: true })) continue;
    // What Codex said must not be kept stays out for good.
    for (const entry of await readdir(directory)) if (!/\.(?:lock|refused)$/u.test(entry)) await unlink(join(directory, entry));
  }
}

// The previous engine moves a position to the present end when saving was turned off and on since. The current engine does
// not: it would refuse that conversation each time. Without the position, it is saved from its next message.
// authority: as the binding writes it. Positions hold a digest of that, and the configuration writes a personal scope differently.
export async function dropEarlierPositions(directory, authority) {
  const { privateRead, privateRemove } = await cutoverImport('state');
  const sessions = join(directory, 'state', 'sessions'), key = Buffer.from((await privateRead(join(directory, 'identity.key'))).trim(), 'hex');
  const present = createHmac('sha256', key).update(JSON.stringify(['local-raw-worker-v1', 'authority', authority])).digest('hex');
  const names = await readdir(sessions).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
    // A damaged file stops its own conversation, and not the upgrade.
    try {
      const { version, authorityCommitment, blockedReason } = parseStrictJSON(await privateRead(join(sessions, name)));
      // A blocked conversation stays blocked.
      if (version !== 'local-raw-cursor-v1' || !/^[a-f0-9]{64}$/u.test(authorityCommitment) || authorityCommitment === present || blockedReason !== null) continue;
      // The position comes last, so that a second try finds what is left.
      for (const suffix of ['.claim.json', '.rearm.json', '.json']) {
        const path = join(sessions, name.slice(0, 64) + suffix);
        if (await exists(path)) await privateRemove(path);
      }
    } catch { continue; }
  }
}

export async function legacyCaptureRecord(root, client) {
  const directory = join(root, 'capture', client);
  if (!await ownedDirectory(directory, { missing: true })) return;
  if (await canonicalPath(directory) !== directory) fail();
  const record = await boundedJSON(join(directory, 'installation.json'), 65536, { privateFile: true })
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (record && (record.version !== 'local-raw-installation-v1' || record.request?.installationDirectory !== directory ||
      record.request.client !== (client === 'claude' ? 'claude-code' : client))) fail();
  return record;
}

// Hooks of both local engines save only the conversations in the folder that setup found. A new folder with the
// same path is another one. Returns the path when it is certain that the folder is gone or replaced.
export async function replacedFolder(root, client, binding) {
  const record = await legacyCaptureRecord(root, client).catch(() => undefined);
  const path = record?.request?.sourceRoot, inode = record?.sourceIdentity?.inode;
  // The hooks of the current engine use the binding. A damaged installation is another problem.
  if (binding && (binding.sourceRoot !== path || binding.sourceIdentity?.inode !== inode)) return;
  if (!validPath(path) || typeof inode !== 'string' || !/^[1-9]\d*$/u.test(inode)) return;
  try { if (String((await lstat(path, { bigint: true })).ino) === inode) return; }
  catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return; }
  return path;
}

// Hooks of an engine from an earlier setup also compare the number of the disk. Linux can give the same disk another
// one when the computer starts again. They save nothing then, although that engine says that saving is on.
async function refusesDisk(root, client, { status, reason }) {
  // Its own records can hold the number, too. Every other reason has to be solved before an upgrade.
  if (status !== 'active' && reason !== 'authority_changed') return false;
  try {
    const { request, sourceIdentity, runtimeRoot } = await legacyCaptureRecord(root, client);
    const { dev, ino } = await lstat(request.sourceRoot, { bigint: true });
    if (String(ino) !== sourceIdentity.inode || String(dev) === sourceIdentity.device || !runtimeRoot.startsWith(join(root, 'engine') + sep)) return false;
    return /sourceIdentity\.device/u.test(await readFile(join(runtimeRoot, 'integrations/client/raw/local-hook.mjs'), 'utf8'));
  } catch { return false; }
}

export async function disableLegacy(root, client, receipt, context) {
  const installation = join(root, 'capture', client);
  if (!await exists(cli(root, receipt))) return 'missing';
  const outcome = await invoke(root, receipt, ['disable', '--installation', installation], context);
  if (outcome.status !== 'disabled') throw new SetupError('local_saving_pending', 2, { client: label(client) });
  return 'disabled';
}

// Persist the reset before retiring the old installation. Setup may be
// interrupted after publishing its new descriptor, or select only one tool.
export async function retireCapturePreferences(root, descriptor) {
  const settings = await captureSettings(root);
  if (!Object.keys(settings.clients).length) return;
  for (const receipt of Object.values(settings.clients)) {
    Object.assign(receipt, { fresh: true, noticed: false });
  }
  await save(root, settings, descriptor.database.path);
}

// The legacy init DTO does not return an inode. Initialize under a private
// name, pin that inode, then publish without replacing a concurrent first open.
async function createFreshStore(root, receipt, context, database, fresh) {
  const directory = await mkdtemp(join(dirname(database), '.setup-'));
  const staged = join(directory, 'memory.sqlite');
  try {
    const result = await invoke(root, receipt, ['init', '--database', staged], context);
    if (result.status !== 'initialized') return result;
    const info = await lstat(staged, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid()) ||
        (info.mode & 0o7777n) !== 0o600n) fail();
    try { await link(staged, database); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return result; // Keep ordinary v1 setup, without an automatic confirmation.
    }
    fresh.identity = [info.dev, info.ino].join(':');
    return result;
  } finally {
    await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  }
}

export async function captureReady(root, clients, context, { handoffOnly = false } = {}) {
  const settings = await captureSettings(root);
  for (const { client } of clients) {
    const receipt = settings.clients[client];
    if (!receipt?.enabled || receipt.retry) return false;
    const outcome = await invoke(root, receipt, ['status', '--installation', join(root, 'capture', client)],
      { ...context, timeout: 10000 });
    if (outcome.status !== (receipt.currentOnly ? 'prepared' : 'active')) return false;
    if (!handoffOnly && client === 'codex' && outcome.qualification?.status !== 'qualified') return false;
  }
  return true;
}

export async function configureCapture(root, descriptor, selected, context, { enabled, uninstall = false, privacyShown = false, fresh, currentOnly = false } = {}) {
  if (!descriptor && !uninstall) fail();
  await directory(root);
  if (descriptor) {
    await metadataPath(file(root), descriptor.database.path);
    await staleRequests(root, descriptor.database.path);
  }
  const settings = await captureSettings(root), outcomes = [];
  // A later scoped setup may introduce another client. It must inherit
  // the same prohibition on publishing legacy hooks.
  currentOnly ||= Object.values(settings.clients).some(receipt => receipt.currentOnly);
  for (const client of selected) {
    if (uninstall && (!settings.clients[client] || settings.clients[client].placeholder)) continue;
    const record = await legacyCaptureRecord(root, client);
    const live = !!context.registered?.[client] && ['active', 'rearm_required'].includes(record?.phase);
    const explicit = enabled === true;
    const enable = !uninstall && enabled !== false && mayEnable(settings, client, { explicit, live, first: currentOnly });
    if (enable) await clientConfigDirectory(client, context.env);
    const receipt = preference(settings, descriptor, client);
    if (!uninstall && (receipt.placeholder || !record)) {
      receipt.engineId = descriptor.engine.id;
      receipt.node = descriptor.node;
      delete receipt.placeholder;
    }
    if (currentOnly) receipt.currentOnly = true;
    if (!uninstall && receipt.fresh === true) {
      receipt.engineId = descriptor.engine.id;
      receipt.node = descriptor.node;
      delete receipt.fresh;
    }
    const kept = !uninstall && enabled !== false && !enable && receipt.enabled;
    if (enable && record && (record.phase === 'disabling' || !receipt.enabled && record.phase !== 'disabled')) {
      if (await disableLegacy(root, client, receipt, context) !== 'disabled') fail();
    }
    if (!uninstall && enabled === false) await recordCaptureChoice(root, descriptor, settings, [client], false);
    else if (enable && explicit) await recordCaptureChoice(root, descriptor, settings, [client], true, { context });
    else if (kept) await keepCaptureOff(root, descriptor, settings, client);
    else if (descriptor && !uninstall) await save(root, settings, descriptor.database.path);
    const installation = join(root, 'capture', client);
    let outcome;
    if (enable && !receipt.noticed) {
      context.write(context.t(privacyShown ? 'local_capture_setup_notice' : 'local_capture_notice', {
        client: client === 'claude' ? 'Claude Code' : 'Codex',
      }));
      if (client === 'codex' && !context.requireActiveCapture) context.write(context.t('local_capture_codex_approval'));
      receipt.noticed = true; await save(root, settings, descriptor.database.path);
    }
    if (!enable) {
      // A partial first opt-in has no legacy hooks. Keep the prepared
      // authority for the next explicit request. Disabling it is permanent.
      const dormant = kept && currentOnly && record?.phase === 'prepared';
      outcome = !dormant && record && (uninstall || record.phase !== 'disabled') ?
        await invoke(root, receipt, ['disable', '--installation', installation], context) : { status: 'disabled' };
    } else {
      const request = await requestFor(root, descriptor, client, receipt, context);
      if (client === 'codex') {
        await qualification(root, receipt, context);
      }
      // A configuration conflict must not consume the one unopened-store
      // opportunity for a first opt-in. The engine rechecks at preparation.
      if (receipt.currentOnly && fresh && !fresh.identity) {
        const { cutoverImport } = await import('./local-cutover-runtime.mjs');
        const { nativeSnapshot, mergeNative } = await cutoverImport('files');
        try {
          const before = await nativeSnapshot(request.clientConfigPath, request);
          mergeNative(before.text, request, false, { own: false });
        } catch {
          outcome = { status: 'blocked' };
        }
      }
      if (!outcome && !await exists(descriptor.database.path)) {
        const initialized = fresh && !fresh.identity
          ? await createFreshStore(root, receipt, context, descriptor.database.path, fresh)
          : await invoke(root, receipt, ['init', '--database', descriptor.database.path], context);
        if (initialized.status !== 'initialized') { outcome = initialized; }
      }
      if (!outcome) {
        const requestPath = join(root, `capture-${client}-request.json`);
        // Sensitive paths, namespace and consent metadata only; requestFor
        // never includes conversation text, credentials or transcript bytes.
        await metadataPath(requestPath, descriptor.database.path);
        if (await exists(requestPath)) await boundedJSON(requestPath, 65536, { privateFile: true });
        await atomicMetadata(requestPath, descriptor.database.path,
          temporary => open(temporary, 'wx', 0o600), JSON.stringify(request) + '\n');
        // An opt-in after an unopened opt-out may prepare authority, but
        // only the current engine may publish hooks. Legacy setup can
        // implicitly activate an existing installation, so never replay it.
        const existing = await exists(join(installation, 'installation.json'));
        if (!receipt.currentOnly || !existing) {
          const turnOn = async () => enabled === true && existing ?
            await invoke(root, receipt, ['activate', '--installation', installation], context) :
            await invoke(root, receipt, ['setup', '--request', requestPath], context);
          outcome = await turnOn();
          if (existing && outcome.status === 'blocked' && await renumberPreparation(installation, descriptor.database.path)) outcome = await turnOn();
          if (!receipt.currentOnly && outcome.status === 'prepared') {
            outcome = await invoke(root, receipt, ['activate', '--installation', installation], context);
          }
        }
      }
    }
    // Read the same cache-only observation as status, including after a failed
    // action. Never report capture from an intermediate action result.
    if (enable) {
      outcome = await invoke(root, receipt, ['status', '--installation', installation], { ...context, timeout: 10000 });
    }
    if (receipt.currentOnly && outcome.status === 'prepared' &&
        (client !== 'codex' || outcome.qualification?.status === 'qualified')) {
      outcomes.push({ client, requested: true, prepared: true, state: 'prepared', qualification: outcome.qualification });
      continue;
    }
    const summary = showCapture(client, outcome, { ...context, previousEngine: !fresh && !descriptor?.migration?.cutover,
      unsupported: await codexUnsupported(engineRoot(root, receipt), client, context),
      folder: outcome.status === 'active' ? await replacedFolder(root, client) : undefined,
      disk: await refusesDisk(root, client, outcome) },
      await captureSkippedOverLimitRecords(root, client));
    outcomes.push({ client, requested: enable,
      cannotPrepare: currentOnly && record?.phase === 'disabled',
      offerCapture: kept ? currentOnly ? 'setup' : 'config' : undefined, prepared: outcome.status === 'prepared', ...summary });
    // A disable refusal must stop uninstall before engine/MCP detachment.
    if (!enable && outcome.status !== 'disabled') fail();
  }
  return outcomes;
}
// Another setup does not put lost entries back. Uninstall and setup of that tool alone do, and leave the other tool as it
// is: without its name, setup turns saving on for a tool that never had it, or for neither when one of them is off.
export function showEntriesBack({ write, t }, tools, { first = [], last = [] } = {}) {
  for (const { conflict } of tools) if (conflict) {
    write(t('local_capture_entries_conflict'));
    (write.literal ?? write)(conflict);
  }
  write(t('local_capture_entries_back'));
  // Turning saving off can wait for an upgrade that cannot go on. It stays off then.
  const own = tools.flatMap(({ client, off }) => ['uninstall --local', `setup --local ${off ? '--no-capture' : LOCAL_CAPTURE_FLAG}`].map(command => `${command} --client ${client}`));
  for (const command of [...first, ...own, ...last]) (write.literal ?? write)('npx @cairn-ink/memory ' + command);
}
// upgrade: the next setup --local prepares the local upgrade, so it is the next step instead of reopening.
export function finishCaptureSetup(outcomes, { write, t, progress, requireActiveCapture }, { upgrade = false } = {}) {
  const lost = outcomes.flatMap(value => value.entries || []);
  // Repair and reattachment can only restore existing capture authority.
  if (requireActiveCapture && (!outcomes.length || outcomes.some(value => value.state !== 'on'))) {
    const off = outcomes.filter(value => value.state === 'off');
    if (off.length === 1 && outcomes.length > 1) {
      write(t('local_capture_client_disabled', { client: off[0].client === 'claude' ? 'Claude Code' : 'Codex' }));
    } else if (lost.length) showEntriesBack({ write, t }, lost);
    else write(t(off.length ? 'local_capture_after_upgrade' : 'local_capture_retry'));
    return 2;
  }
  const offers = outcomes.filter(value => value.offerCapture);
  if (offers.length && !outcomes.some(value => value.failed)) {
    for (const { client, offerCapture, cannotPrepare } of offers) {
      if (cannotPrepare) write(t('local_capture_disabled_handoff'));
      else if (offerCapture === 'unavailable') write(t('local_capture_client_added', { client: label(client) }));
      else {
        write(t('local_saving_kept', { client: label(client) }));
        write.literal('npx @cairn-ink/memory ' + (offerCapture === 'setup' ?
          `setup --local ${LOCAL_CAPTURE_FLAG}` : 'config --local-capture on --client ' + client));
      }
    }
    return 0;
  }
  for (const outcome of outcomes) for (const line of outcome.advice ?? []) write(line);
  const inactive = outcomes.filter(value => value.requested && value.state !== 'on');
  const operatedOn = client => progress?.['local_' + client] || outcomes.some(outcome => outcome.client === client);
  const claude = operatedOn('claude'), codex = operatedOn('codex');
  if (!inactive.length) write(t('local_done'));
  if (upgrade && !inactive.length) {
    write(t('local_next_finish_upgrade'));
    write.literal('npx @cairn-ink/memory setup --local');
    return 0;
  }
  if (claude && codex) write(t('next_reopen'));
  else if (claude || codex) write(t('local_next_reopen', { client: claude ? 'Claude Code' : 'Codex' }));
  if (!inactive.length) return 0;
  write(inactive.map(value => t(value.temporary && !value.folder && !value.disk ? 'local_capture_setup_waiting' : 'local_capture_setup_off', {
    client: value.client === 'claude' ? 'Claude Code' : 'Codex', reason: value.reason,
  })).join(' '));
  if (lost.length) showEntriesBack({ write, t }, lost);
  return inactive.some(value => !value.temporary) ? 2 : 0;
}
export async function captureSkippedOverLimitRecords(root, client) {
  const directory = join(root, 'capture', client, 'state', 'sessions');
  let names;
  try {
    if (!await ownedDirectory(directory, { missing: true }) || await canonicalPath(directory) !== directory) return 0;
    names = await readdir(directory);
  } catch { return 0; }
  let total = 0;
  for (const name of names) {
    const session = /^([a-f0-9]{64})\.record-limit\.json$/u.exec(name)?.[1];
    if (!session) continue;
    try {
      const sidecar = await boundedJSON(join(directory, name), 1024, { privateFile: true });
      const { skippedOverLimitRecords, throughOffset, sourceIdentity, rearmRevision } = sidecar ?? {};
      if (!Number.isSafeInteger(skippedOverLimitRecords) || skippedOverLimitRecords < 1 ||
          !Number.isSafeInteger(throughOffset) || throughOffset < 1 || typeof sourceIdentity !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(sourceIdentity) || !Number.isSafeInteger(rearmRevision) || rearmRevision < 0) continue;
      const cursor = await boundedJSON(join(directory, session + '.json'), 65536, { privateFile: true });
      if (cursor?.version !== 'local-raw-cursor-v1' || cursor.sessionKey !== session || cursor.source?.identity !== sourceIdentity ||
          (cursor.rearmRevision ?? 0) !== rearmRevision || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0) continue;
      // The sidecar can be one increment ahead of the durable cursor.
      total += skippedOverLimitRecords - Number(throughOffset > cursor.offset);
    } catch { /* An unreadable session diagnostic contributes no count. */ }
  }
  return Math.min(total, Number.MAX_SAFE_INTEGER);
}

// Conversations of Claude Code that the hooks do not go on with: a save that failed for good, or a position that is
// gone or unreadable. Codex has its own count, which also names the reason.
export async function stoppedConversations(root, client) {
  const directory = join(root, 'capture', client, 'state', 'sessions'), day = 86400000;
  let names, stopped = 0;
  try {
    if (!await ownedDirectory(directory, { missing: true }) || await canonicalPath(directory) !== directory) return 0;
    names = new Set(await readdir(directory));
  } catch { return 0; }
  for (const name of names) {
    const session = /^([a-f0-9]{64})\.claim\.json$/u.exec(name)?.[1];
    if (!session) continue;
    try {
      const own = suffix => names.has(session + suffix), position = join(directory, session + '.json');
      const age = Date.now() - (await lstat(own('.json') ? position : join(directory, name))).mtimeMs;
      // The claim comes first, and the position right after it.
      if (age < (own('.json') ? 0 : 60000) || age > 30 * day) continue;
      const reason = own('.json') ? (await boundedJSON(position, 65536, { privateFile: true }).catch(error => {
        // A hook can put the next position in this place while it is read.
        if (error.message === 'changed' || error.code === 'ENOENT') return { blockedReason: null };
        throw error;
      })).blockedReason : 'state_invalid';
      // The next hook tries these two once more, unless a mark says that it did.
      const again = { record_limit: '.record-limit-block', source_unavailable: '.source-unavailable-block' }[reason];
      if (reason !== null && !(again && !own(again))) stopped++;
    } catch { stopped++; }
  }
  return stopped;
}

// Only the previous engine has a size limit.
// folder: hooks are on, but their folder of conversations was replaced. Only the words change, not the outcome.
// disk: the same for hooks that refuse the present number of the disk.
// Nothing else may promise then that conversations are saved, or will be.
export function showCapture(client, outcome, { write, t, requireActiveCapture, advice, previousEngine, unsupported, folder, disk }, skippedOverLimitRecords = 0) {
  const macCodex = unsupported && outcome.status !== 'disabled';
  if (macCodex && ['active', 'prepared'].includes(outcome.status)) outcome = { status:'blocked', reason:'qualification_required' };
  // A retained older runtime may omit the DTO. Keep capture status waiting
  // rather than infer a qualified host or inspect its private cache ourselves.
  const verdict = client === 'codex' ? outcome.qualification ??
    (['active', 'prepared'].includes(outcome.status) ? { status: 'pending', reason: 'qualification_required' } : undefined) : undefined;
  const waiting = verdict && !['qualified','unchecked'].includes(verdict.status);
  const state = outcome.status === 'active' && !waiting ? 'on' : outcome.status === 'disabled' ? 'off' : 'blocked';
  const allowedReasons = new Set(['not_installed','prepared','rearm_required','recovery_required','configuration_conflict','configuration_changed',
    'invalid_input','declined','source_refused','event_refused','unsafe_path','store_invalid','authority_bound','authority_changed','qualification_required','runtime_unavailable','busy','cancelled','child_unavailable','unexpected_failure']);
  const reason = waiting ? 'qualification_required' : state === 'blocked' ? (allowedReasons.has(outcome.reason) ? outcome.reason : outcome.status === 'prepared' ? 'prepared' : outcome.status === 'busy' ? 'busy' : outcome.status === 'declined' ? 'declined' : 'not_installed') : state;
  const suffix = skippedOverLimitRecords > 0 ? ' ' + t('local_capture_skipped_over_limit_records', { count: skippedOverLimitRecords }) : '';
  const refused = folder || disk, unsaved = refused && state === 'on';
  write(t('local_capture_status', { client: client === 'claude' ? 'Claude Code' : 'Codex', state: unsaved ? 'off' : state, reason: unsaved ? 'off' : reason,
    cap: previousEngine ? t('local_capture_previous_cap') : '' }) + suffix);
  if (client === 'codex' && state !== 'off' && !unsaved) {
    const advise = refused ? () => {} : advice ? line => advice.push(line) : write;
    if (!requireActiveCapture && macCodex) (refused ? write : advise)(t('local_capture_codex_macos'));
    if (!requireActiveCapture || state === 'on') advise(t('local_capture_codex_approval'));
    if (verdict?.status === 'unchecked' || verdict?.status === 'changed' && !refused) {
      // Saving can be off for another reason, which the line above names.
      if (verdict.status === 'changed' || state === 'on') write(t('local_capture_codex_' + verdict.status));
    } else if (verdict) {
      const status = ['qualified', 'pending', 'failed', 'changed'].includes(verdict.status) ? verdict.status : 'pending';
      const reason = /^[a-z_]{1,64}$/.test(verdict.reason ?? '') ? verdict.reason : 'qualification_required';
      write(t('local_capture_qualification_status', { state: status, reason }));
      if (!requireActiveCapture) advise(t(waiting ? 'local_capture_qualification' : 'local_capture_last_qualified'));
    } else if (!requireActiveCapture && !macCodex && outcome.reason === 'qualification_required') advise(t('local_capture_qualification'));
  }
  if (folder) {
    write(t('local_capture_folder_replaced', { client: label(client) }));
    (write.literal ?? write)(folder);
    write(t('local_capture_folder_back', { client }));
  } else if (disk) {
    write(t('local_capture_disk_number', { client: label(client) }));
    (write.literal ?? write)('npx @cairn-ink/memory setup --local');
  }
  return { state, reason, temporary: outcome.status === 'active' && outcome.qualification?.status === 'pending', ...(folder && { folder }), ...(disk && { disk }) };
}
// A disabled journal is published only after SQL authority has been revoked.
// It can also be published on a hook-removal failure, so require the native
// hooks to be gone as well. No retained executable is needed for this proof.
async function captureDisabled(root, client, context) {
  try {
    const installation = join(root, 'capture', client);
    const nativeHome = await clientConfigDirectory(client, context.env);
    const nativePath = join(nativeHome, client === 'claude' ? 'settings.json' : 'hooks.json');
    if (await exists(installation)) {
      await ownedDirectory(installation);
      const record = await boundedJSON(join(installation, 'installation.json'), 65536, { privateFile: true });
      if (record.version !== 'local-raw-installation-v1' || record.phase !== 'disabled' ||
          record.request?.installationDirectory !== installation || record.request.clientConfigPath !== nativePath ||
          record.request.client !== (client === 'claude' ? 'claude-code' : 'codex')) return false;
    }
    if (!await exists(nativePath)) return true;
    const stat = await lstat(nativePath);
    if (stat.nlink !== 1 || clientWritable(nativePath, stat) || (process.getuid && stat.uid !== process.getuid())) return false;
    const native = await boundedJSON(nativePath, 1048576);
    if (native.hooks === undefined) return true;
    if (!native.hooks || typeof native.hooks !== 'object' || Array.isArray(native.hooks)) return false;
    for (const groups of Object.values(native.hooks)) {
      if (!Array.isArray(groups)) return false;
      for (const group of groups) {
        if (!Array.isArray(group?.hooks)) return false;
        for (const hook of group.hooks) {
          if (!hook || typeof hook !== 'object') return false;
          if (typeof hook.command === 'string' && /cairn[-_/ ]?memory|integrations\/codex\/entry\.mjs|scripts\/launch-capture\.mjs|local-setup-cli\.mjs/i.test(hook.command)) return false;
        }
      }
    }
    return true;
  } catch { return false; }
}
// The hook accepts future fields, even if the installer cannot edit them.
export async function currentSavingStatus(root, client, { t, write }) {
  const path = file(root);
  try {
    const { privateRead } = await cutoverImport('state');
    const text = await privateRead(path, { missing: true });
    if (text === undefined) return true;
    const { version, clients } = JSON.parse(text);
    if (version !== 1 || !clients || typeof clients !== 'object' || Array.isArray(clients)) fail();
    if (!Object.hasOwn(clients, client)) return true;
    if (typeof clients[client]?.enabled !== 'boolean') fail();
    return clients[client].enabled;
  } catch {
    write.literal(t('local_saving_unreadable', { client: label(client), path }));
  }
}

export async function captureStatus(root, client, { previousEngine = true, ...rest }) {
  const context = { ...rest, previousEngine };
  const receipt = (await captureSettings(root)).clients[client];
  if (!receipt || receipt.placeholder) return; // 0.6.5 descriptors retain their established status shape.
  const skippedOverLimitRecords = await captureSkippedOverLimitRecords(root, client);
  if (!receipt.enabled || receipt.retry) {
    if (await captureDisabled(root, client, context)) showCapture(client, { status: 'disabled' }, context, skippedOverLimitRecords);
    else context.write(context.t('local_capture_disable_interrupted', { client: client === 'claude' ? 'Claude Code' : 'Codex' }));
    return;
  }
  if (await clientBlocked(client, context, { saving: true })) return;
  const outcome = await invoke(root, receipt, ['status', '--installation', join(root, 'capture', client)], { ...context, timeout: 10000 });
  const unsupported = await codexUnsupported(engineRoot(root, receipt), client, context);
  const folder = outcome.status === 'active' ? await replacedFolder(root, client) : undefined;
  const disk = await refusesDisk(root, client, outcome);
  showCapture(client, outcome, { ...context, unsupported, folder, disk }, skippedOverLimitRecords);
  if (client === 'codex') await showUnsavedCodex(root, { ...context, unsupported });
  else if (outcome.status === 'active' && !folder && !disk) await showStoppedClaude(root, context);
}
export async function showStoppedClaude(root, { write, t }) {
  const count = await stoppedConversations(root, 'claude');
  if (count) write('Claude Code: ' + t('local_capture_claude_stopped', { count }));
}
// The conversations that the hooks have left out, and the open programs for which they save nothing. Both local engines count in one folder.
export async function showUnsavedCodex(root, { write, t, unsupported, platform = process.platform }) {
  const unclear = await countUnclearRuns(join(root, 'capture', 'codex'));
  if (unclear) write(t('codex_unclear_runs', { count: unclear }));
  const replaced = platform === 'darwin' && !unsupported && await countReplaced();
  if (replaced) write(t('codex_replaced', { count: replaced }));
}
export async function retainedCapture(root) { return Object.values((await captureSettings(root)).clients).some(entry => !entry.placeholder); }
