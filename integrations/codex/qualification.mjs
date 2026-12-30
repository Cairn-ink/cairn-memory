// Qualification is format-based. Hooks only stat the running binary and read a
// private verdict; schema generation belongs to setup/status/background work.
import { readFile, readlink, stat, realpath, mkdtemp, rm, open, unlink, lstat, mkdir, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, join, delimiter, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { privateRead, privateWrite, checkedPath, privateDirectory } from '../client/private-state.mjs';
import { collectEvidence } from './schema-evidence.mjs';
import { detectDarwinHost } from './running-host-darwin.mjs'; import { detectWindowsHost } from './running-host-windows.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
export const canonical = value => JSON.stringify(sort(value));
function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  return value && typeof value==='object' ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,sort(value[key])])) : value;
}
export const fingerprint = evidence => sha(canonical(evidence));
// Native formats up to 0.180.0-alpha.28; equal snapshots share an entry. The last one is the rule of what we read. A change voids every verdict.
export const KNOWN_FORMATS = Object.freeze([
  '6325ee9b3e97378b2ddfbb5a8a763e89f183df78850b74a702570c1fd364ce71',
  'f3ea8d1075a12ed48be85664d221d146f02423a90cfeb0ebcbbd8fd0e42cc01d',
  '79214a75034e013259c75a074b7de1173785d5a879281022f4cc1586d9a8d1c0',
  'd6b9a0c5e2e89207703eb4b3cc66c02d26f473425a89c4cad0be5a7a67fbdd36',
  '890210284588c18252a66d89afd99cbbf94f697b6137ee2c7ea7ea247af6a285',
  '1dc2aae2895b405f85dd07ffcae430b07db7e11f77ed70c48c71da27c6fe5c2e',
  '41d6a71fa82bd009dc2f1bd0f05780b90144040b60d91f657998a1ece1ff715b',
  '9ff042fe11b567dab673c1623dfc3c9248c9a3cd3e20a43ce15db0cd5b74e2e8',
  '5518babcc48168b8e6daee5e1cf36db74e8587b4d53b75e09df4093b5fe62012',
  'ae54cfdbb4c2bd7076782d45c9e305779d0717b55cd7143982baf1a34112d4d4',
  '01d8c5c9ec43cfe7d4e1073e2f973b10dc1ba86662e89389660c3ac458236f0c',
  '1f8cfeb64284fbd16c51aa2d0d23cec7dc57e7f6c15276e05b23f60a6ba5f656',
  '65ff99e2d8d98c0a7e797c617d99feb26de4a88cf5fb298bd6f94d97fb218794',
  fingerprint({ revision: 3, needs: neededFields() }),
]);
const policy = sha(canonical(KNOWN_FORMATS));
export const validVersion = value => typeof value==='string' && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/u.test(value) && value.length<=100;
export async function binaryIdentity(binaryPath) {
  if (!programPath(binaryPath)) throw new Error('invalid_binary');
  const info = await stat(binaryPath,{bigint:true}), windows = process.platform==='win32';
  if (!info.isFile() || info.size<=0n || info.size>1073741824n || (!windows && info.mode&0o022n)) throw new Error('unsafe_binary');
  return sha(canonical([process.platform,windows ? '' : info.dev.toString(),info.ino.toString(),info.size.toString(),
    info.mtimeNs.toString(),(windows ? info.birthtimeNs : info.ctimeNs).toString()])); // on Windows see programPath below
}

