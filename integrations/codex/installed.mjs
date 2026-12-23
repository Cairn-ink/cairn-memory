import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClient, clientProjectId } from '../client/pairing.mjs';
import { automaticPolicy, automaticGuard } from '../client/automatic-policy.mjs';
import { readControlState } from '../client/control-state.mjs';
import { hostedTargetId } from '../client/transport-hosted.mjs';
import { handleHook, readHookInput, validateHook, workerFromHandoff } from './hook.mjs';
import { establishPauseBoundary } from './worker.mjs';
import { cursorPath, readCursor } from './cursor.mjs';
import { codexControl } from './tripwire.mjs';
import { detectRunningHost, cachedQualification, observeHost, qualifyBinary, validHost, boundBinary,
  scheduleQualification, finishQualification, hasQualifiedCreator } from './qualification.mjs';
import { readInstallation, readCredential, clientOptions, childEnvironment, promptRecallEnabled } from './installed-state.mjs';
import { observeHostedPause, installedTransport, recallContext } from './hosted-lifecycle.mjs';
import { captureStopNotice, pendingCaptureNotice, recordQualificationAttempt } from './installed-state.mjs';
import { sessionSource } from './session-source.mjs';
import { FORMAT } from './parser.mjs';

// No --version/schema subprocess on the hook path. Ancestor detection and
// identity-keyed cache reads are the only host work before capture/recall.
export async function currentHost(configPath,{detect=detectRunningHost,launch=launchQualification,observe=observeHost,now=Date.now}={}) {
  const host=await detect();
  if(!host)return {status:'pending'};
  await observe(configPath,host);
  const verdict=await cachedQualification(configPath,host);
  if(verdict.status==='pending') {
    // Pending hooks need their private cache before background scheduling.
    if(observe!==observeHost)await observeHost(configPath,host);
    // Read diagnostic evidence before a retry replaces an expired marker.
    // Finished history remains independent of who scheduled the first probe.
    verdict.pendingNotice=await pendingCaptureNotice(configPath,host,{now});
    await scheduleQualification(configPath,host,launch);
  }
  return {...verdict,host};
}
function launchQualification(configPath,host) {
  const child=spawn(process.execPath,[fileURLToPath(new URL('./entry.mjs',import.meta.url)),configPath,'qualify'],{
    detached:true,env:{HOME:'/tmp',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',
      ...(process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{})},stdio:['pipe','ignore','ignore']});
  return new Promise((resolve,reject)=>{
    child.once('error',reject);child.stdin.once('error',reject);
    child.once('spawn',()=>child.stdin.end(JSON.stringify(host),()=>{child.unref();resolve();}));
  });
}

// Local only: a cursor already on this generation and tripwire needs nothing, so a
// running worker's lock never delays recall. Stop still sets the boundary at the latest.
async function promptBoundary(binding) {
  try {
    const [control, cursor] = await Promise.all([codexControl(binding.root),
      readCursor(cursorPath(binding.root, binding.targetId, binding.sessionId))]);
    if (!control.paused && (cursor?.generation !== control.generation || cursor.arm !== control.arm))
      await establishPauseBoundary(binding);
  } catch { /* Recall never depends on the boundary. */ }
}

function launchWorker(configPath, config, content) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(config.runtime,'integrations/codex/entry.mjs'),
      configPath, 'worker'], { detached: true, cwd: config.home,
      env: childEnvironment(config.home), stdio: ['pipe','ignore','ignore'] });
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('spawn', () => {
      child.stdin.end(content, () => {
        child.unref(); resolve();
      });
    });
  });
}

