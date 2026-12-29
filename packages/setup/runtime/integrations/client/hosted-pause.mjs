import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { privateDirectory, hostDirectory, withHostStateFile, privateList, privateRemove, privateRead, privateReadSync, privateListSync, privateWrite, syncDirectory, canonicalHostRoot, sameCanonicalRoot } from './private-state.mjs';
import { stateLock } from './state-lock.mjs';
import { rotateAutomaticBoundary } from './automatic-policy.mjs';
import { conforms } from './hosted-contract.mjs';
import { hostedTargetId } from './transport-hosted.mjs';

// A missing, unenforced or regressing state never authorizes capture/injection.
const statusPath = config => join(config.root, 'hosted-pause-status', hostedTargetId(config) + '.json');
// Timestamped atomic records avoid lock contention for either outcome. Keep the
// old single-file format readable, including its original freshness semantics.
const statusDirectory = config => statusPath(config) + '.observations';
const observationName = (state, at) => at.replace(/\D/gu, '') + '.' + state + '.json';
const isObservation = name => /^\d{17}\.(available|unavailable)\.json$/u.test(name);
function decodeStatus(bytes) {
  if (bytes === undefined) return { state: 'not yet observed' };
  let value;
  try { value = JSON.parse(bytes); }
  catch { return { state: 'observation unreadable' }; }
  if (!value || value.version !== 1 || !['available','unavailable'].includes(value.state) ||
    typeof value.observedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value.observedAt) ||
    !Number.isFinite(Date.parse(value.observedAt)) ||
    new Date(value.observedAt).toISOString() !== value.observedAt ||
    Date.parse(value.observedAt) > Date.now()) return { state: 'observation invalid' };
  return { state: value.state, observedAt: value.observedAt,
    stale: Date.now() - Date.parse(value.observedAt) > 300000 };
}
export async function hostedPauseStatus(config) {
  try {
    config = await pinned(config);
    const directory = statusDirectory(config);
    // A newer durable writer may prune the selected old record between list and
    // read. Retry that disappearance; never fall back to stale available bytes.
    for (let attempt = 0; attempt < 8; attempt++) {
      const previous = decodeStatus(await privateRead(statusPath(config), { missing: true }));
      const names = await privateList(directory, { missing: true });
      if (!names) return previous;
      const latest = names.filter(isObservation).sort().at(-1);
      if (!latest) return previous;
      const bytes = await privateRead(join(directory, latest), { missing: true });
      if (bytes === undefined) continue;
      const value = decodeStatus(bytes);
      if (!value.observedAt || observationName(value.state, value.observedAt) !== latest)
        return { state: 'observation invalid' };
      if (previous.observedAt > value.observedAt ||
          (previous.observedAt === value.observedAt && previous.state === 'unavailable')) return previous;
      return value;
    }
    return { state: 'observation unreadable' };
  } catch { return { state: 'observation unreadable' }; }
}
// Only diagnostics read these records. No status lock or retries delay failure
// publication. Names order by observation time, with unavailable winning ties.
async function publishStatus(config, state, observedAt) {
  // These POSIX-private diagnostics have no portable Windows writer. Skipping
  // them cannot authorize content or delay a decision.
  if (!hostedPauseMode(config).barrier) return;
  const directory = statusDirectory(config), name = observationName(state, observedAt);
  try {
    await privateWrite(join(directory, name), JSON.stringify({version:1,state,observedAt}));
    // Publish durably before pruning. Only strictly older names may be removed:
    // a delayed writer can never delete a newer outcome, even after a crash.
    for (const older of (await privateList(directory)).filter(isObservation)) {
      if (older < name) await privateRemove(join(directory, older));
    }
  } catch { /* Diagnostics cannot change the observation's result. */ }
}
export async function observeHostedPause(config, token, signal, { available, deadlineMs } = {}) {
  config = await pinned(config);
  try {
    const remote = await observe(config, token, signal, deadlineMs);
    const observedAt = new Date().toISOString();
    if (available) available(observedAt);
    else await publishStatus(config, 'available', observedAt);
    return remote;
  } catch (error) {
    if (!hostedPauseMode(config).barrier) volatileState(config).valid = false;
    await publishStatus(config, 'unavailable', new Date().toISOString());
    throw error;
  }
}
// Recall can coalesce successful diagnostics after its fetch/decision. Privacy
// barriers stay inside observe(), and failures are always published immediately.
export function deferHostedPauseStatus(config, token, signal, { deadlineMs } = {}) {
  let pending;
  return {
    async observe() {
      try {
        return await observeHostedPause(config, token, signal, { available: at => { pending = at; }, deadlineMs });
      } catch (error) { pending = undefined; throw error; }
    },
    async publish() {
      if (pending && !signal?.aborted) await publishStatus(await pinned(config), 'available', pending);
      pending = undefined;
    },
  };
}
const replayTarget = Symbol('replayTarget');
// A pause belongs to an account. A client that names its own (`hostedAccount`) keeps a record for
// each. The numbers of another account on this computer then neither block it nor hide its pause.
export const hostedPauseRecord = config => config.hostedAccount === undefined ? hostedTargetId(config) :
  createHash('sha256').update(JSON.stringify([hostedTargetId(config), config.hostedAccount])).digest('hex');