// The shell/env trampoline is below the actual host. Walk upward, never fall
// back to the install-time CLI. The closest native Codex process wins.
export function execInvocation(args) {
  const values = new Set(['-c','--config','--enable','--disable','-m','--model','-p','--profile',
    '-C','--cd','-a','--ask-for-approval','-s','--sandbox','--local-provider','--add-dir']);
  for(let index=1;index<args.length;index++) {
    const arg=args[index];
    if(arg==='--')return false;
    if(values.has(arg)){index++;continue;}
    if(arg.startsWith('-'))continue;
    return ['exec','e'].includes(arg);
  }
  return false;
}
export async function detectRunningHost({pid=process.ppid,proc='/proc',read=readFile,link=readlink,identity=binaryIdentity}={}) {
  if (process.platform!=='linux') return process.platform==='darwin' ? detectDarwinHost({pid,identity}) : process.platform==='win32' ? detectWindowsHost({identity}) : undefined;
  const visited=new Set();
  let host, execSession=false;
  for(let depth=0;depth<24 && pid>1 && !visited.has(pid);depth++) {
    visited.add(pid);
    try {
      const executable=await link(join(proc,String(pid),'exe'));
      const args=(await read(join(proc,String(pid),'cmdline'))).toString().split('\0').filter(Boolean);
      if (basename(executable.replace(/ \(deleted\)$/u,''))==='codex') {
        const binaryPath=executable.replace(/ \(deleted\)$/u,''),processPath=join(proc,String(pid),'exe');
        host ??= {identity:await identity(processPath),binaryPath,processPath,kind:args.includes('app-server')?'app-server':'cli',pid};
        execSession ||= execInvocation(args);
      }
      const status=(await read(join(proc,String(pid),'stat'))).toString();
      pid=Number(status.slice(status.lastIndexOf(')')+2).split(' ')[1]);
    } catch {break;}
  }
  // Keep the closest host's identity; an outer exec launcher only narrows its
  // eligible sessions, including an app-server child resuming an old cli file.
  return host && {...host,...(execSession?{execSession:true}:{})};
}

export async function resolveCLI(env=process.env) {
  for(const directory of (env.PATH??'').split(delimiter)) {
    try {
      const launcher=await launcherIn(directory||'.');
      // Official npm launcher: resolve the same platform package as codex.js.
      if(basename(launcher)==='codex.js') {
        const system=process.platform,arm=process.arch==='arm64',packageName=`@openai/codex-${system}-${arm?'arm64':'x64'}`;
        let vendor;
        try {vendor=join(dirname(createRequire(launcher).resolve(packageName+'/package.json')),'vendor');}
        catch {vendor=join(dirname(launcher),'..','vendor');}
        const triple=(arm?'aarch64':'x86_64')+({darwin:'-apple-darwin',win32:'-pc-windows-msvc'}[system]??'-unknown-linux-musl');
        const binaryPath=await realpath(join(vendor,triple,'bin',system==='win32'?'codex.exe':'codex'));
        return {binaryPath,identity:await binaryIdentity(binaryPath),kind:'cli'};
      }
      return {binaryPath:launcher,identity:await binaryIdentity(launcher),kind:'cli'};
    } catch {/* next PATH candidate */}
  }
  return undefined;
}

// Windows names its programs with a drive. There is no owner-only mode, the device number depends on the version of Node,
// and the system itself changes the time of the last change of a program that nobody has replaced: when it was made counts.
function programPath(path) {
  return typeof path==='string' && !path.includes('\0') && (process.platform==='win32' ? /^[a-z]:\\/iu.test(path) : path.startsWith('/'));
}
// npm puts codex.cmd beside the package, or into node_modules\.bin.
async function launcherIn(directory) {
  if(process.platform!=='win32')return realpath(resolve(directory,'codex'));
  try {return await realpath(resolve(directory,'codex.exe'));} catch {/* from npm, or not here */}
  await stat(resolve(directory,'codex.cmd'));
  try {return await realpath(resolve(directory,'node_modules/@openai/codex/bin/codex.js'));}
  catch {return realpath(resolve(directory,'../@openai/codex/bin/codex.js'));}
}

