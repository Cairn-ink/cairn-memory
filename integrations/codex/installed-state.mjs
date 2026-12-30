import { open, readdir, unlink } from 'node:fs/promises';
import { readControlState } from '../client/control-state.mjs';
import { hostedTargetId } from '../client/transport-hosted.mjs';
import { accountFingerprint } from '../client/account.mjs';
import { hostedPauseRecord } from '../client/hosted-pause.mjs';
import { conforms } from '../client/hosted-contract.mjs';
import { validateUsage } from '../client/runtime-usage.mjs';
import { join, isAbsolute, dirname } from 'node:path';
import { PARSER_REVISION } from './parser.mjs';
import { stateLock } from '../client/state-lock.mjs';
import { privateRemove, privateRead, privateWrite, privateList, checkedPath } from '../client/private-state.mjs';
import { normalizeEndpoint } from '../client/config.mjs';
import { validVersion } from './qualification.mjs';

export const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && Object.keys(value).every(key => names.includes(key));
export function validateInstallation(value) {
  const legacy = value && !Object.hasOwn(value, 'captureExec');
  if ((!legacy && typeof value?.captureExec !== 'boolean') ||
      !exact(value, ['version','enabled','hostVersion','codex','node','home','root','pairingRecord','usesClaude',
    'endpoint','runtime','dailyCap', ...(legacy ? [] : ['captureExec'])]) || value.version !== 1 || typeof value.enabled !== 'boolean' ||
    !validVersion(value.hostVersion) || typeof value.usesClaude !== 'boolean' ||
    ![value.codex,value.node,value.home,value.root,value.runtime].every(path => typeof path === 'string' && isAbsolute(path)) ||
    !(value.pairingRecord === null || (typeof value.pairingRecord === 'string' && isAbsolute(value.pairingRecord))) ||
    !Number.isSafeInteger(value.dailyCap) || value.dailyCap < 1 || value.dailyCap > 100000 ||
    normalizeEndpoint(value.endpoint) !== value.endpoint) throw new Error('invalid_installation');
  return value;
}
export async function readInstallation(path) {
  await checkedPath(dirname(path), { directory: true });
  return validateInstallation(JSON.parse(await privateRead(path)));
}
export async function readCredential(path, endpoint) {
  const value = JSON.parse(await privateRead(join(dirname(path), 'credential.json')));
  if (!exact(value, ['version','endpoint','token']) || value.version !== 1 || value.endpoint !== endpoint ||
    typeof value.token !== 'string' || !value.token || value.token.length > 8192 ||
    /[\s\x00-\x1f\x7f]/u.test(value.token)) throw new Error('invalid_credential');
  return value.token;
}
// A pause on the website belongs to one account. Two accounts can use this computer.
export const withAccount = async (config, token) =>
  ({ ...config, hostedAccount: await accountFingerprint(config.endpoint, token) });
// What the website said last to the account of this token, or undefined. Clients before
// this one, and those that name no account, kept one record for each address.
export async function lastPauseBytes(config, token) {
  const read = own => privateRead(join(config.root,'hosted-pause',hostedPauseRecord(own)+'.json'),{missing:true});
  return (token === undefined ? undefined : await read(await withAccount(config,token))) ?? read(config);
}
// Prompt-recall kill switch: owner-private prompt-recall.json beside the
// installation. Absent means the A7-qualified default (on). {"version":1,
// "enabled":false} turns injection off; unreadable, unsafe or malformed fails closed.
export async function promptRecallEnabled(path) {
  try {
    const bytes = await privateRead(join(dirname(path), 'prompt-recall.json'), { missing: true });
    if (bytes === undefined) return true;
    const value = JSON.parse(bytes);
    return exact(value, ['version','enabled']) && value.version === 1 && value.enabled === true;
  } catch { return false; }
}
export const writePromptRecall = (path, enabled) => privateWrite(join(dirname(path), 'prompt-recall.json'),
  JSON.stringify({ version: 1, enabled }));