const pausePath = config => join(config.root, 'hosted-pause', (config[replayTarget] ?? hostedPauseRecord(config)) + '.json');
const intentDirectory = config => pausePath(config) + '.intents';
// One root gate orders normal publication/replay with every target decision.
const gatePath = config => join(config.root, 'hosted-pause.gate');
const highWaterPath = config => pausePath(config) + '.high-water';

// Root-wide content-free authority survives endpoint changes. Tokens are never
// reused; a concurrent publication cannot be erased by an older completion.
// Retain the matching checkpoint instead of unlinking a pending marker: unlink
// could erase a publisher racing the end of rotation. Warm reads stay constant.
const rotationPath = root => join(root, 'hosted-pause-rotation.json');
const rotatedPath = root => join(root, 'hosted-pause-rotated.json');
async function pendingRotation(root) {
  const pending = await privateRead(rotationPath(root), { missing: true });
  if (pending === undefined) return undefined;
  const completed = await privateRead(rotatedPath(root), { missing: true });
  return rotationMismatch(pending, completed);
}
function rotationMismatch(pending, completed) {
  if (!/^[a-f0-9-]{36}$/u.test(pending)) throw new Error('pause_unavailable');
  if (completed !== undefined && !/^[a-f0-9-]{36}$/u.test(completed)) throw new Error('pause_unavailable');
  return pending === completed ? undefined : pending;
}
// Call before reading a hosted cursor's local generation. Rotation keeps the
// gate -> control order; failure denies adoption rather than exposing old bytes.
// Portable clients retain their cursor tags and never require POSIX durability.
async function rotateUnderGate(config) {
  const pending = await pendingRotation(config.root);
  if (!pending) return;
  assertPinned(config);
  await syncDirectory(await hostDirectory(config.root));
  await withHostStateFile(join(config.root, 'control.json'), () => rotateAutomaticBoundary(config.root));
  await privateWrite(rotatedPath(config.root), pending, { hostParent: true });
}
export async function completeHostedPauseRotation(config, { signal, deadlineMs } = {}) {
  if (!hostedPauseMode(config).barrier) return;
  config = await pinned(config);
  if (!await pendingRotation(config.root) && !(await pendingMarkers(config)).length) return;
  await stateLock(gatePath(config), async () => {
    await replayPendingUnderGate(config);
    await rotateUnderGate(config);
  }, { hostParent: true, signal, ...gateWait(deadlineMs) });
  if (await pendingRotation(config.root)) throw new Error('pause_unavailable');
}