// What we read of Codex, for hooks and for messages. Raise the revision in the list above when
// this stays the same and the way of checking it changes.
function neededFields() {
  const input = { session_id: 'string', cwd: 'string', transcript_path: 'string' };
  const turn = { ...input, turn_id: 'string' }, agent = { agent_id: 'string', agent_type: 'string' };
  const textPart = { properties: { type: { literal: 'text' }, text: 'string' } };
  // With a mark in any other form, the reader would hide ordinary replies too.
  const moderation = { only: ['null', 'object'], properties: { moderated: { only: ['boolean'] } } };
  return freezeTable({
    hooks: {
      'session-start.command.input': { properties: { ...input, hook_event_name: { literal: 'SessionStart' }, source: 'string' },
        optional: agent },
      'user-prompt-submit.command.input': { properties: { ...turn, ...agent,
        hook_event_name: { literal: 'UserPromptSubmit' }, prompt: 'string' }, optional: { source: 'string' } },
      'stop.command.input': { properties: { ...turn, hook_event_name: { literal: 'Stop' } }, optional: { ...agent, source: 'string' } },
      'pre-compact.command.input': { properties: { ...turn, ...agent, hook_event_name: { literal: 'PreCompact' } },
        optional: { source: 'string' } },
      'user-prompt-submit.command.output': { properties: { hookSpecificOutput: { properties: {
        hookEventName: { literal: 'UserPromptSubmit' }, additionalContext: 'string' } } } },
      'session-start.command.output': { properties: { systemMessage: 'string' } },
    },
    appServer: {
      ThreadItem: { variants: [
        { properties: { type: { literal: 'userMessage' }, id: 'string', content: { items: textPart } } },
        { properties: { type: { literal: 'agentMessage' }, id: 'string', text: 'string' },
          optional: { phase: 'string', delivery: 'string', moderation } },
      ] },
      UserInput: textPart,
      ThreadHistoryMode: { member: 'paginated' },
    },
    // From this version on Codex marks a reply that is not to be shown in the reply itself.
    // Without the mark there, we would not know such a reply.
    marks: { since: [169, 0], appServer: { ThreadItem: { variants: [
      { properties: { type: { literal: 'agentMessage' }, moderation } }] } } },
  });
}
const needs = neededFields();
function freezeTable(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeTable(child);
    Object.freeze(value);
  }
  return value;
}

// A schema as a list of cases, each a list of conditions that hold together. A definition
// that only leads back to itself adds no case. One that cannot be found can be anything.
const MAX_CASES = 10_000;
function cases(schema, lookup, above = new Set()) {
  if (schema === true) return [[]];
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || above.has(schema)) return [];
  const within = new Set(above).add(schema), expand = child => cases(child, lookup, within);
  const all = [[[schema]]];
  if ('$ref' in schema) all.push(expand(lookup(schema.$ref) ?? true));
  if ('allOf' in schema) all.push(...(Array.isArray(schema.allOf) ? schema.allOf : [null]).map(expand));
  for (const key of ['anyOf', 'oneOf']) {
    if (key in schema) all.push((Array.isArray(schema[key]) ? schema[key] : []).flatMap(expand));
  }
  return all.reduce((left, right) => left.length * right.length > MAX_CASES ? [] :
    left.flatMap(one => right.map(other => [...one, ...other])));
}

// The types and fixed values that a case leaves open, or undefined for anything.
const typeOf = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
const fixed = list => (Array.isArray(list) ? list : []).map(value => ({ type: typeOf(value), value }));
function values(conditions) {
  return conditions.flatMap(schema => [
    ...(schema.type === undefined ? [] : [[schema.type].flat().map(type => ({ type: type === 'integer' ? 'number' : type }))]),
    ...('const' in schema ? [fixed([schema.const])] : []),
    ...('enum' in schema ? [fixed(schema.enum)] : []),
  ]).reduce((left, right) => left === undefined ? right : left.flatMap(one => right
    .filter(other => one.type === other.type && (!('value' in one) || !('value' in other) || one.value === other.value))
    .map(other => 'value' in one ? one : other)), undefined);
}

