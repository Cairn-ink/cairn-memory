import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClient, clientProjectId } from '../client/pairing.mjs';
import { automaticPolicy, automaticGuard } from '../client/automatic-policy.mjs';
import { readControlState } from '../client/control-state.mjs';
import { hostedTargetId } from '../client/transport-hosted.mjs';
import { handleHook, readHookInput as readInput, validateHook, workerFromHandoff } from './hook.mjs';
import { tellingInput } from './parser.mjs';
import { withHookScan, bindingId, fileId, establishPauseBoundary, seenSource, stopped, stopCapture } from './worker.mjs';
import { cursorPath, leaveTurnOut, readCursor } from './cursor.mjs';
import { codexControl } from './tripwire.mjs';
import { detectRunningHost, savingAllowed, cachedQualification, observeHost, qualifyBinary, validHost, boundBinary,
  scheduleQualification, finishQualification, readableCreator } from './qualification.mjs';
import { readInstallation, readCredential, withAccount, clientOptions, childEnvironment, windowsEnvironment, promptRecallEnabled,
  leaveTask, takeTask, validTask, onlyEnvironment } from './installed-state.mjs';
import { observeHostedPause, installedTransport, recallContext } from './hosted-lifecycle.mjs';
import { captureStopNotice, pendingCaptureNotice, recordQualificationAttempt } from './installed-state.mjs';
import { sessionSource } from './session-source.mjs';
import { trustPersonalFolder } from '../client/private-state.mjs';
import { FORMAT } from './parser.mjs';
import { recordUnclearRun } from './unclear-runs.mjs';

// On Windows, Codex sometimes puts \\?\ in front of a path. It means the same place.
async function readHookInput(stream,options) {
  const input=await readInput(stream,options);
  if(process.platform==='win32' && input && typeof input==='object')for(const name of ['transcript_path','cwd'])
    if(typeof input[name]==='string')input[name]=input[name].replace(/^\\\\\?\\(?=[a-z]:\\)/iu,'');
  return input;
}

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
const probeEnvironment=()=>({HOME:'/tmp',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',...windowsEnvironment(homedir()),
  ...(process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{})});
function launchQualification(configPath,host) {
  const child=spawn(process.execPath,[fileURLToPath(new URL('./entry.mjs',import.meta.url)),configPath,'qualify'],{
    detached:true,windowsHide:true,env:probeEnvironment(),stdio:['pipe','ignore','ignore']});
  return new Promise((resolve,reject)=>{
    child.once('error',reject);child.stdin.once('error',reject);
    child.once('spawn',()=>child.stdin.end(JSON.stringify(host),()=>{child.unref();resolve();}));
  });
}

// Skip the cursor lock when the file, account and pause state still match.
async function promptBoundary(binding, file) {
  try {
    const [control, cursor] = await Promise.all([codexControl(binding.root),
      readCursor(cursorPath(binding.root, binding.targetId, binding.sessionId))]);
    if (!control.paused && (cursor?.generation !== control.generation || cursor.arm !== control.arm ||
        cursor.file !== file || cursor.binding !== bindingId(binding)))
      await establishPauseBoundary(binding);
  } catch { /* Recall never depends on the boundary. */ }
}