// Admission and authoritative publication share the filesystem gate. The
// admission deadline bounds entry cooperatively, not OS suspension or disk IO.
const GATE_WINDOW_MS = 250;
// Callers share their monotonic deadline across setup, acquisition and the final
// start/write guard. Consumers without a budget retain the bounded default.
function gateWait(deadlineMs) {
  return deadlineMs === undefined ? {} : {
    timeoutMs: Math.max(0, deadlineMs - performance.now()), deadlineMs,
  };
}
// Capability is selected once for each config, never from a lock failure.
// Tests inject the platform without changing the host or its lock semantics.
const modes = new WeakMap(), volatileStates = new Map();
// Portable mode is an explicit client capability. Unconfigured consumers keep
// the shared barrier (including consumers whose installation is unsupported).
export function hostedPauseMode(config, platform) {
  if (!modes.has(config)) modes.set(config, Object.freeze({ barrier: platform !== 'win32' }));
  return modes.get(config);
}
function volatileState(config) {
  const key = config.root + ':' + hostedPauseRecord(config);
  if (!volatileStates.has(key)) volatileStates.set(key, { valid: false });
  return volatileStates.get(key);
}
// The shared barrier resolves each configured root once per process. The gate,
// every authority file and the pending markers then use only that canonical
// root; the configured path is re-checked under the gate before any start or
// commit, so a retargeted alias fails closed instead of reaching another root.
const pinnedRoot = Symbol('pinnedRoot'), pins = new WeakMap();
async function pinned(config) {
  if (config[pinnedRoot] || !hostedPauseMode(config).barrier) return config;
  if (!pins.has(config)) {
    const lexicalRoot = config.lexicalRoot ?? config.root;
    const root = await canonicalHostRoot(lexicalRoot);
    // A caller that pinned its own root must agree with this process's pin.
    if (config.lexicalRoot !== undefined && root !== config.root) throw new Error('pause_unavailable');
    // Delegate, never copy: only the canonical root is fixed here. Every other
    // field, including a caller's accessor that guards each endpoint read, is
    // read live from the caller's config.
    const pin = Object.create(config, { root: { value: root, enumerable: true },
      lexicalRoot: { value: lexicalRoot, enumerable: true }, [pinnedRoot]: { value: true } });
    modes.set(pin, hostedPauseMode(config));
    if (!pins.has(config)) pins.set(config, pin);
  }
  return pins.get(config);
}
function assertPinned(config) {
  if (!sameCanonicalRoot(config.root, config.lexicalRoot ?? config.root)) throw new Error('pause_unavailable');
}
const intentName = remote => `${remote.generation}.${remote.paused}`;
const intentBytes = remote => JSON.stringify({ generation: remote.generation, paused: remote.paused });