// Can we read what this schema describes? False: not all of it. Undefined: it never holds
// what we need, like another kind of item, or only null. What we write ourselves has to be
// accepted, and may have other forms too.
function matches(schema, need, lookup, writes = false) {
  if (need.variants) return need.variants.every(variant => matches(schema, variant, lookup, writes) === true);
  const found = cases(schema, lookup);
  if (need.literal || need.member) {
    const allowed = found.map(values), given = allowed.flatMap(list => list ?? []);
    const ours = ({ value }) => value === (need.literal ?? need.member);
    if (writes || need.member) return given.some(ours);
    if (allowed.includes(undefined) || given.some(ours) && !given.every(ours)) return false;
    return given.some(ours) || undefined;
  }
  const verdicts = found.map(conditions => readableCase(conditions, need, lookup, writes));
  if (verdicts.includes(true) && (writes || !verdicts.includes(false))) return true;
  return verdicts.length && !verdicts.includes(false) ? undefined : false;
}
function readableCase(conditions, need, lookup, writes) {
  const allowed = values(conditions), type = need.properties ? 'object' : need.items ? 'array' : need;
  if (need.only && !allowed?.every(value => need.only.includes(value.type))) return false;
  if (allowed?.length === 0 || allowed?.every(value => value.type === 'null')) return undefined;
  const together = key => conditions.filter(schema => Object.hasOwn(schema, key)).map(schema => schema[key]);
  if (need.properties) {
    if (allowed && !allowed.some(value => value.type === type)) return undefined;
    const property = ([key, child]) => {
      const given = together('properties').filter(list => list && Object.hasOwn(list, key)).map(list => list[key]);
      return given.length ? matches({ allOf: given }, child, lookup, writes) : null;
    };
    const required = Object.entries(need.properties).map(entry => [entry[1], property(entry)]);
    if (required.some(([child, verdict]) => child.literal && verdict == null)) return undefined;
    const always = together('required').flat();
    return required.every(([, verdict]) => verdict === true) &&
      (!need.only || Object.keys(need.properties).every(key => always.includes(key))) &&
      Object.entries(need.optional ?? {}).every(entry => property(entry) !== false);
  }
  if (!allowed || !need.only && !(writes ? allowed.some(value => value.type === type) :
    allowed.every(value => ['null', type].includes(value.type)))) return false;
  return need.items ? matches({ allOf: together('items') }, need.items, lookup, writes) === true : true;
}

const lookup = (definitions, prefix) => ref => typeof ref === 'string' && ref.startsWith(prefix) && definitions &&
  Object.hasOwn(definitions, ref.slice(prefix.length)) ? definitions[ref.slice(prefix.length)] : undefined;
export function readableMessages(app, version) {
  const holds = table => Object.entries(table).every(([key, need]) =>
    matches(app?.[key], need, lookup(app, '#/definitions/v2/')) === true);
  return holds(needs.appServer) && (validVersion(version) && !since(version, ...needs.marks.since) || holds(needs.marks.appServer));
}
export function readable(evidence, version) {
  return Object.entries(needs.hooks).every(([key, need]) => {
    const doc = evidence?.hooks?.[key];
    return matches(doc, need, lookup(doc?.definitions, '#/definitions/'), key.endsWith('.output')) === true;
  }) && readableMessages(evidence?.appServer, version);
}