function launchWorker(configPath, config, content) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(config.runtime,'integrations/codex/entry.mjs'),
      configPath, 'worker'], { detached: true, windowsHide: true, cwd: config.home,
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

// `task` is there on Windows: the name under which the hook leaves work for the programs that its shell starts next.
export async function runInstalled(configPath, event, stream, { signal, task,
  launch = task ? (path, _config, content) => leaveTask(path, task, 'worker', content) : launchWorker,
  detectHost = detectRunningHost, launchProbe = task ? (path, host) => leaveTask(path, task, 'qualify', JSON.stringify(host)) : launchQualification, deliver, recallDeadline, serverMs, slowAt, noticeOptions = {} } = {}) {
  trustPersonalFolder(); // Windows only: there the person's own folder protects these files
  const gateDeadline = recallDeadline ?? performance.now() + (event === 'worker' ? 62500 : 2000);
  // Where finding Codex needs most of the time, a server that does not answer must not use the rest of it.
  const asking = limit => serverMs === undefined ? { until: signal, deadlineMs: limit } : {
    until: AbortSignal.any([signal, AbortSignal.timeout(serverMs)]), deadlineMs: Math.min(limit ?? Infinity, performance.now() + serverMs) };
  const config = await readInstallation(configPath);
  if (task && ['worker','qualify'].includes(event)) {
    onlyEnvironment(event === 'worker' ? childEnvironment(config.home) : probeEnvironment(), config.home);
    const content = validTask(task, event) ? await takeTask(configPath, task, event) : undefined;
    if (content === undefined) return '';
    stream = Readable.from([Buffer.from(content)]);
  }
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
    if (event !== 'worker') {
      input = await readHookInput(stream, { deadlineMs: 300 });
      if (tellingInput(input)) {
        const hook = validateHook(input);
        if (hook.event !== event) return '';
        const options = clientOptions(config);
        const projectId = await clientProjectId(options, hook.cwd);
        await stopCapture({ root: config.root, targetId: hostedTargetId(config), projectId,
          sessionId: hook.sessionId, path: hook.path }, true);
        return '';
      }
    }
    if(event==='worker') {
      input=await readHookInput(stream,{deadlineMs:750});
      const host=input?.host;
      if(!await boundBinary(host))return '';
      qualification={...await cachedQualification(configPath,host),host};
      delete input.host;
    } else {
      const host = await detectHost();
      if (!await boundBinary(host)) return '';
      // A program goes on with a conversation of the person. Nothing is saved now, and what it
      // writes stays out later, too, also when saving is stopped at the moment.
      if (host.execSession === true && config.captureExec !== true) {
        const hook = validateHook(input);
        if (hook.event !== event) return '';
        await leaveTurnOut(cursorPath(config.root, hostedTargetId(config), hook.sessionId), input.turn_id);
      }
      try {
        // This record is diagnostic. On a slow disk it must not hold up recall or capture.
        qualification=await currentHost(configPath,{detect:async () => host, launch:launchProbe,
          ...(event === 'SessionStart' ? {} : {observe:async (_path,value)=>{pendingHost=value;}})});
      } catch {
        pendingHost = undefined;
        return '';
      }
    }
    if(signal.aborted || !await savingAllowed(configPath,qualification)) {
      if (event !== 'SessionStart' || signal.aborted) return '';
      input??=await readHookInput(stream,{deadlineMs:300});
      if (validateHook(input).event !== event) return '';
      return captureStopNotice(configPath,config,input,{status:"changed"},{...noticeOptions,signal});
    }
    input??=await readHookInput(stream,{deadlineMs:300});
    const sessionId = event === 'worker' ? input?.sessionId : input?.session_id;
    if (typeof sessionId !== 'string') return '';
    const saved = await readCursor(cursorPath(config.root, hostedTargetId(config), sessionId));
    if (stopped(saved)) return '';
    const onFormatProblem = async () => {
      if (event === 'worker') return;
      const hook = validateHook(input);
      if (hook.event !== event) return;
      const projectId = await clientProjectId(clientOptions(config), hook.cwd);
      await stopCapture({ root: config.root, targetId: hostedTargetId(config), projectId,
        sessionId, path: hook.path }, false);
    };
    let sessionToken;
    if (event === 'SessionStart') {
      if (validateHook(input).event !== event || input.agent_id != null || input.agent_type != null) return '';
      try { sessionToken = await readCredential(configPath, config.endpoint); }
      catch { return captureStopNotice(configPath,config,input,qualification,{...noticeOptions,signal}); }
    }
    const qualifyCreator = readableCreator;
    let file;
    const session = await sessionSource(event === 'worker' ? input?.path : input?.transcript_path,
      event === 'worker' ? input?.sessionId : input?.session_id,
      { qualifiedCreatorVersion: qualification.version, qualifyCreator, onFormatProblem,
        onStat: stat => { if (event === 'UserPromptSubmit') file = fileId(stat, input.transcript_path); } });
    // Apply the same gate in the launcher and detached worker; old installations
    // without captureExec inherit the safe default. Never trust hook extras.
    // Exec sources and app-server threads without an interactive originator are
    // automation. Resume appends to the old rollout without replacing its source
    // header; the trusted native ancestor's exec marker denies exec resume of an
    // interactive thread.
    const automatic = (!session?.interactive || qualification.host.execSession === true) && config.captureExec !== true;
    // Status says how many conversations were not saved because of an unclear host. The end of
    // such a turn starts a worker like any other. It counts, unless there is another reason.
    const unclear = automatic && ['Stop', 'worker'].includes(event) && session?.interactive && qualification.host.unclear === true;
    if (!session || (automatic && !unclear) || signal.aborted) return '';
    const options = clientOptions(config);
    const resolved = await resolveClient(options);
    if (!resolved.enabled || resolved.root !== config.root || signal.aborted) return '';
    const policy = await automaticPolicy(config.root, config.endpoint);
    if (!policy || policy.dailyCap !== config.dailyCap) return '';
    const targetId = hostedTargetId(config);
    if (event === 'worker') {
      const token = await readCredential(configPath, config.endpoint);
      const own = await withAccount(config, token);
      const remote = await observeHostedPause(own, token, signal, { deadlineMs: gateDeadline });
      if (remote.paused || signal.aborted) return '';
      if (unclear) {
        // Saving has the same condition: since the end of the turn nothing was paused and nothing
        // was forgotten. Both change this number.
        const control = await readControlState(config.root);
        if (control.generation === input.generation) await recordUnclearRun(dirname(configPath), input.sessionId);
        return '';
      }
      const { unread, release, ...handoff } = input;
      const guard = automaticGuard(config.root, config.endpoint, policy);
      // Another check of this program can end while the worker is still sending.
      const transport = installedTransport(own, token, remote.generation, { allowed: async () =>
        savingAllowed(configPath, await cachedQualification(configPath, qualification.host)) });
      await workerFromHandoff(handoff, { clientOptions: options, targetId, transport, guard,
        unread, mode: 'hosted', overallMs: 60000, deadlineMs: gateDeadline, signal, release,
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
      await promptBoundary({ root: config.root, targetId, projectId, sessionId: hook.sessionId, path: hook.path }, file);
      if (qualification.status !== 'qualified' || !await promptRecallEnabled(configPath) || signal.aborted) return '';
      const token = await readCredential(configPath, config.endpoint);
      const own = await withAccount(config, token), { until, deadlineMs } = asking(recallDeadline);
      return await recallContext(input, own, token, projectId, until, async () => await promptRecallEnabled(configPath) && Boolean(await boundBinary(qualification.host)), publishHost, deliver, { deadlineMs });
    }
    if (event === 'SessionStart') {
      const token = sessionToken;
      const own = await withAccount(config, token), { until, deadlineMs } = asking(gateDeadline);
      const remote = await observeHostedPause(own, token, until, { deadlineMs });
      if (remote.paused || signal.aborted) return '';
      if (hook.path) await establishPauseBoundary({ root: config.root,targetId,projectId,
        sessionId: hook.sessionId,path: hook.path });
      // Protocol 0.3.0 startup context requires a qualified local o200k counter
      // and separate authority acceptance. Keep that optional port disabled.
      return captureStopNotice(configPath,config,input,qualification,{...noticeOptions,signal});
    }
    const control = await readControlState(config.root);
    if (control.paused || signal.aborted) return '';
    let handed;
    const summary = {};
    const hand = handoff => handed ??= launch(configPath, config,
      JSON.stringify({ ...handoff, host: qualification.host, ...summary }));
    // The hook writes how far its worker may read. It waits for the disk, and for a worker
    // that is still sending an earlier turn. Codex ends a hook after one second. When the
    // wait is longer, the worker gets the same facts as they are now, without content, and
    // writes them itself after the same checks. The hook goes on with its own write until its
    // time is up: only a hook can move a conversation to another file.
    const seen = slowAt === undefined || hook.path === null ? undefined : await seenSource(hook.path).catch(() => {});
    const late = async () => {
      signal.throwIfAborted();
      await hand({ client: 'codex', parser: FORMAT, sessionId: hook.sessionId, path: hook.path, cwd: hook.cwd,
        generation: control.generation, byteEnd: seen.size, endIntent: event === 'SessionEnd', release: seen.file });
    };
    if (unclear) {
      if (seen) await late();
      return '';
    }
    const timer = seen && setTimeout(() => { late().catch(() => {}); }, Math.max(0, slowAt - performance.now()));
    try {
      const { output, status } = await withHookScan(summary, () => handleHook(input, { clientOptions: options, targetId,
        qualifiedCreatorVersion: qualification.version, qualifyCreator,
        launch: async content => { if (!signal.aborted) await hand(JSON.parse(content)); } }));
      if (seen && status === 'capture_unavailable') await late();
      return output;
    } finally { clearTimeout(timer); }
  } finally {
    // Early hook decisions still record the observed host. A context result has
    // already published it before recall's final control and kill-switch checks.
    if (!hostPublished) await publishHost();
  }
}