export const writeCredential = (path, endpoint, token) => privateWrite(join(dirname(path), 'credential.json'),
  JSON.stringify({ version: 1, endpoint, token }));

// Deliberately closed: do not inherit host tokens, proxy credentials, Node
// preload/debug flags or plugin options into the launcher, worker or version CLI.
// Windows needs a few more to start a program, to reach the network and to have a place for temporary files.
export function windowsEnvironment(home) {
  if (process.platform !== 'win32') return {};
  return { USERPROFILE: home, ...Object.fromEntries(['SystemRoot','SystemDrive','TEMP','TMP','LOCALAPPDATA','APPDATA','PATHEXT'].filter(name => process.env[name]).map(name => [name, process.env[name]])) };
}
export function childEnvironment(home) {
  return { HOME: home, ...windowsEnvironment(home), PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), LANG: 'C.UTF-8' };
}

// On Windows a program that the hook starts keeps the hook open, so the shell of the hook starts it after the hook
// (packages/setup/lib/codex-runtime.mjs says why). What it gets waits in a file: positions and paths, never text of a conversation.
const taskName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:worker|qualify)$/u;
const taskPath = (configPath, id, task) => join(dirname(configPath), 'background', `${id}.${task}`);
export const validTask = (id, task) => typeof id === 'string' && taskName.test(`${id}.${task}`);
// How long each piece of work waits already. A program takes its own within seconds.
async function waitingTasks(configPath) {
  const folder = join(dirname(configPath), 'background'), waiting = [];
  for (const name of await privateList(folder, { missing: true }).catch(() => []) ?? []) {
    if (!taskName.test(name)) continue;
    const path = join(folder, name), info = await checkedPath(path, { missing: true }).catch(() => undefined);
    if (info) waiting.push({ path, saves: name.endsWith('.worker'), age: Date.now() - info.mtimeMs });
  }
  return waiting;
}
// One whose program never started. The next turn saves what it was for.
const stuckAfter = 120000;
const dropOldTasks = async (configPath, limit = 600000) => {
  for (const { path, age } of await waitingTasks(configPath)) if (age > limit) await privateRemove(path).catch(() => {});
};
/** Whether the last saving still waits for its program: then nothing is being saved. A check of Codex is no saving. */
export const backgroundStuck = async configPath => (await waitingTasks(configPath)).some(({ saves, age }) => saves && age > stuckAfter);
export async function leaveTask(configPath, id, task, content) {
  await dropOldTasks(configPath);
  await privateWrite(taskPath(configPath, id, task), content);
}
export async function takeTask(configPath, id, task) {
  const path = taskPath(configPath, id, task), content = await privateRead(path, { missing: true });
  if (content === undefined) return undefined;
  // Saving works again, so what is still said to be stuck goes, too.
  await privateRemove(path); await dropOldTasks(configPath, task === 'worker' ? stuckAfter : undefined);
  return content;
}
// The shell gives everything that Codex has. A background program gets what it would get from the hook.
export function onlyEnvironment(wanted, cwd) {
  const names = new Set(Object.keys(wanted).map(name => name.toUpperCase()));
  for (const name of Object.keys(process.env)) if (!names.has(name.toUpperCase())) delete process.env[name];
  Object.assign(process.env, wanted);
  if (cwd) process.chdir(cwd);
}
export function clientOptions(config) {
  return { client: 'codex', home: config.home, root: config.root, usesClaude: config.usesClaude,
    isolatedCodex: !config.usesClaude && config.root !== join(config.home, '.cairn-memory'),
    pairingRecord: config.pairingRecord ?? undefined, env: childEnvironment(config.home) };
}