// Is this Codex 0.<minor>.<patch> or later? A test build counts as the version it leads to.
function since(version, minor, patch) {
  const [major, ...rest] = version.split(/[-+]/u, 1)[0].split('.').map(Number);
  return major > 0 || rest[0] > minor || (rest[0] === minor && rest[1] >= patch);
}
export const readableCreator = version => validVersion(version) && since(version, 157, 1);
const directory = configPath => join(dirname(configPath),'qualification');
async function safeCache(configPath,{create=false}={}) {
  const parent=dirname(configPath),home=dirname(parent);
  let info;
  try {info=await lstat(home);} catch(error) {
    if(!create || error.code!=='ENOENT')throw error;
    await mkdir(home,{recursive:true,mode:0o700});info=await lstat(home);
  }
  if(!info.isDirectory() || info.isSymbolicLink() || (process.platform!=='win32' && (info.uid!==process.getuid() || (info.mode&0o022))))throw new Error('unsafe_home');
  await checkedPath(parent,{directory:true,missing:true});
  if(create)await privateDirectory(parent);
  await checkedPath(parent,{directory:true});
  if(create)await privateDirectory(directory(configPath));
  await checkedPath(directory(configPath),{directory:true});
}
const verdictPath = (configPath,host) => join(directory(configPath),host.identity+'.json');
export function validHost(host) {
  return host && /^[a-f0-9]{64}$/u.test(host.identity) && ['cli','app-server'].includes(host.kind) &&
    (host.execSession===undefined || typeof host.execSession==='boolean') &&
    programPath(host.binaryPath) &&
    (host.processPath===undefined || /^\/proc\/\d+\/exe$/u.test(host.processPath));
}
// /proc pins the executable that is actually running even if its on-disk path
// was replaced. After that process exits, a detached worker may use the stable
// native path only if it still has the exact same identity.
export async function boundBinary(host) {
  if(!validHost(host))return undefined;
  if(host.processPath) {
    try {return await binaryIdentity(host.processPath)===host.identity?host.processPath:undefined;}
    catch(error) {if(!['ENOENT','ESRCH'].includes(error.code))return undefined;}
  }
  try {return await binaryIdentity(host.binaryPath)===host.identity?host.binaryPath:undefined;}
  catch {return undefined;}
}
export async function refreshObservedHost(host) {
  if(host.processPath) {
    try {
      const executable=await readlink(host.processPath);
      if(basename(executable.replace(/ \(deleted\)$/u,''))!=='codex')throw new Error('pid_reused');
      return {...host,binaryPath:executable.replace(/ \(deleted\)$/u,''),identity:await binaryIdentity(host.processPath)};
    } catch {/* report the last stable native path when the process is gone */}
  }
  return {binaryPath:host.binaryPath,kind:host.kind,identity:await binaryIdentity(host.binaryPath)};
}
function validVerdict(value, identity) {
  return value?.policy === policy && value.identity === identity && validVersion(value.version) &&
    ['qualified','changed','unavailable'].includes(value.status) &&
    (value.status !== 'qualified' || value.readable === true || KNOWN_FORMATS.includes(value.fingerprint));
}
export async function cachedQualification(configPath,host) {
  if(!validHost(host)) return {status:'pending'};
  try {
    await safeCache(configPath);
    const value=JSON.parse(await privateRead(verdictPath(configPath,host),{missing:true})??'null');
    return validVerdict(value,host.identity) ? value : {status:'pending'};
  } catch {return {status:'pending'};}
}
const verdictName = /^[a-f0-9]{64}\.json$/u;
export async function repairVerdicts(configPath) {
  await safeCache(configPath);
  const dir = directory(configPath);
  for (const name of await readdir(dir)) {
    if (!verdictName.test(name)) continue;
    const path = join(dir,name);
    try {
      const before = await lstat(path);
      if (!before.isFile()) continue;
      try {
        if (validVerdict(JSON.parse(await privateRead(path)),name.slice(0,-5))) continue;
      } catch (error) {
        if (error.name !== 'SyntaxError' &&
            !['state_owner','state_permissions','state_too_large'].includes(error.message)) continue;
      }
      // A probe may have published a replacement while setup was reading.
      const after = await lstat(path);
      if (after.isFile() && before.dev === after.dev && before.ino === after.ino &&
          before.ctimeMs === after.ctimeMs) await unlink(path);
    } catch { /* Leave failures blocked and continue with other verdicts. */ }
  }
}
// An unchecked replacement inherits a known change until it passes its own check.
export async function savingAllowed(configPath, verdict) {
  if (verdict.status === 'qualified') return true;
  if (!['pending','unavailable'].includes(verdict.status)) return false;
  try {
    await safeCache(configPath);
    for (const name of await readdir(directory(configPath))) {
      if (!verdictName.test(name)) continue;
      const bytes = await privateRead(join(directory(configPath),name), {missing:true});
      if (bytes === undefined) continue;
      const value = JSON.parse(bytes);
      if (typeof value?.policy !== 'string' || !value.policy) return false;
      if (value.policy !== policy) continue;
      if (!validVerdict(value,name.slice(0,-5)) || value.status === 'changed') return false;
    }
    return true;
  } catch (error) { return error.code === 'ENOENT'; }
}
// Creator evidence survives host updates and binary removal. Only current-policy
// qualified verdicts count; current host qualification remains identity-bound.
// This is read-only, runs only for unseeded creators, and never generates schemas.
export async function hasQualifiedCreator(configPath,version,{signal}={}) {
  if(!validVersion(version) || signal?.aborted)return false;
  try {
    await safeCache(configPath);
    for(const name of await readdir(directory(configPath))) {
      if(signal?.aborted)return false;
      if(!verdictName.test(name))continue;
      try {
        const value=JSON.parse(await privateRead(join(directory(configPath),name)));
        if(value?.identity===name.slice(0,-5) && value.policy===policy &&
          value.status==='qualified' && value.version===version && (value.readable===true || KNOWN_FORMATS.includes(value.fingerprint)))return true;
      } catch {/* unsafe/corrupt verdicts never grant creator qualification */}
    }
  } catch {/* missing/unsafe cache is retryable uncertainty */}
  return false;
}
export async function observeHost(configPath,host) {
  if(!validHost(host))return;
  await safeCache(configPath,{create:true});
  // Diagnostic evidence is last-writer-wins: every publisher observed a real
  // host. Its comparison/publication must not decide qualification. Validation
  // and cache creation above still fail closed and precede pending scheduling.
  try {
    const path=join(directory(configPath),'observed-'+host.kind+'.json');
    const bytes=await privateRead(path,{missing:true});
    const next=JSON.stringify(host);
    if(bytes!==next)await privateWrite(path,next);
  } catch { /* Skip diagnostic publication; verdicts remain identity-bound. */ }
}
export async function observedHosts(configPath) {
  const hosts=[];
  for(const kind of ['cli','app-server']) {
    try {
      await safeCache(configPath);
      const host=JSON.parse(await privateRead(join(directory(configPath),'observed-'+kind+'.json'),{missing:true})??'null');
      if(validHost(host)) hosts.push(host);
    } catch {/* uncertainty stays closed at hook */}
  }
  return hosts;
}
export async function qualifyBinary(configPath,host,{collect=collectEvidence,cache=true}={}) {
  const binary=await boundBinary(host);
  if(!binary)return {status:'pending'};
  const cached=cache?await cachedQualification(configPath,host):{status:'pending'};
  if(['qualified','changed'].includes(cached.status))return cached;
  const temporary=await mkdtemp(join(tmpdir(),'cairn-codex-format-'));
  let verdict;
  try {
    const result=await collect(binary,join(temporary,'probe'));
    if(!await boundBinary(host)) return {status:'pending'};
    const digest=fingerprint(result.evidence), accepted=readable(result.evidence,result.version);
    verdict={identity:host.identity,policy,version:result.version,
      status:accepted?'qualified':'changed',fingerprint:digest,
      ...(accepted && !KNOWN_FORMATS.includes(digest) ? {readable:true} : {}),
      binarySha256:result.binarySha256};
  } catch(error) {
    // Incomplete required schemas indicate drift. Failed probes remain retryable.
    // What was collected before one failed can still show that a message changed.
    const drift = ['schema_missing','schema_ref_missing','serde_marker_missing','embedded_schema_missing','embedded_schema_conflict'].includes(error.message) ?
      error.message : error.appServer && !readableMessages(error.appServer,error.version) ? 'schema_changed' : undefined;
    if(validVersion(error.version) && drift)
      verdict={identity:host.identity,policy,version:error.version,status:'changed',reason:drift};
    else return {status:'unavailable',reason:'probe_failed',...(validVersion(error.version)?{version:error.version}:{})};
  } finally {await rm(temporary,{recursive:true,force:true});}
  if(cache) {
    try {await safeCache(configPath,{create:true});await privateWrite(verdictPath(configPath,host),JSON.stringify(verdict));}
    catch {return {status:'pending'};}
  }
  return verdict;
}
export function qualificationStatus(version,status,lines={}) {
  if(status==='qualified')return `Codex ${version}: format qualified.`;
  const name=version??'unknown';
  if(status==='changed')return lines.changed??`Codex ${name} 的格式已變更，擷取與回憶暫停，等待 plugin 更新`;
  if(status==='unavailable')return lines.unavailable??`Codex ${name} 格式驗證失敗，先暫停；執行 status --client codex 重試`;
  return lines.pending??`Codex ${name} 的格式還沒驗證，先暫停；執行 status --client codex 重試`;
}

const pendingPath = (configPath,host) => join(directory(configPath),host.identity+'.pending');
export async function scheduleQualification(configPath,host,launch) {
  const path=pendingPath(configPath,host);
  try {
    const before=await checkedPath(path,{missing:true});
    if(before && Date.now()-before.mtimeMs<120000)return;
    if(before)await unlink(path);
    const lock=await open(path,'wx',0o600);await lock.close();
    try {await launch(configPath,host);}
    catch {await unlink(path).catch(()=>{});}
  } catch {/* unsafe state or concurrent launcher: fail closed */}
}
export const finishQualification = (configPath,host) => unlink(pendingPath(configPath,host)).catch(()=>{});