export async function runInstalled(configPath, event, stream, { signal, launch = launchWorker,
  detectHost = detectRunningHost, deliver, recallDeadline, slowAt, noticeOptions = {} } = {}) {
  const gateDeadline = recallDeadline ?? performance.now() + (event === 'worker' ? 62500 : 2000);
  const config = await readInstallation(configPath);
  if (!config.enabled || signal.aborted) return '';
  if(event==='qualify') {
    const host=await readHookInput(stream,{deadlineMs:750});
    if(!validHost(host))return '';
    try {await qualifyBinary(configPath,host);} finally {
      await finishQualification(configPath,host);
      await recordQualificationAttempt(configPath,host,{now:noticeOptions.now});
    }
    return '';
  }
  // Detached workers re-check the host supplied by the trusted launcher. Hook
  // payloads cannot supply or override it; a changed binary invalidates the key.
  let input, qualification, pendingHost, hostPublished = false;
  const publishHost = async () => {
    hostPublished = true;
    if (pendingHost && !signal.aborted) await observeHost(configPath,pendingHost);
  };
  try {
    if(event==='worker') {
      input=await readHookInput(stream,{deadlineMs:750});
      const host=input?.host;
      if(!await boundBinary(host))return '';
      qualification={...await cachedQualification(configPath,host),host};
      delete input.host;
    } else qualification=await currentHost(configPath,{detect:detectHost,
      // This record is diagnostic. On a slow disk it must not hold up recall or capture.
      ...(event === 'SessionStart' ? {} : {observe:async (_path,host)=>{pendingHost=host;}})});
    // Codex can run a new program before its check has finished, for example right after setup.
    // The boundary of the first turn holds no content and does not wait for the check: Stop
    // then saves the turn if the check has passed by that time.
    const checking = event === 'UserPromptSubmit' && qualification.status === 'pending' && qualification.host !== undefined;
    if((qualification.status!=='qualified' && !checking) || signal.aborted) {
      if (event !== 'SessionStart' || signal.aborted) return '';
      input=await readHookInput(stream,{deadlineMs:300});
      if (validateHook(input).event !== event) return '';
      return captureStopNotice(configPath,config,input,qualification,{...noticeOptions,signal});
    }
    input??=await readHookInput(stream,{deadlineMs:300});
    let sessionToken;
    if (event === 'SessionStart') {
      if (validateHook(input).event !== event || input.agent_id != null || input.agent_type != null) return '';
      try { sessionToken = await readCredential(configPath, config.endpoint); }
      catch { return captureStopNotice(configPath,config,input,qualification,{...noticeOptions,signal}); }
    }
    const qualifyCreator = version => hasQualifiedCreator(configPath,version,{signal});
    const session = checking || await sessionSource(event === 'worker' ? input?.path : input?.transcript_path,
      event === 'worker' ? input?.sessionId : input?.session_id,
      { qualifiedCreatorVersion: qualification.version, qualifyCreator });
    // Apply the same gate in the launcher and detached worker; old installations
    // without captureExec inherit the safe default. Never trust hook extras.
    // Exec sources and app-server threads without an interactive originator are
    // automation. Resume appends to the old rollout without replacing its source
    // header; the trusted native ancestor's exec marker denies exec resume of an
    // interactive thread.
    if (!session || (!checking && (!session.interactive || qualification.host.execSession === true) &&
        config.captureExec !== true) || signal.aborted) return '';
    const options = clientOptions(config);
    const resolved = await resolveClient(options);
    if (!resolved.enabled || resolved.root !== config.root || signal.aborted) return '';
    const policy = await automaticPolicy(config.root, config.endpoint);
    if (!policy || policy.dailyCap !== config.dailyCap) return '';
    const targetId = hostedTargetId(config);
    if (event === 'worker') {
      const token = await readCredential(configPath, config.endpoint);
      const remote = await observeHostedPause(config, token, signal, { deadlineMs: gateDeadline });
      if (remote.paused || signal.aborted) return '';
      const { release, ...handoff } = input;
      const guard = automaticGuard(config.root, config.endpoint, policy);
      const transport = installedTransport(config, token, remote.generation);
      await workerFromHandoff(handoff, { clientOptions: options, targetId, transport, guard,
        mode: 'hosted', overallMs: 60000, deadlineMs: gateDeadline, signal, release: release === true,
        qualifiedCreatorVersion: qualification.version, qualifyCreator });
      return '';
    }
    const hook = validateHook(input);
    if (hook.event !== event || input.agent_id != null || input.agent_type != null) return '';
    const projectId = await clientProjectId(options, hook.cwd, resolved);
    if (signal.aborted) return '';
    if (event === 'UserPromptSubmit') {
      // Codex writes the rollout header and runs this hook before it records the
      // prompt. A session first seen here gets its boundary before its coming turn,
      // which Stop then captures, whether or not prompt recall is on.
      await promptBoundary({ root: config.root, targetId, projectId, sessionId: hook.sessionId, path: hook.path });
      if (checking || !await promptRecallEnabled(configPath) || signal.aborted) return '';
      const token = await readCredential(configPath, config.endpoint);
      return await recallContext(input, config, token, projectId, signal, async () => await promptRecallEnabled(configPath) && Boolean(await boundBinary(qualification.host)), publishHost, deliver, { deadlineMs: recallDeadline });
    }
    if (event === 'SessionStart') {
      const token = sessionToken;
      const remote = await observeHostedPause(config, token, signal, { deadlineMs: gateDeadline });
      if (remote.paused || signal.aborted) return '';
      if (hook.path) await establishPauseBoundary({ root: config.root,targetId,projectId,
        sessionId: hook.sessionId,path: hook.path });
      // Protocol 0.3.0 startup context requires a qualified local o200k counter
      // and separate authority acceptance. Keep that optional port disabled.
      return '';
    }
    const control = await readControlState(config.root);
    if (control.paused || signal.aborted) return '';
    let handed;
    const hand = handoff => handed ??= launch(configPath, config, JSON.stringify({ ...handoff, host: qualification.host }));
    const captured = () => handleHook(input, { clientOptions: options, targetId,
      qualifiedCreatorVersion: qualification.version, qualifyCreator,
      launch: async content => { if (!signal.aborted) await hand(JSON.parse(content)); } });
    if (slowAt === undefined || hook.path === null) return (await captured()).output;
    // The hook writes how far its worker may read. It waits for the disk, and for a worker
    // that is still sending an earlier turn. Codex ends a hook after one second. When the
    // wait is longer, the worker gets the same facts as they are now, without content, and
    // writes them itself after the same checks.
    const { size } = await stat(hook.path);
    const late = async () => {
      signal.throwIfAborted();
      await hand({ client: 'codex', parser: FORMAT, sessionId: hook.sessionId, path: hook.path, cwd: hook.cwd,
        generation: control.generation, byteEnd: size, endIntent: event === 'SessionEnd', release: true });
      return '{}';
    };
    let timer;
    try {
      return await Promise.race([
        captured().then(({ output, status }) => status === 'capture_unavailable' ? late() : output),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => { late().then(resolve, reject); }, Math.max(0, slowAt - performance.now()));
        })]);
    } finally { clearTimeout(timer); }
  } finally {
    // Early hook decisions still record the observed host. A context result has
    // already published it before recall's final control and kill-switch checks.
    if (!hostPublished) await publishHost();
  }
}