// Diagnostics are local, content-free and never authority for capture or recall.
const attemptPath = configPath => join(dirname(configPath),'codex-qualification-attempt.json');
const validIdentity = identity => typeof identity === 'string' && /^[a-f0-9]{64}$/u.test(identity);
const validTime = time => Number.isSafeInteger(time) && time >= 0 && time <= 8640000000000000;
export async function recordQualificationAttempt(configPath, host, {now = Date.now} = {}) {
  try {
    const finishedAt = now();
    if (!validIdentity(host?.identity) || !validTime(finishedAt)) return;
    await privateWrite(attemptPath(configPath), JSON.stringify({version:1,identity:host.identity,finishedAt}));
  } catch { /* Attempt history must never change qualification or its cache. */ }
}
export async function pendingCaptureNotice(configPath, host, {now = Date.now} = {}) {
  try {
    if (!validIdentity(host?.identity)) return false;
    await checkedPath(dirname(configPath), {directory:true});
    const directory = join(dirname(configPath),'qualification');
    await checkedPath(directory, {directory:true,missing:true});
    const marker = join(directory,host.identity+'.pending');
    const pending = await privateRead(marker, {missing:true});
    // Qualifier markers are empty. Only ENOENT is absence; unsafe or malformed
    // marker/history reads suppress this invocation even if other evidence exists.
    if (pending !== undefined && pending !== '') return false;
    const info = pending === undefined ? undefined : await checkedPath(marker);
    const raw = await privateRead(attemptPath(configPath), {missing:true});
    let attempt;
    if (raw !== undefined) {
      attempt = JSON.parse(raw);
      if (!exact(attempt,['version','identity','finishedAt']) || attempt.version !== 1 ||
          !validIdentity(attempt.identity) || !validTime(attempt.finishedAt)) return false;
    }
    return attempt?.identity === host.identity || Boolean(info && now()-info.mtimeMs >= 600000);
  } catch { return false; }
}
const claimPattern = /^capture-stop-notice-(\d{4}-\d{2}-\d{2})\.claim$/u;
async function pruneNoticeClaims(directory, today) {
  try {
    // Retain seven prior local dates: a reversal of up to seven days cannot
    // repeat a claimed notice. A larger reversal may notify again after pruning.
    const cutoff = new Date(`${today}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate()-7);
    const oldest = cutoff.toISOString().slice(0,10);
    let removed = 0;
    for (const name of await readdir(directory)) {
      const match = claimPattern.exec(name);
      if (!match || match[1] >= oldest) continue;
      if (removed++ >= 32) break;
      await unlink(join(directory,name)).catch(()=>{});
    }
  } catch { /* Pruning is bounded best effort, including already-claimed days. */ }
}
export const formatChanged = {
  zh: 'Codex 換了格式，Cairn 正在等更新，這段時間先不存。更新後，之前存過的對話會補存這段；停著時新開的對話，從更新後開始存。更新：npx @cairn-ink/memory setup',
  en: 'Codex changed its format. Saving is paused until Cairn is updated. After the update, conversations that were saved before catch up on this time; conversations started during the pause are saved from the update on. Update: npx @cairn-ink/memory setup',
};
export const formatUnread = {
  zh: 'Codex 改了格式，最近有些內容沒有存到。更新 Cairn 後就會恢復正常：npx @cairn-ink/memory setup',
  en: 'Codex changed its format, and some recent content was not saved. Update Cairn to fix this: npx @cairn-ink/memory setup',
};
const unreadPath = root => join(root,'codex-unread.json');
export async function unreadCount(root, now = Date.now()) {
  try {
    const value = JSON.parse(await privateRead(unreadPath(root), {missing:true}) ?? 'null');
    if (exact(value,['version','parserRevision','count','at']) && value.version === 1 &&
        value.parserRevision === PARSER_REVISION && validTime(value.at) && value.at <= now &&
        now - value.at < 7 * 86400000 && Number.isSafeInteger(value.count) && value.count > 0)
      return value.count;
  } catch { /* Ignore unreadable diagnostics. */ }
  return 0;
}
export async function recordUnread(root, { unread, messages }, at) {
  if (!unread && !messages) return;
  try {
    if (!unread && !await checkedPath(unreadPath(root),{missing:true})) return;
    await stateLock(join(root,'codex-unread.lock'), async () => {
      if (!unread) return privateRemove(unreadPath(root));
      const count = await unreadCount(root, at) + 1;
      await privateWrite(unreadPath(root), JSON.stringify({version:1,parserRevision:PARSER_REVISION,count,at}));
    });
  } catch { /* Saving never depends on diagnostics. */ }
}

export async function captureStopNotice(configPath, config, input, qualification,
  { now = Date.now, env = process.env, signal } = {}) {
  try {
    if (!config.enabled || signal?.aborted || input?.hook_event_name !== 'SessionStart' ||
        input.agent_id != null || input.agent_type != null) return '';
    const format = qualification.status === 'changed';
    let missing = false, token;
    try { token = await readCredential(configPath, config.endpoint); } catch { missing = !format; }
    if (!format) {
      if (missing && qualification.status !== 'qualified') return '';
      if (!missing && await unreadCount(config.root, now()) < 3) return '';
    }
    if ((await readControlState(config.root)).paused) return '';
    const target = hostedTargetId(config);
    const remoteBytes = await lastPauseBytes(config, token);
    if (remoteBytes !== undefined) {
      const remote = JSON.parse(remoteBytes);
      if (!conforms('pause-state',remote) || !remote.enforced || remote.paused) return '';
    }
    const time = now(), date = new Date(time);
    const usageBytes = await privateRead(join(config.root,'usage',target+'.json'), {missing:true});
    if (usageBytes !== undefined) {
      const usage = validateUsage(JSON.parse(usageBytes));
      if (usage.day === date.toISOString().slice(0,10) && usage.used >= usage.cap) return '';
    }
    await checkedPath(dirname(configPath), {directory:true});
    const day = [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),
      String(date.getDate()).padStart(2,'0')].join('-');
    const name = `capture-stop-notice-${day}.claim`;
    const zh = (env.LC_ALL || env.LC_MESSAGES || env.LANG || '').startsWith('zh');
    const language = zh ? 'zh' : 'en';
    const text = format ? formatChanged[language] : !missing ? formatUnread[language]
      : (zh ? 'Cairn 自動記憶沒有在記：還沒登入。修正：npx @cairn-ink/memory setup'
      : 'Cairn automatic memory is off: not signed in. Fix: npx @cairn-ink/memory setup');
    if (signal?.aborted) return '';
    await pruneNoticeClaims(dirname(configPath),day);
    // wx never follows or replaces an existing entry. A crash here may consume
    // this day's notice silently; at-most-once is the intended guarantee.
    const claim = await open(join(dirname(configPath),name), 'wx', 0o600);
    await claim.close();
    return signal?.aborted ? '' : JSON.stringify({systemMessage:text});
  } catch { return ''; }
}

const lastCapturePath = root => join(root,'codex-last-capture.json');
export async function readLastCapture(root) {
  try {
    const raw = await privateRead(lastCapturePath(root), {missing:true});
    if (raw === undefined) return null;
    const value = JSON.parse(raw);
    return exact(value,['version','at','count']) && value.version === 1 &&
      Number.isSafeInteger(value.at) && value.at >= 0 && value.at <= 8640000000000000 &&
      Number.isSafeInteger(value.count) && value.count > 0 ? value : null;
  } catch { return null; }
}
export async function recordLastCapture(root, at, count) {
  // Best effort compare-then-write, without a lock. Two simultaneous workers can
  // race between read and rename and briefly publish the slightly earlier time
  // until the next capture. Status shows minutes; this diagnostic never affects
  // capture, accounting or results.
  const path = lastCapturePath(root);
  try {
    await checkedPath(root, {directory:true});
    const previous = await readLastCapture(root);
    if (!previous || previous.at < at)
      await privateWrite(path,JSON.stringify({version:1,at,count}));
  } catch { /* Diagnostic publication is never capture authority. */ }
}