function validateTransition(remote, previous) {
  if (previous && (!conforms('pause-state', previous) || !previous.enforced ||
      remote.generation < previous.generation ||
      (remote.generation === previous.generation && remote.paused && !previous.paused))) {
    throw new Error('pause_unavailable');
  }
}
async function readPause(config) {
  const bytes = await privateRead(pausePath(config), { missing: true });
  return { bytes, previous: bytes === undefined ? null : JSON.parse(bytes) };
}
// Immutable records cannot be overwritten by an older observer that finishes
// late. Within one generation, resume is irreversible: false supersedes true.
// Keep these content-free records across crashes; diagnostics are not authority.
function olderIntentName(name, remote) {
  const match = /^(0|[1-9]\d*)\.(true|false)\.(json|complete)$/u.exec(name);
  return match && (Number(match[1]) < remote.generation ||
    (Number(match[1]) === remote.generation && match[2] === 'true' && !remote.paused));
}
async function pruneIntents(config, intent) {
  const directory = intentDirectory(config);
  // A concurrent higher intent may be visible before its writer's directory
  // sync. Finish that sync ourselves before deleting any dominated authority.
  await syncDirectory(directory);
  for (const name of await privateList(directory)) {
    if (olderIntentName(name, intent)) await privateRemove(join(directory, name));
    // A process can die after linking/syncing an intent but before removing its
    // atomic-write staging name. Prune only staging state already dominated by
    // durable authority, or backed by its matching published record/receipt.
    const published = name.replace(/\.tmp-[1-9]\d*-[a-f0-9-]{36}$/u, '');
    if (published !== name && (olderIntentName(published, intent) ||
        ([intentName(intent) + '.json', intentName(intent) + '.complete'].includes(published) &&
          await privateRead(join(directory, published), { missing: true }) === intentBytes(intent)))) {
      await privateRemove(join(directory, name));
    }
  }
  await syncDirectory(directory);
}
function selectIntent(checkpoint, names) {
  let selected;
  if (checkpoint !== undefined) {
    const value = JSON.parse(checkpoint);
    if (Object.keys(value ?? {}).sort().join(',') !== 'generation,paused' ||
        !Number.isSafeInteger(value.generation) || value.generation < 0 ||
        typeof value.paused !== 'boolean') throw new Error('pause_unavailable');
    selected = { ...value, name: intentName(value) + '.json' };
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue; // Incomplete atomic-write temporaries.
    const match = /^(0|[1-9]\d*)\.(true|false)\.json$/u.exec(name);
    const generation = Number(match?.[1]);
    if (!match || !Number.isSafeInteger(generation)) throw new Error('pause_unavailable');
    const paused = match[2] === 'true';
    if (!selected || generation > selected.generation ||
        (generation === selected.generation && !paused)) selected = { name, generation, paused };
  }
  return selected;
}
function checkedIntent(selected, bytes, names) {
  // Completed observations checkpoint their durable high water before pruning.
  // Keep its matching immutable intent/receipt so all crash stages use the
  // same validation. Successful transitions retain exactly two journal names.
  const value = JSON.parse(bytes);
  if (Object.keys(value ?? {}).sort().join(',') !== 'generation,paused' ||
      value.generation !== selected.generation || value.paused !== selected.paused) {
    throw new Error('pause_unavailable');
  }
  return { ...value, needsPrune: names.some(name => olderIntentName(name, value)) };
}
async function highestIntent(config) {
  const directory = intentDirectory(config);
  const checkpoint = await privateRead(highWaterPath(config), { missing: true });
  const names = await privateList(directory, { missing: true }) ?? [];
  const selected = selectIntent(checkpoint, names);
  return selected ? checkedIntent(selected, await privateRead(join(directory, selected.name)), names) : undefined;
}
function highestIntentSync(config) {
  const directory = intentDirectory(config);
  const checkpoint = privateReadSync(highWaterPath(config), { missing: true });
  const names = privateListSync(directory, { missing: true }) ?? [];
  const selected = selectIntent(checkpoint, names);
  return selected ? checkedIntent(selected, privateReadSync(join(directory, selected.name)), names) : undefined;
}
function validateIntent(remote, intent) {
  if (intent && (remote.generation < intent.generation ||
      (remote.generation === intent.generation && remote.paused && !intent.paused))) {
    throw new Error('pause_unavailable');
  }
}
async function writeOnce(path, bytes) {
  const previous = await privateRead(path, { missing: true });
  if (previous === undefined) await privateWrite(path, bytes, { exclusive: true });
  else if (previous !== bytes) throw new Error('pause_unavailable');
}
// Re-read the durable intent at the decision boundary, including after local
// control-lock waits. Callers pass check to the local gate as its guard. Work
// only starts a request (returns its promise in an object) or emits output.
export async function withHostedPauseGate(config, generation, work, { signal, deadlineMs = performance.now() + GATE_WINDOW_MS, observation } = {}) {
  signal?.throwIfAborted();
  config = await pinned(config);
  if (!hostedPauseMode(config).barrier) {
    const check = () => {
      signal?.throwIfAborted();
      if (performance.now() >= deadlineMs) throw new Error('pause_unavailable');
      const state = volatileState(config);
      if (!state.valid || state.previous?.paused || state.previous?.generation !== generation ||
          (observation !== undefined && state.previous !== observation))
        throw new Error('pause_unavailable');
    };
    check.beforeStart = check;
    await check();
    return work(check);
  }
  const check = async () => {
    assertPinned(config);
    if ((await pendingMarkers(config)).length) throw new Error('pause_unavailable');
    if (await pendingRotation(config.root)) throw new Error('pause_unavailable');
    const { previous } = await readPause(config), intent = await highestIntent(config);
    if (!previous || !conforms('pause-state', previous) || !previous.enforced ||
        previous.paused || previous.generation !== generation) throw new Error('pause_unavailable');
    validateIntent(previous, intent);
    if (intent) {
      const completed = await privateRead(join(intentDirectory(config), intentName(previous) + '.complete'), { missing: true });
      if (completed !== intentBytes(previous)) throw new Error('pause_unavailable');
    }
  };
  return stateLock(gatePath(config), async () => {
    await replayPendingUnderGate(config);
    const deadline = deadlineMs;
    check.beforeStart = () => {
      // A marker written during this holder's async checks denies admission.
      // A marker arriving after this read cannot commit until we release the
      // gate, so an invocation in this turn still precedes the commit.
      if ((privateListSync(pendingDirectory(config), { missing:true }) ?? []).some(name => name.endsWith('.json')))
        throw new Error('pause_unavailable');
      // Retain the synchronous authority checks as a final local guard.
      const bytes = privateReadSync(pausePath(config), { missing: true });
      const previous = bytes === undefined ? null : JSON.parse(bytes);
      const intent = highestIntentSync(config);
      if (!previous || !conforms('pause-state', previous) || !previous.enforced ||
          previous.paused || previous.generation !== generation) throw new Error('pause_unavailable');
      validateIntent(previous, intent);
      if (intent && privateReadSync(join(intentDirectory(config), intentName(previous) + '.complete'),
        { missing: true }) !== intentBytes(previous)) throw new Error('pause_unavailable');
      // Root is last and requires its exact rotation receipt when present.
      // The shared gate excludes authoritative publication during these reads;
      // incomplete crash recovery still denies. Neither path writes or syncs.
      const pending = privateReadSync(rotationPath(config.root), { missing: true });
      if (pending !== undefined && rotationMismatch(pending,
        privateReadSync(rotatedPath(config.root), { missing: true }))) throw new Error('pause_unavailable');
      // The configured path must still name the root whose gate is held.
      assertPinned(config);
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw new Error('pause_unavailable');
    };
    await check();
    return work(check);
  }, { signal, hostParent: true, ...gateWait(deadlineMs) });
}
async function observe(config, token, signal, deadlineMs) {
  signal?.throwIfAborted();
  const response = await fetch(config.endpoint + '/api/memory/pause-state', {
    headers: { authorization: `Bearer ${token}`, 'cache-control': 'no-store' },
    redirect: 'error', signal,
  });
  if (response.status !== 200) throw new Error('pause_unavailable');
  const reader = response.body.getReader();
  let length = 0; const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 4096) throw new Error('pause_unavailable');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const remote = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!conforms('pause-state', remote) || !remote.enforced) throw new Error('pause_unavailable');
  if (!hostedPauseMode(config).barrier) {
    const state = volatileState(config);
    validateTransition(remote, state.previous);
    state.previous = remote; state.valid = true;
    return remote;
  }
  const { previous } = await readPause(config);
  validateTransition(remote, previous);
  validateIntent(remote, await highestIntent(config));
  const changed = !previous
    ? remote.generation > 0 || remote.paused
    : remote.generation !== previous.generation || remote.paused !== previous.paused;
  let entered = false;
  const publish = (waitSignal, waitDeadline) => stateLock(gatePath(config), async () => {
    entered = true;
    await replayPendingUnderGate(config);
    return commitUnderGate(config, remote);
  }, { signal: waitSignal, hostParent: true, ...gateWait(waitDeadline) });
  // Finish this first bounded attempt even if the caller aborts: a validated
  // changed observation must either commit under the gate or leave its marker.
  try { return await publish(changed ? undefined : signal, changed ? undefined : deadlineMs); }
  catch (error) {
    // A failed publication is not an acquisition timeout. Never publish any
    // authoritative record outside the gate, including the failure path.
    if (entered || error.message !== 'state_busy' || !changed) throw error;
    await privateDirectory(pendingDirectory(config));
    await syncDirectory(await hostDirectory(config.root));
    await privateWrite(join(pendingDirectory(config),
      `${hostedPauseRecord(config)}.${intentName(remote)}.json`), intentBytes(remote), { exclusive: true });
    await syncDirectory(await hostDirectory(config.root));
    // A caller's process budget/abort may end this wait. Its durable marker is
    // retained for the next holder; no network retry is needed to replay it.
    for (;;) {
      signal?.throwIfAborted();
      if (performance.now() >= deadlineMs) throw new Error('pause_unavailable');
      entered = false;
      // Keep the short retry/marker protocol, but never reset the caller's cap.
      try { return await publish(signal, deadlineMs === undefined ? undefined :
        Math.min(deadlineMs, performance.now() + GATE_WINDOW_MS)); }
      catch (retry) { if (entered || retry.message !== 'state_busy') throw retry; }
    }
  }
}

