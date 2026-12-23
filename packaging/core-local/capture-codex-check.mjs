// Codex replaces its own program, also while a conversation is open. Setup
// checks the programs it can find. A hook that meets any other program starts
// one check in a separate process. The check takes about a second, and that
// hook waits for it: a new conversation sends its first message in the same
// second. If the check takes much longer, the event is refused, a later event
// uses the result, and an open conversation continues from its last position.
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { lstat, lutimes, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkedPath, privateRead, privateWrite } from '../../integrations/client/private-state.mjs';
import { attemptName, boundBinary, cachedQualification, validHost } from './capture-codex-qualification.mjs';

const WAIT_MS = 10000, RUNNING_MS = 120000, RETRY_MS = 300000;
const cache = (config, name) => join(dirname(config), 'qualification', name);
const observed = (config, kind) => cache(config, 'observed-' + kind + '.json');
const attempts = (config, host) => cache(config, attemptName(host.identity));
const settled = verdict => ['qualified', 'changed'].includes(verdict.status);
// Another user could change such a program after its check. Root, who owns a
// Codex that was installed with sudo, can change every program anyway.
const foreign = async binary => ![0, process.getuid()].includes((await stat(binary)).uid);

// Local memory can be removed while a check runs. A write must not bring it back.
async function publish(config, path, text) {
  await checkedPath(config);
  await privateWrite(path, text);
}

const record = (config, host, status, reason, wait, at = Date.now()) =>
  publish(config, attempts(config, host), JSON.stringify({ identity: host.identity, status, reason, at, retryAfter: at + wait }));

async function lastAttempt(config, host) {
  try {
    const value = JSON.parse(await privateRead(attempts(config, host)));
    if (value?.identity === host.identity && ['pending', 'failed'].includes(value.status) &&
        Number.isSafeInteger(value.at) && Number.isSafeInteger(value.retryAfter) &&
        /^[a-z_]{1,64}$/u.test(value.reason)) return value;
  } catch { /* An absent or unusable record does not delay the next check. */ }
}

async function lastMet(config) {
  const met = [];
  for (const kind of ['cli', 'app-server']) {
    const path = observed(config, kind);
    try {
      const host = JSON.parse(await privateRead(path));
      if (validHost(host)) met.push({ host, at: (await lstat(path)).mtimeMs });
    } catch { /* No program of this kind was met, or its record is unusable. */ }
  }
  return met.sort((a, b) => b.at - a.at)[0];
}

async function observe(config, host) {
  const path = observed(config, host.kind), next = JSON.stringify(host), last = await lastMet(config);
  if (await privateRead(path, { missing: true }) !== next) await publish(config, path, next);
  // The newest record is the last program met, also after the clock moved back.
  const at = new Date(Math.max(Date.now(), Math.ceil(last?.at ?? 0) + 1));
  await lutimes(path, at, at);
}

async function start(config, host) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), config], { detached: true,
    env: { HOME: '/tmp', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('spawn', () => child.stdin.end(JSON.stringify(host), resolve));
  });
  child.unref();
}

// Runs inside the hook, under its tool lock, so events cannot start two checks.
// It never runs the program. Only the event that starts a check waits for it.
export async function checkCodexHost(config, host, { launch = start, wait = WAIT_MS } = {}) {
  if (!validHost(host)) return { status: 'pending' };
  try { await observe(config, host); }
  catch { /* Status keeps the previous record. The verdict still belongs to this program. */ }
  const binary = await boundBinary(host);
  if (!binary) return { status: 'unavailable' };
  if (await foreign(binary)) {
    await record(config, host, 'failed', 'unsafe_binary', RETRY_MS);
    return { status: 'unavailable' };
  }
  const verdict = await cachedQualification(config, host), last = await lastAttempt(config, host);
  const now = Date.now(), end = performance.now() + wait;
  if (settled(verdict) || last && last.at <= now && last.retryAfter > now) return verdict;
  try {
    await record(config, host, 'pending', 'qualification_pending', RUNNING_MS);
    await launch(config, host);
  } catch { await record(config, host, 'failed', 'launch_failed', RETRY_MS).catch(() => {}); }
  const running = async () => !settled(await cachedQualification(config, host)) &&
    (await lastAttempt(config, host))?.status === 'pending';
  while (performance.now() < end && await running()) await new Promise(resolve => setTimeout(resolve, 100));
  return cachedQualification(config, host);
}

// Runs in its own process.
export async function runCodexCheck(config, host, options) {
  if (!validHost(host)) return;
  const { qualifyBinary } = await import('../../integrations/codex/qualification.mjs');
  const verdict = await qualifyBinary(config, host, { ...options, cache: false });
  if (verdict.identity === host.identity) await publish(config, cache(config, host.identity + '.json'), JSON.stringify(verdict));
  else await record(config, host, 'failed', verdict.reason ?? 'probe_failed', RETRY_MS);
}

// Reads stored results only. It does not look for programs or start a check.
export async function codexCheckStatus(config) {
  const last = await lastMet(config);
  if (!last) return { status: 'pending', reason: 'qualification_required' };
  // Another process can have the number of an ended one. The file decides then.
  const binary = await boundBinary(last.host) ?? await boundBinary({ ...last.host, processPath: undefined });
  const attempt = await lastAttempt(config, last.host);
  if (attempt?.reason === 'unsafe_binary' || binary && await foreign(binary)) return { status: 'failed', reason: 'unsafe_binary' };
  const verdict = await cachedQualification(config, last.host);
  // After an update, the good result belongs to a program that no longer runs.
  if (verdict.status === 'qualified' && binary) return { status: 'qualified', reason: 'qualified' };
  if (verdict.status === 'changed') return { status: 'failed', reason: verdict.reason ?? 'format_changed' };
  return attempt?.status === 'failed' ? { status: 'failed', reason: attempt.reason } : { status: 'pending', reason: 'qualification_pending' };
}

// True when status is already right about this program. A prompt then adds nothing.
export async function statusIsCurrent(config, host) {
  return validHost(host) && (await lastMet(config))?.host.identity === host.identity &&
    (await codexCheckStatus(config)).status === 'qualified';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const chunks = [], timer = setTimeout(() => process.stdin.destroy(), 1000);
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      size += chunk.byteLength;
      if (size > 16384) throw new Error('invalid_host');
      chunks.push(chunk);
    }
    await runCodexCheck(process.argv[2], JSON.parse(Buffer.concat(chunks, size).toString()));
  } catch { process.exitCode = 1; }
  finally { clearTimeout(timer); }
}