// Paths identify the target exactly as the target journal does; file bodies
// contain only generation and paused. Immutable names preserve concurrent newer
// observations. Atomic-write staging names are not committed pending knowledge.
const pendingDirectory = config => join(config.root, 'hosted-pause-pending');
async function pendingMarkers(config) {
  return (await privateList(pendingDirectory(config), { missing: true }) ?? []).filter(name => name.endsWith('.json'));
}
function markerState(name, bytes) {
  const match = /^([a-f0-9]{64})\.(0|[1-9]\d*)\.(true|false)\.json$/u.exec(name);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('pause_unavailable');
  const value = JSON.parse(bytes);
  if (Object.keys(value ?? {}).sort().join(',') !== 'generation,paused' ||
      value.generation !== Number(match[2]) || value.paused !== (match[3] === 'true')) throw new Error('pause_unavailable');
  return { target: match[1], remote: { ...value, enforced: true } };
}
const supersedes = (newer, older) => newer && (newer.generation > older.generation ||
  (newer.generation === older.generation && (!newer.paused || older.paused)));
async function replayPendingUnderGate(config) {
  const names = await pendingMarkers(config);
  // Resume wins ties. Replaying the strongest marker first avoids resurrecting
  // a pause superseded by a validated resume at the same generation.
  const markers = [];
  for (const name of names) markers.push({ name, ...markerState(name,
    await privateRead(join(pendingDirectory(config), name))) });
  markers.sort((a,b) => b.remote.generation - a.remote.generation || Number(a.remote.paused) - Number(b.remote.paused));
  for (const {name, target, remote} of markers) {
    const targetConfig = { root: config.root, lexicalRoot: config.lexicalRoot, [replayTarget]: target, [pinnedRoot]: true };
    const {previous} = await readPause(targetConfig);
    if (previous && (!conforms('pause-state', previous) || !previous.enforced)) throw new Error('pause_unavailable');
    const intent = await highestIntent(targetConfig);
    let selected = remote;
    for (const candidate of [previous, intent]) if (supersedes(candidate, selected)) selected = candidate;
    // Even identical visible state may lack its crash-completion receipt.
    await commitUnderGate(targetConfig, {generation:selected.generation,paused:selected.paused,enforced:true});
    await privateRemove(join(pendingDirectory(config), name));
    // A publisher killed after exclusive publication can leave its staging
    // link. Only this exact, now-dominated observation may be pruned: a live
    // writer of the same state cannot lose knowledge already committed here.
    for (const staging of await privateList(pendingDirectory(config))) {
      if (staging.startsWith(name + '.tmp-') &&
          /^\.tmp-[1-9]\d*-[a-f0-9-]{36}$/u.test(staging.slice(name.length)))
        await privateRemove(join(pendingDirectory(config), staging));
    }
    await syncDirectory(pendingDirectory(config));
  }
}
async function commitUnderGate(config, remote) {
  assertPinned(config);
  const file = pausePath(config);
  const {previous} = await readPause(config);
  validateTransition(remote, previous);
  validateIntent(remote, await highestIntent(config));
  const changed = !previous ? remote.generation > 0 || remote.paused
    : remote.generation !== previous.generation || remote.paused !== previous.paused;
  if (changed) {
    // Root authority precedes target authority; both are exclusively under the
    // gate, as are rotation and completion. Crash receipts remain binding.
    if (!previous || remote.generation !== previous.generation ||
        (previous.paused === true && remote.paused === false))
      await privateWrite(rotationPath(config.root), randomUUID(), { hostParent: true });
    const directory = intentDirectory(config);
    await privateDirectory(directory);
    await syncDirectory(await hostDirectory(config.root));
    await syncDirectory(join(config.root, 'hosted-pause'));
    await privateWrite(join(directory, intentName(remote) + '.json'), intentBytes(remote), { exclusive:true });
    await pruneIntents(config, await highestIntent(config));
  }
  await rotateUnderGate(config);
  const observed = await stateLock(file + '.lock', async () => {
    const {bytes, previous} = await readPause(config);
    validateTransition(remote, previous);
    const intent = await highestIntent(config);
    validateIntent(remote, intent);
    const next = JSON.stringify(remote);
    const completion = intent ? join(intentDirectory(config), intentName(remote) + '.complete') : undefined;
    const completed = completion ? await privateRead(completion, {missing:true}) : undefined;
    // Re-check before the record admission reads; the writes below stay pinned.
    assertPinned(config);
    if (bytes !== next || (completion && completed === undefined)) await privateWrite(file, next);
    if (completion) {
      await writeOnce(completion, intentBytes(remote));
      const checkpoint = await privateRead(highWaterPath(config), {missing:true});
      if (checkpoint !== intentBytes(remote) || intent.needsPrune) {
        await privateWrite(highWaterPath(config), intentBytes(remote));
        await pruneIntents(config, remote);
      }
    }
    return remote;
  });
  if (!observed) throw new Error('pause_unavailable');
  return observed;
}
