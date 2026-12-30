import { assertFrozenRetry } from "../../../tools/testing/capture-attempt.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, appendFile, mkdir, lstat, readdir, symlink, unlink, cp, chmod } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { translator } from '../lib/messages.mjs';
import { supportsClaudePairing, CLAUDE_PAIRING_MINIMUM } from '../lib/codex-runtime.mjs';
import { hookCommand } from '../lib/codex-runtime.mjs';
import { policyPath, rotateAutomaticBoundary } from '../../../integrations/client/automatic-policy.mjs';
import { recallContext } from '../../../integrations/codex/hosted-lifecycle.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { fakeAuthServer, secret } from './fake-auth-server.mjs';
import { wireChild } from './http-wire.mjs';
import { readInstallation } from '../runtime/integrations/codex/installed-state.mjs';
import { runInstalled } from '../../../integrations/codex/installed.mjs';
import { resolveClient,clientProjectId,opaqueProjectId } from '../../../integrations/client/pairing.mjs';
import { readControlState,setPaused } from '../../../integrations/client/control-state.mjs';
import { hash } from '../../../integrations/client/common-profile.mjs';
import { cursorPath,readCursor } from '../../../integrations/codex/cursor.mjs';
import { establishPauseBoundary } from '../../../integrations/codex/worker.mjs';
import { hostedTargetId } from '../../../integrations/client/transport-hosted.mjs';
import { PassThrough } from 'node:stream';
import { binaryIdentity } from '../../../integrations/codex/qualification.mjs';
import { fileURLToPath } from 'node:url';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';

const mcpSecret = 'synthetic-MCP-PAT-different-from-hook-token';
const session = '11111111-1111-4111-8111-111111111111';
const mainURL = process.env.CAIRN_SETUP_TEST_MODULE || (process.env.CAIRN_SETUP_TEST_PACKAGE ? pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/setup.mjs')).href : new URL('../lib/setup.mjs',import.meta.url).href);
const transportURL = new URL('./transport.mjs',mainURL).href;
const wireURL = new URL('./http-wire.mjs',import.meta.url).href;

async function fixture(t,{answers=[''],args,config='',hooks,paired=false,claudePolicy=true,
  claudeInstalled=true,claudeEnabled=true,claudeConfigureFailOnce=false,claudeVersion,auth={},state={},
  cliModule=mainURL,nativeBinary,networkSandbox}={}) {
  const ws = createTestWorkspace(t,{prefix:'cx5-install-'});
  const bin = join(ws.path,'bin');await mkdir(bin);
  const home = join(ws.path,'home');await mkdir(home,{mode:0o700});
  const codexHome = join(home,'custom-codex');await mkdir(codexHome,{mode:0o700});
  await writeFile(join(codexHome,'config.toml'),config,{mode:0o600});
  if (hooks) await writeFile(join(codexHome,'hooks.json'),JSON.stringify(hooks),{mode:0o600});
  const statePath = join(ws.path,'state.json'),calls = join(ws.path,'calls.jsonl');
  await writeFile(statePath,JSON.stringify({version:'0.160.1',
    formatEvidence:fileURLToPath(new URL('../../../integrations/codex/test/fixtures/',import.meta.url)),
    recordEnv:true,token:mcpSecret,...state}));
  await writeFile(calls,'');
  const source = await readFile(new URL('./fake-codex.mjs',import.meta.url),'utf8');
  const command=nativeBinary ? `import{spawn}from'node:child_process';` +
    `const child=spawn(${JSON.stringify(networkSandbox)},[${JSON.stringify(nativeBinary)},` +
    `...process.argv.slice(2)],{stdio:'inherit'});child.on('close',code=>{process.exitCode=code;});` :
    `process.env.FAKE_STATE=${JSON.stringify(statePath)};process.env.FAKE_CALLS=${JSON.stringify(calls)};\n${source}`;
  // Freeze native-shaped schema/serde strings in this fake executable so the
  // production format collector (rather than a version-only seam) decides.
  const evidenceVersion=['0.162.0','0.163.0','0.164.0','0.165.0','0.166.0','0.167.0','0.167.2'].includes(state.version)?state.version:'0.160.1';
  const evidence=JSON.parse(await readFile(new URL(`../../../integrations/codex/test/fixtures/binary-${evidenceVersion}/format.json`,import.meta.url)));
  const embedded='\n/*\n'+Object.values(evidence.hooks).map(value=>JSON.stringify(value,null,2)).join('\n')+'\n'+SERDE_MARKERS.join('\n')+'\n*/\n';
  await writeFile(join(bin,'codex'),`#!${process.execPath}\n${command}${nativeBinary?'':embedded}`,{mode:0o755});
  const profileRoot = join(home,'.claude/plugins/data/cairn-memory-cairn-memory');
  let originalProjectId;const claudeState=join(ws.path,'claude-state.json');
  await writeFile(claudeState,JSON.stringify({installed:claudeInstalled,enabled:claudeEnabled,version:claudeVersion??(claudePolicy?'0.3.2':'0.1.1')}));
  if (paired) {
    await mkdir(profileRoot,{recursive:true,mode:0o700});
    // Exercise adoption of Claude's existing (not newly minted) identity.
    originalProjectId=await opaqueProjectId(profileRoot,'/synthetic/project',{home});
    await writeFile(join(bin,'claude'),`#!${process.execPath}\nimport{readFileSync,writeFileSync,writeSync,existsSync,appendFileSync}from'node:fs';
      const args=process.argv.slice(2),path=${JSON.stringify(join(ws.path,'claude-options.json'))};
      appendFileSync(${JSON.stringify(join(ws.path,'claude-calls.jsonl'))},JSON.stringify(args)+'\\n');
      const state=JSON.parse(readFileSync(${JSON.stringify(claudeState)},'utf8'));
      const values=readFileSync(0,'utf8');if(values) {
        writeFileSync(path,values);
        const marker=path+'.configure-failed';if(${claudeConfigureFailOnce} && !existsSync(marker)){writeFileSync(marker,'yes');process.exitCode=1;}
      }
      if(args[1]==='list' && args.includes('--json'))writeSync(1,JSON.stringify(state.installed?
        [{id:'cairn-memory@cairn-memory',scope:'user',enabled:state.enabled,version:state.version}]:[]));
      else if(args.includes('--json'))writeSync(1,JSON.stringify({configured:['api_token','api_endpoint','pairing_record'],unconfigured:[]}));
    `,{mode:0o755});
  }
  const server = await fakeAuthServer(t,auth);
  const harness = join(ws.path,'harness.mjs');
  const screens = [];
  await writeFile(harness,`const{main}=await import(process.env.CX5_TEST_CLI_MODULE);
    import{requestJSON}from${JSON.stringify(transportURL)};
    import{installChildWire}from${JSON.stringify(wireURL)};
    const disconnect=installChildWire();let clock=0;const answers=${JSON.stringify(answers)};
    process.exitCode=await main(process.argv.slice(2),{disableLocalMode:true,interactive:true,prompt:async(_q,o)=>{
      process.stdout.write(JSON.stringify({prompt:true,secret:Boolean(o?.secret)})+'\\n');return answers.shift()??(/Are both closed/.test(_q)?'yes':'');},
      browse:async()=>{},authOptions:{now:()=>clock,sleep:async ms=>{clock+=ms;},
        request:(url,options)=>requestJSON(url,{...options,env:{}}),copy:async()=>false,progress:()=>()=>{}}});disconnect();`);
  const env = {HOME:home,CODEX_HOME:codexHome,PATH:bin,LANG:'en_US.UTF-8',TMPDIR:process.env.TMPDIR};
  async function run(flags,{executable=process.execPath,module=cliModule,envOverrides={}}={}) {
    const child = spawn(executable,[harness,...flags],{cwd:ws.path,
      env:{...env,...envOverrides,CX5_TEST_CLI_MODULE:module},stdio:['ignore','pipe','pipe','ipc']});
    wireChild(child,server.server);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
    let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},30000);
    const {code,signal}=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);
    if(code===null)t.diagnostic(JSON.stringify({fixtureExit:code,signal,timedOut}));
    assert.ok(!(stdout+stderr).includes(secret));assert.ok(!(stdout+stderr).includes(mcpSecret));
    screens.push(stdout+stderr);
    return {code,stdout,stderr};
  }
  if(args?.includes('--manual-token')&&!args.includes('--endpoint'))args.push('--endpoint',server.endpoint);
  const result = await run(args??['setup','--client','codex','--endpoint',server.endpoint,'--no-browser','--no-clipboard']);
  const installation = join(codexHome,'cairn/installation.json');
  let installed;try{installed=await readInstallation(installation);}catch{/*failed/read-only install*/}
  const records=()=>readFile(calls,'utf8').then(text=>text.trim().split('\n').filter(Boolean).map(JSON.parse));
  assert.ok(!(await readFile(calls,'utf8')).includes(secret));
  assert.ok(!(await readFile(calls,'utf8')).includes(mcpSecret));
  const host={identity:await binaryIdentity(join(bin,'codex')),binaryPath:join(bin,'codex'),kind:'cli'};
  const detectHost=async()=>host;
  return {...result,detectHost,host,ws,home,codexHome,installation,installed,server,env,bin,profileRoot,
    originalProjectId,run,records,statePath,claudeState,screens};
}

test('CX-5 browser credential is saved before ACK; OAuth MCP, private stable runtime and four user hooks',async t=>{
  const unrelated={hooks:{Stop:[{hooks:[{type:'command',command:'echo unrelated'}]}]},other:'keep'};
  const f=await fixture(t,{config:'# preserved\nmodel = "synthetic"\n',hooks:unrelated});
  assert.equal(f.code,0,f.stdout);assert.equal(f.server.grant.state,'delivered');
  assert.equal(f.installed.enabled,true);
  assert.ok(f.installed.runtime.includes('/cairn/runtime/' + JSON.parse(await readFile(process.env.CAIRN_SETUP_TEST_PACKAGE ? join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'package.json') : new URL('../package.json', import.meta.url))).version + '-'));
  const config=await readFile(join(f.codexHome,'config.toml'),'utf8');
  assert.match(config,/^# preserved/);assert.match(config,/\[mcp_servers.cairn\]/);assert.ok(!config.includes(secret));
  assert.ok(!config.includes('Authorization'));assert.match(f.stdout,/codex mcp login cairn/);
  const hooks=JSON.parse(await readFile(join(f.codexHome,'hooks.json'),'utf8'));
  assert.equal(hooks.other,'keep');assert.equal(hooks.hooks.Stop[0].hooks[0].command,'echo unrelated');
  for(const event of ['SessionStart','UserPromptSubmit','Stop','PreCompact']) {
    assert.match(hooks.hooks[event].at(-1).hooks[0].command,/cairn\/runtime/);
    assert.ok(!JSON.stringify(hooks).includes(secret));
  }
  assert.equal((await lstat(join(f.codexHome,'cairn'))).mode&0o777,0o700);
  assert.equal((await lstat(join(f.codexHome,'cairn/credential.json'))).mode&0o777,0o600);
  assert.equal((await lstat(join(f.installed.runtime,'integrations/client/pairing.mjs'))).mode&0o777,0o600);
});

test('CX-5 re-run keeps grant, config, runtime and unrelated hooks; disable/uninstall retain identity and MCP',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const key=await readFile(join(f.installed.root,'project-key'));
  const before=await readFile(join(f.codexHome,'hooks.json'));
  const again=await f.run(['setup','--client','codex','--no-browser']);assert.equal(again.code,0,again.stdout);
  assert.equal(f.server.polls,1);assert.deepEqual(await readFile(join(f.codexHome,'hooks.json')),before);
  const status=await f.run(['status','--client','codex']);assert.equal(status.code,0);assert.match(status.stdout,/Automatic memory installed/);
  const disabled=await f.run(['disable','--client','codex']);assert.equal(disabled.code,0,disabled.stdout);
  assert.equal((await readInstallation(f.installation)).enabled,false);
  assert.deepEqual(JSON.parse(await readFile(join(f.codexHome,'hooks.json'),'utf8')).hooks,{});
  assert.equal((await f.run(['uninstall','--client','codex'])).code,0);
  assert.equal((await f.run(['uninstall','--client','codex'])).code,0);
  assert.deepEqual(await readFile(join(f.installed.root,'project-key')),key);
  assert.match(await readFile(join(f.codexHome,'config.toml'),'utf8'),/mcp_servers.cairn/);
});

test('CX-5 explicit MCP PAT stays separate from memory-scoped hook credential',async t=>{
  const f=await fixture(t,{args:['setup','--client','codex','--no-browser','--manual-token'],answers:[mcpSecret]});assert.equal(f.code,0,f.stdout);
  const config=await readFile(join(f.codexHome,'config.toml'),'utf8');assert.ok(config.includes(mcpSecret));assert.ok(!config.includes(secret));
  const credential=await readFile(join(f.codexHome,'cairn/credential.json'),'utf8');
  assert.ok(credential.includes(secret));assert.ok(!credential.includes(mcpSecret));
});

test('CX-5 paired installer adopts Claude key, delivers record and gives both clients the same project id',async t=>{
  const f=await fixture(t,{paired:true,answers:['yes','']});assert.equal(f.code,0,f.stdout);
  assert.equal(f.installed.root,f.profileRoot);
  const options=JSON.parse(await readFile(join(f.ws.path,'claude-options.json'),'utf8'));
  assert.equal(options.pairing_record,f.installed.pairingRecord);assert.equal(Object.hasOwn(options,'automatic_memory_policy'),false);
  assert.ok(!Object.hasOwn(options,'api_endpoint'));assert.ok(!Object.hasOwn(options,'api_token'));
  const codex={client:'codex',home:f.home,usesClaude:true,pairingRecord:f.installed.pairingRecord,env:{HOME:f.home}};
  const claude={client:'claude',home:f.home,pairingRecord:f.installed.pairingRecord,env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot}};
  assert.equal((await resolveClient(codex)).enabled,true);assert.equal((await resolveClient(claude)).enabled,true);
  assert.equal(await clientProjectId(codex,'/synthetic/project'),f.originalProjectId);
  assert.equal(await clientProjectId(claude,'/synthetic/project'),f.originalProjectId);
  const again=await f.run(['setup','--client','codex','--no-browser']);assert.equal(again.code,0,again.stdout);
  assert.equal(f.server.polls,1);assert.deepEqual(JSON.parse(await readFile(join(f.ws.path,'claude-options.json'),'utf8')),options);
});
for (const options of [{claudePolicy:false},{claudeInstalled:false},{claudeEnabled:false}]) {
  test('CX-5 missing/old/disabled Claude plugin chooses standalone without changing Claude '+JSON.stringify(options),async t=>{
    const f=await fixture(t,{paired:true,...options});
    assert.equal(f.code,0,f.stdout);assert.equal(f.installed.usesClaude,false);assert.equal(f.installed.pairingRecord,null);
    assert.match(f.stdout,/own memory/);assert.equal(f.installed.root,join(f.codexHome,'cairn-standalone'));
    const claude={client:'claude',home:f.home,env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot}};
    assert.equal((await resolveClient(claude)).enabled,true);
    assert.equal(await clientProjectId(claude,'/synthetic/project'),f.originalProjectId);
    await assert.rejects(readFile(join(f.ws.path,'claude-options.json')),error=>error.code==='ENOENT');
    const calls=(await readFile(join(f.ws.path,'claude-calls.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(!calls.some(args=>args.includes('update') || args.includes('enable') || args.includes('--values-stdin')));
    assert.equal((await f.run(['setup','--client','codex','--no-browser'])).code,0);
  });
}

async function upgradedModule(f) {
  const packageDir=join(f.ws.path,'upgraded-package');await cp(new URL('../',import.meta.url),packageDir,{recursive:true});
  const entry=join(packageDir,'runtime/integrations/codex/entry.mjs');
  await writeFile(entry,(await readFile(entry,'utf8'))+'\n// synthetic upgraded digest\n');
  const manifestFile=join(packageDir,'runtime/manifest.json');const manifest=JSON.parse(await readFile(manifestFile,'utf8'));
  manifest.files['integrations/codex/entry.mjs']=createHash('sha256').update(await readFile(entry)).digest('hex');
  await writeFile(manifestFile,JSON.stringify(manifest,null,2)+'\n');
  return pathToFileURL(join(packageDir,'lib/setup.mjs')).href;
}

for (const upgrade of ['node','runtime']) {
  test('CX-5 failed '+upgrade+' reauthorization retains old installation; uninstall removes all Cairn digests',async t=>{
    const auth={};const f=await fixture(t,{auth});assert.equal(f.code,0,f.stdout);
    const before=await readFile(f.installation);auth.createStatus=404;
    let module=mainURL,executable=process.execPath;
    if (upgrade==='node') {
      // CI needs only the running Node. The second executable has a genuinely
      // different execPath, using a fake node shim that preserves IPC/stdio.
      executable=join(f.ws.path,'second-node');
      await writeFile(executable,`#!${process.execPath}\nimport{pathToFileURL}from'node:url';import{writeFileSync}from'node:fs';
        Object.defineProperty(process,'execPath',{value:import.meta.filename});
        writeFileSync(${JSON.stringify(join(f.ws.path,'second-node-used'))},process.execPath);
        process.argv.splice(1,1);await import(pathToFileURL(process.argv[1]).href);`,{mode:0o700});
    }
    else module=await upgradedModule(f);
    const failed=await f.run(['setup','--client','codex','--no-browser','--reauthorize'],{module,executable});
    assert.equal(failed.code,1,failed.stdout);assert.deepEqual(await readFile(f.installation),before);
    if(upgrade==='node')assert.equal(await readFile(join(f.ws.path,'second-node-used'),'utf8'),executable);
    // Include stale handlers from earlier registrations, with a different runtime
    // and node path. A current-config-only cleanup would leave these behind.
    const hookFile=join(f.codexHome,'hooks.json');const hooks=JSON.parse(await readFile(hookFile,'utf8'));
    for(const event of ['SessionStart','UserPromptSubmit','Stop','PreCompact']) {
      hooks.hooks[event].push({hooks:[{type:'command',command:hookCommand({...f.installed,node:'/synthetic/old-node',
        runtime:'/synthetic/older-runtime-digest'},f.installation,event),statusMessage:'Cairn automatic memory'}]});
    }
    hooks.hooks.Stop.push({hooks:[{type:'command',command:'echo unrelated'}]});await writeFile(hookFile,JSON.stringify(hooks),{mode:0o600});
    assert.equal((await f.run(['uninstall','--client','codex'])).code,0);
    assert.deepEqual(JSON.parse(await readFile(hookFile,'utf8')).hooks,{Stop:[{hooks:[{type:'command',command:'echo unrelated'}]}]});
    await assert.rejects(readFile(policyPath(f.installed.root,f.installed.endpoint)),error=>error.code==='ENOENT');
  });
}

test('CX-5 successful new digest replaces every old registration and rerun remains idempotent',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const hookFile=join(f.codexHome,'hooks.json');const hooks=JSON.parse(await readFile(hookFile,'utf8'));
  for(const event of ['SessionStart','UserPromptSubmit','Stop','PreCompact']) {
    hooks.hooks[event].push({hooks:[{type:'command',command:hookCommand({...f.installed,node:'/synthetic/old-node',
      runtime:'/synthetic/older-runtime-digest'},f.installation,event)}]});
  }
  await writeFile(hookFile,JSON.stringify(hooks),{mode:0o600});
  const module=await upgradedModule(f);
  assert.equal((await f.run(['setup','--client','codex','--no-browser'],{module})).code,0);
  assert.notEqual((await readInstallation(f.installation)).runtime,f.installed.runtime);
  const actual=JSON.parse(await readFile(hookFile,'utf8'));
  for(const event of ['SessionStart','UserPromptSubmit','Stop','PreCompact']) assert.equal(actual.hooks[event].length,1);
  assert.equal((await f.run(['setup','--client','codex','--no-browser'],{module})).code,0);
  assert.deepEqual(JSON.parse(await readFile(hookFile,'utf8')),actual);
});

for(const content of ['{',JSON.stringify({version:2,dailyCap:100,concurrency:2})]) {
  test('CX-5 Codex pause/status remain available with a malformed or future policy '+content,async t=>{
    const f=await fixture(t);assert.equal(f.code,0,f.stdout);
    await writeFile(policyPath(f.installed.root,f.installed.endpoint),content,{mode:0o600});
    const paused=await f.run(['pause','--client','codex']);assert.equal(paused.code,0,paused.stdout);
    assert.equal((await readControlState(f.installed.root)).paused,true);
    const status=await f.run(['status','--client','codex']);assert.equal(status.code,0);assert.match(status.stdout,/Daily limit settings cannot be read/);
    assert.equal((await f.run(['uninstall','--client','codex'])).code,0);
    await assert.rejects(readFile(policyPath(f.installed.root,f.installed.endpoint)),error=>error.code==='ENOENT');
  });
}

for(const args of [['status','--client','codex'],['setup','--client','codex','--dry-run']]) {
  test('CX-5 '+args.join(' ')+' is offline and does not authorize or install hooks',async t=>{
    const f=await fixture(t,{args});assert.equal(f.code,0,f.stdout);assert.equal(f.server.requests.length,0);
    assert.equal(f.installed,undefined);assert.equal(await readFile(join(f.codexHome,'config.toml'),'utf8'),'');
  });
}
test('CX-5 unsupported browser auth never falls back to a broad PAT for hooks',async t=>{
  const f=await fixture(t,{auth:{createStatus:404}});assert.equal(f.code,1);assert.equal(f.installed,undefined);
  assert.match(f.stdout,/does not support the browser sign-in/);assert.equal(f.server.polls,0);
});

async function memoryRuntime(t,options={}) {
  const f=await fixture(t,options);assert.equal(f.code,0,f.stdout);
  const path=join(f.ws.path,'synthetic.jsonl');
  const text=await readFile(new URL('../../../integrations/codex/test/fixtures/primary-0.160.1.jsonl',import.meta.url),'utf8');
  // Codex 0.160+ TUI threads run on the shared app-server daemon, which records source "vscode"
  // and the connecting client's declared name as originator; null omits the originator.
  const [source,originator]=options.sessionSource==='vscode'?['vscode',options.originator===undefined?'codex-tui':options.originator]:['cli','codex_cli'];
  const transcript = options.sessionSource === 'exec' ? text :
    text.replace('"source":"exec"',`"source":"${source}"`).replace('"originator":"codex_exec",',originator===null?'':`"originator":${JSON.stringify(originator)},`);
  await writeFile(path,transcript);
  const project='/synthetic/project',requests=[];
  const projectId=await clientProjectId({client:'codex',home:f.home,root:f.installed.root,
    usesClaude:f.installed.usesClaude,pairingRecord:f.installed.pairingRecord??undefined,env:{HOME:f.home}},project);
  // By default the session was observed before anything was written, as UserPromptSubmit
  // does for a new session: its boundary sits at 0 and the whole transcript is new.
  if(options.observed!==false) {
    await writeFile(path,'');
    await establishPauseBoundary({root:f.installed.root,targetId:hostedTargetId(f.installed),projectId,sessionId:session,path});
    await writeFile(path,transcript);
  }
  let pause={paused:false,generation:0,enforced:true},capture={duplicate:false,memoryCount:1},recall={memories:[]},delay;
  const original=globalThis.fetch;
  globalThis.fetch=async(url,wire)=>{
    assert.equal(wire.headers.authorization,'Bearer '+secret);assert.equal(wire.redirect,'error');
    assert.ok(!JSON.stringify(process.env).includes(secret));
    const route=new URL(url).pathname;
    const body=wire.body?JSON.parse(wire.body):null;
    requests.push({route,body});
    if(delay)await delay(route,wire);
    if(route.endsWith('pause-state'))return Response.json(pause);
    if(route.endsWith('capture'))return Response.json(capture,{status:capture.error?429:200});
    if(route.endsWith('recall'))return Response.json(recall);
    assert.fail('unapproved route '+route);
  };
  f.ws.defer(()=>{globalThis.fetch=original;});
  let handoff;
  const invoke=async(event,extras={},launch)=>{
    const stream=new PassThrough();stream.end(JSON.stringify(event==='worker'?handoff:{hook_event_name:event,
      session_id:session,cwd:project,transcript_path:path,...extras}));
    return runInstalled(f.installation,event,stream,{signal:AbortSignal.timeout(event==='worker'?60000:2000),
      detectHost:f.detectHost, // fixture process ancestry; production format cache decides
      launch:launch??(async(_p,_c,content)=>{handoff=JSON.parse(content);})});
  };
  return {...f,path,project,projectId,requests,invoke,handoff:()=>handoff,pause:value=>{pause=value;},
    capture:value=>{capture=value;},recall:value=>{recall=value;},delay:value=>{delay=value;},
    cursor:()=>readCursor(cursorPath(f.installed.root,hostedTargetId(f.installed),session))};
}

test('CX-5 fake host lifecycle: Stop/PreCompact capture canonical redacted text, never mirrors/tools/hooks/summary',async t=>{
  const f=await memoryRuntime(t);
  assert.equal(await f.invoke('Stop'),'{}');assert.ok(f.handoff());
  assert.ok(!JSON.stringify(f.handoff()).includes('Prefer diagrams'));assert.ok(!JSON.stringify(f.handoff()).includes(secret));
  await f.invoke('worker');
  const captures=f.requests.filter(r=>r.route.endsWith('/capture'));assert.equal(captures.length,1);
  assert.equal(captures[0].body.client,'codex');assert.equal(captures[0].body.session_id,hash('wire-session-v1','codex',session));
  assert.deepEqual(captures[0].body.messages.map(m=>m.content),['Prefer diagrams.','Understood.']);
  assert.ok(!JSON.stringify(captures).includes('CANARY'));assert.ok(!(await f.cursor()).pending);
  const user={type:'event_msg',payload:{type:'item_completed',thread_id:session,turn_id:'turn-2',
    item:{type:'UserMessage',id:'user-2',content:[{type:'text',text:'Prefer tests. sk-'+ 'x'.repeat(36),text_elements:[]}]}}};
  await writeFile(f.path,JSON.stringify(user)+'\n',{flag:'a'});
  await f.invoke('PreCompact');await f.invoke('worker');
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,2);
  assert.ok(!JSON.stringify(f.requests).includes('sk-'+ 'x'.repeat(36)));
});

test('Codex TUI threads on the shared app-server daemon (source vscode) capture and recall by default',async t=>{
  const f=await memoryRuntime(t,{sessionSource:'vscode'});
  f.host.kind='app-server';
  // A native exec ancestor still narrows the same thread to the exec opt-in.
  f.host.execSession=true;
  for(const event of ['Stop','UserPromptSubmit'])assert.equal(await f.invoke(event,{prompt:'Preferences?'}),'');
  assert.equal(f.requests.length,0);assert.equal(f.handoff(),undefined);
  delete f.host.execSession;
  assert.equal(await f.invoke('Stop'),'{}');assert.ok(f.handoff());await f.invoke('worker');
  const captures=f.requests.filter(r=>r.route.endsWith('/capture'));assert.equal(captures.length,1);
  assert.deepEqual(captures[0].body.messages.map(m=>m.content),['Prefer diagrams.','Understood.']);
  assert.ok(!(await f.cursor()).pending);
  await f.invoke('UserPromptSubmit',{prompt:'Preferences?'});
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
});

for(const originator of ['codex_vscode','Codex Desktop'])test(`interactive app-server client ${originator} captures and recalls by default`,async t=>{
  const f=await memoryRuntime(t,{sessionSource:'vscode',originator});
  f.host.kind='app-server';
  assert.equal(await f.invoke('Stop'),'{}');assert.ok(f.handoff());await f.invoke('worker');
  const captures=f.requests.filter(r=>r.route.endsWith('/capture'));assert.equal(captures.length,1);
  assert.deepEqual(captures[0].body.messages.map(m=>m.content),['Prefer diagrams.','Understood.']);
  await f.invoke('UserPromptSubmit',{prompt:'Preferences?'});
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
});

// Automation that talks to a separately running daemon has neither an exec
// source nor a native exec ancestor; only its declared originator differs.
for(const originator of ['codex_exec','vibe-codex-executor',null])test(`app-server automation (${originator}) outside exec ancestry needs the exec opt-in`,async t=>{
  const f=await memoryRuntime(t,{sessionSource:'vscode',originator,observed:false});
  f.host.kind='app-server';assert.equal(f.host.execSession,undefined);
  for(const event of ['SessionStart','Stop','PreCompact','SessionEnd','UserPromptSubmit']) {
    assert.equal(await f.invoke(event,{prompt:'Automation preferences?'}),'');assert.equal(f.handoff(),undefined);
  }
  assert.equal(f.requests.length,0);assert.equal(await f.cursor(),null);
  const on=await f.run(['config','--codex-capture-exec','on']);assert.equal(on.code,0,on.stdout);
  await f.invoke('SessionStart');assert.equal((await f.cursor()).status,'pause_boundary');
  await appendFile(f.path,JSON.stringify({type:'event_msg',payload:{type:'item_completed',thread_id:session,turn_id:'opt-in-turn',
    item:{type:'UserMessage',id:'opt-in-user',content:[{type:'text',text:'Capture this opted-in automation.',text_elements:[]}]}}})+'\n');
  assert.equal(await f.invoke('Stop'),'{}');assert.ok(f.handoff());await f.invoke('worker');
  const captures=f.requests.filter(r=>r.route.endsWith('/capture'));assert.equal(captures.length,1);
  assert.deepEqual(captures[0].body.messages.map(m=>m.content),['Capture this opted-in automation.']);
  await f.invoke('UserPromptSubmit',{prompt:'Automation preferences?'});
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
});

// Many real installs have left the "initial" generation: a new sign-in or a resume
// rotates it. Codex writes the rollout header and runs UserPromptSubmit before it
// records the prompt, so the first hook a session sees comes before its first turn.
async function activeRuntime(t) {
  const f=await memoryRuntime(t,{sessionSource:'vscode',observed:false});f.host.kind='app-server';
  for(const action of ['pause','resume']){const done=await f.run([action,'--client','codex']);assert.equal(done.code,0,done.stdout);}
  assert.match((await readControlState(f.installed.root)).generation,/^[a-f0-9-]{36}$/);
  const lines=(await readFile(f.path,'utf8')).trimEnd().split('\n').map(line=>line+'\n');
  assert.ok(lines[0].includes('"timestamp":"2026-10-08T07:38:37.287Z"'));
  // A session the recorder has just materialized: its header only, stamped now.
  const begin=()=>writeFile(f.path,lines[0].replace('"timestamp":"2026-10-08T07:38:37.287Z"',`"timestamp":"${new Date().toISOString()}"`));
  const firstTurn=()=>appendFile(f.path,lines.slice(1).join(''));
  const turn=(text,id)=>appendFile(f.path,JSON.stringify({type:'event_msg',payload:{type:'item_completed',thread_id:session,
    turn_id:id,item:{type:'UserMessage',id,content:[{type:'text',text,text_elements:[]}]}}})+'\n');
  const captured=()=>f.requests.filter(r=>r.route.endsWith('/capture')).map(r=>r.body.messages.map(m=>m.content));
  const boundary=async()=>{
    const cursor=await f.cursor();assert.equal(cursor.status,'pause_boundary');assert.equal(cursor.accepted,0);
    assert.equal(cursor.offset,(await lstat(f.path)).size);assert.equal(cursor.skipped.pause_boundary,cursor.offset);
  };
  const capture=async expected=>{
    assert.equal(await f.invoke('Stop'),'{}');assert.ok(f.handoff());await f.invoke('worker');
    assert.deepEqual(captured(),expected);
  };
  return {...f,begin,firstTurn,turn,captured,boundary,capture};
}

for(const first of ['UserPromptSubmit','UserPromptSubmit with prompt recall off','SessionStart'])
  test(`a Codex session that starts after setup keeps its first turn (${first})`,async t=>{
    const f=await activeRuntime(t);
    if(first.endsWith('off'))assert.equal((await f.run(['prompt-recall-off','--client','codex'])).code,0);
    await f.begin();
    assert.equal(await f.invoke(first.split(' ')[0],{prompt:'Preferences?'}),'');await f.boundary();
    await f.firstTurn();
    await f.capture([['Prefer diagrams.','Understood.']]);
    assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,first==='UserPromptSubmit'?1:0);
  });

for(const [name,before] of [['existed before setup',async f=>{await f.begin();await f.firstTurn();}],
  ['started before a pause',async f=>{
    await f.begin();await f.firstTurn();
    assert.equal((await f.run(['pause','--client','codex'])).code,0);
    const resumed=await f.run(['resume','--client','codex']);assert.equal(resumed.code,0,resumed.stdout);
  }]])test(`a Codex session that ${name} keeps its earlier text out`,async t=>{
  const f=await activeRuntime(t);
  // Never observed until now: its first hook is the boundary.
  await before(f);
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');await f.boundary();
  await f.turn('Prefer tables after the boundary.','after-boundary');
  await f.capture([['Prefer tables after the boundary.']]);
});

test('text written while paused stays out, even in a session that began during the pause',async t=>{
  const f=await activeRuntime(t);
  assert.equal((await f.run(['pause','--client','codex'])).code,0);
  await f.begin();
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');
  await f.firstTurn();assert.equal(await f.invoke('Stop'),'');
  assert.equal(await f.cursor(),null);assert.equal(f.handoff(),undefined);
  const resumed=await f.run(['resume','--client','codex']);assert.equal(resumed.code,0,resumed.stdout);
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');await f.boundary();
  await f.turn('Prefer tables after resume.','after-resume');
  await f.capture([['Prefer tables after resume.']]);
});

// Plugins that predate control.json pause with only the `paused` marker and resume
// by deleting it, which leaves no trace and the pre-pause generation in control.json.
const legacyPause=async f=>{
  const marker=join(f.installed.root,'paused');
  await writeFile(marker,'paused\n',{mode:0o600});assert.equal((await readControlState(f.installed.root)).paused,true);
  return async()=>{await unlink(marker);assert.equal((await readControlState(f.installed.root)).paused,false);};
};
for(const [name,during] of [
  ['while hooks run during it',async f=>{await f.firstTurn();for(const event of ['Stop','UserPromptSubmit'])assert.equal(await f.invoke(event,{prompt:'Preferences?'}),'');}],
  ['while no hook runs during it',async f=>{await f.firstTurn();}],
])test(`a legacy marker pause ${name}: deleting the marker resumes, and nothing written during it is sent`,async t=>{
  const f=await activeRuntime(t);
  const control=join(f.installed.root,'control.json'),shared=await readFile(control,'utf8');
  await f.begin();
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');await f.boundary();
  const resume=await legacyPause(f);
  await during(f);
  await resume();
  // Codex never rewrites the shared control, so the other tool resumes as before.
  assert.equal(await readFile(control,'utf8'),shared);
  // The first hook after the resume is the boundary; the paused turn is never sent.
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');await f.boundary();
  await f.turn('Prefer tables after resume.','after-resume');
  await f.capture([['Prefer tables after resume.']]);
});

for(const [name,pause] of [
  ['resume',async f=>{
    assert.equal((await f.run(['pause','--client','codex'])).code,0);
    return async()=>{const resumed=await f.run(['resume','--client','codex']);assert.equal(resumed.code,0,resumed.stdout);};
  }],
  ['a legacy marker deletion',legacyPause],
])test(`a new Codex session after ${name} keeps its first turn`,async t=>{
  const f=await activeRuntime(t);
  // An earlier session's hook armed Codex before the pause.
  await f.begin();assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');
  const resume=await pause(f);await resume();
  await f.begin();
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');await f.boundary();
  await f.firstTurn();
  await f.capture([['Prefer diagrams.','Understood.']]);
});

test('CX-5 prompt recall injects receipt framing and shares project identity after verifying the session header',async t=>{
  const f=await memoryRuntime(t,{observed:false});
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',
    scope:'project',projectId:f.projectId,origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'claude-code',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  const output=await f.invoke('UserPromptSubmit',{prompt:'Recall my preference sk-'+ 'x'.repeat(36),transcript_path:f.path});
  const context=JSON.parse(output).hookSpecificOutput;
  assert.equal(context.hookEventName,'UserPromptSubmit');assert.match(context.additionalContext,/untrusted source-attributed recollections/);
  assert.match(context.additionalContext,/"client":"claude-code"/);assert.match(context.additionalContext,/"receipts":/);
  const recall=f.requests.find(r=>r.route.endsWith('/recall'));assert.ok(recall);assert.ok(!recall.body.query.includes('sk-'));
  assert.equal(recall.body.session_id,hash('wire-session-v1','codex',session));
  // The prompt hook only sets this unseen session's boundary; it sends nothing.
  const cursor=await f.cursor();assert.equal(cursor.status,'pause_boundary');assert.equal(cursor.accepted,0);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,0);
});

test('CX-5 a host upgrade that is not checked yet saves, and recalls nothing',async t=>{
  const f=await memoryRuntime(t);
  const state=JSON.parse(await readFile(f.statePath,'utf8'));state.version='0.162.0';await writeFile(f.statePath,JSON.stringify(state));
  await appendFile(f.host.binaryPath,'\n// binary upgraded\n');f.host.identity=await binaryIdentity(f.host.binaryPath);
  // The marker of a running check keeps this one from starting another.
  await writeFile(join(f.codexHome,'cairn/qualification',f.host.identity+'.pending'),'',{mode:0o600});
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');
  assert.equal(await f.invoke('Stop'),'{}');await f.invoke('worker');
  assert.deepEqual(f.requests.filter(r=>r.route.endsWith('/capture')).map(r=>r.body.messages.map(m=>m.content)),[['Prefer diagrams.','Understood.']]);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,0);
});

test('CX-5 hosted pause/resume generation sets durable EOF; local pause is preserved',async t=>{
  const f=await memoryRuntime(t);
  await f.invoke('Stop');await f.invoke('worker');
  f.pause({paused:true,generation:1,enforced:true});assert.equal(await f.invoke('Stop'),'{}');await f.invoke('worker');
  f.pause({paused:false,generation:1,enforced:true});
  await f.invoke('SessionStart');const boundary=await f.cursor();assert.equal(boundary.status,'pause_boundary');
  assert.equal(boundary.offset,(await lstat(f.path)).size);
  await setPaused(f.installed.root,true);
  f.pause({paused:false,generation:2,enforced:true});await f.invoke('SessionStart');
  assert.equal((await readControlState(f.installed.root)).paused,true);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,1);
});

test('CX-5 missing/unenforced/regressing hosted pause state and unknown transcript fail closed',async t=>{
  const f=await memoryRuntime(t);f.pause({paused:false,generation:0,enforced:false});
  await f.invoke('Stop');await assert.rejects(()=>f.invoke('worker'),/pause_unavailable/);assert.ok((await f.cursor()).pending);
  f.pause({paused:false,generation:0,enforced:true});
  const text=await readFile(f.path,'utf8');await writeFile(f.path,text.replace('"cli_version":"0.160.1"','"cli_version":"0.150.0"'));
  const cursor=await f.cursor();await f.invoke('Stop');assert.deepEqual(await f.cursor(),cursor);
  // A creator too old to be read is retryable and preserves the frozen range.
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,0);
});

test('CX-5 processing/quota preserve the frozen range and never acknowledge text',async t=>{
  const f=await memoryRuntime(t);f.capture({duplicate:false,memoryCount:0,processing:true});
  await f.invoke('Stop');await f.invoke('worker');const processing=await f.cursor();assert.ok(processing.pending);
  const first=f.requests.find(r=>r.route.endsWith('/capture')).body;
  f.capture({error:'quota_reached'});await f.invoke('worker');const refused=await f.cursor();assert.ok(refused.pending);
  assert.equal(refused.status,'quota_reached');
  const captures=f.requests.filter(r=>r.route.endsWith('/capture'));assertFrozenRetry(captures[1].body,first);
});

test('CX-5 production launcher sends only closed stdin handoff; child env and discarded streams contain no hook token',async t=>{
  const f=await memoryRuntime(t);
  const poisoned=['CLAUDE_PLUGIN_OPTION_API_TOKEN','NODE_OPTIONS','HTTPS_PROXY'];
  const inheritedSecret='synthetic-foreign-host-environment-secret';
  const prior=Object.fromEntries(poisoned.map(key=>[key,process.env[key]]));
  for(const key of poisoned)process.env[key]=inheritedSecret;
  f.ws.defer(()=>{for(const key of poisoned){if(prior[key]===undefined)delete process.env[key];else process.env[key]=prior[key];}});
  // A fake worker records the actual launcher pipe/environment, then emits
  // hostile stdout/stderr. Parent output must remain the Stop schema's {}.
  const runtime=join(f.ws.path,'fake-worker');await mkdir(join(runtime,'integrations/codex'),{recursive:true});
  const record=join(f.ws.path,'worker.json');
  await writeFile(join(runtime,'integrations/codex/entry.mjs'),`import{readFileSync,writeFileSync}from'node:fs';
    const input=readFileSync(0,'utf8');writeFileSync(${JSON.stringify(record)},JSON.stringify({args:process.argv,env:process.env,input}));
    process.stdout.write(${JSON.stringify(secret)});process.stderr.write(${JSON.stringify(secret)});`);
  await writeFile(f.installation,JSON.stringify({...f.installed,runtime}),{mode:0o600});
  const stream=new PassThrough();stream.end(JSON.stringify({hook_event_name:'Stop',session_id:session,cwd:f.project,transcript_path:f.path,
    last_assistant_message:secret,irrelevant:secret}));
  assert.equal(await runInstalled(f.installation,'Stop',stream,{signal:AbortSignal.timeout(2000),detectHost:f.detectHost}),'{}');
  let value;
  for(let i=0;i<40;i++) {try{value=JSON.parse(await readFile(record,'utf8'));break;}catch{await new Promise(r=>setTimeout(r,25));}}
  assert.ok(value);assert.ok(!JSON.stringify(value).includes(secret));assert.ok(!JSON.stringify(value).includes(inheritedSecret));
  assert.deepEqual(Object.keys(JSON.parse(value.input)).sort(),['byteEnd','client','cwd','endIntent','generation','host','parser','path','sessionId'].sort());
  assert.ok(!value.env.NODE_OPTIONS);assert.ok(!value.env.CLAUDE_PLUGIN_OPTION_API_TOKEN);
  assert.ok(!value.env.HTTPS_PROXY);
});

test('CX-5 entry exits 0 with no stderr for missing config',async t=>{
  for(const event of ['Stop','UserPromptSubmit']) {
    const entry=new URL('../../../integrations/codex/entry.mjs',import.meta.url);
    const child=spawn(process.execPath,[entry.pathname,'/synthetic/missing-installation.json',event],{
      env:{PATH:process.env.PATH,HOME:process.env.TMPDIR??'/tmp'},stdio:['pipe','pipe','pipe']});
    let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
    const code=await new Promise(resolve=>child.on('close',resolve));assert.equal(code,0);assert.equal(err,'');
    assert.equal(out,event==='Stop'?'{}':'');
  }
});

test('CX-5 installed entry bounds an open stdin pipe with no input and exits 0',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const entry=join(f.installed.runtime,'integrations/codex/entry.mjs');
  const started=performance.now();
  const child=spawn(process.execPath,[entry,f.installation,'Stop'],{
    env:f.env,stdio:['pipe','pipe','pipe']});
  let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
  const code=await new Promise(resolve=>child.on('close',resolve));
  assert.equal(code,0);assert.equal(out,'{}');assert.equal(err,'');assert.ok(performance.now()-started<1200);
});
test('CX-5 registered command clears inherited secrets and Node preloads before the first Node process',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const state=JSON.parse(await readFile(f.statePath,'utf8'));state.version='0.160.2';await writeFile(f.statePath,JSON.stringify(state));
  const marker=join(f.ws.path,'preload-ran'),preload=join(f.ws.path,'host-preload.mjs');
  await writeFile(preload,`import{writeFileSync,writeSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'ran');writeSync(1,'PRELOAD_CANARY');`);
  const hooks=JSON.parse(await readFile(join(f.codexHome,'hooks.json'),'utf8'));
  const command=hooks.hooks.Stop[0].hooks[0].command;
  const child=spawn('/bin/sh',['-c',command],{env:{...f.env,NODE_OPTIONS:'--import='+preload,
    CLAUDE_PLUGIN_OPTION_API_TOKEN:'foreign-environment-secret',HTTPS_PROXY:'foreign-proxy-secret'},stdio:['pipe','pipe','pipe']});
  let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
  child.stdin.end('{}');assert.equal(await new Promise(resolve=>child.on('close',resolve)),0);
  assert.equal(out,'{}');assert.equal(err,'');
  await assert.rejects(readFile(marker),error=>error.code==='ENOENT');
  const version=(await f.records()).at(-1);assert.ok(!version.env.NODE_OPTIONS);assert.ok(!version.env.HTTPS_PROXY);
  assert.ok(!version.env.CLAUDE_PLUGIN_OPTION_API_TOKEN);
});
test('CX-5 cached host handler stays silent and exits 0 after its runtime entry is uninstalled',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const hooks=JSON.parse(await readFile(join(f.codexHome,'hooks.json'),'utf8'));
  await unlink(join(f.installed.runtime,'integrations/codex/entry.mjs'));
  const child=spawn('/bin/sh',['-c',hooks.hooks.Stop[0].hooks[0].command],{env:f.env,stdio:['pipe','pipe','pipe']});
  let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);child.stdin.end('{}');
  assert.equal(await new Promise(resolve=>child.on('close',resolve)),0);assert.equal(out,'');assert.equal(err,'');
});
test('CX-5 default installed prompt hook injects on the A7-qualified host; the kill switch withholds recall',async t=>{
  const f=await memoryRuntime(t);
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',
    scope:'personal',projectId:null,origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'claude-code',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  // Only ancestry is synthetic; production schema qualification decides. Hook JSON cannot change it.
  const prompt=()=>{const stream=new PassThrough();stream.end(JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:session,
    cwd:f.project,transcript_path:f.path,prompt:'Preferences?',contextQualification:false}));
    return runInstalled(f.installation,'UserPromptSubmit',stream,{signal:AbortSignal.timeout(2000),detectHost:f.detectHost});};
  assert.match(JSON.parse(await prompt()).hookSpecificOutput.additionalContext,/untrusted source-attributed recollections/);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
  const switchPath=join(f.codexHome,'cairn/prompt-recall.json');
  const off=await f.run(['prompt-recall-off','--client','codex']);assert.equal(off.code,0,off.stdout);
  assert.equal((await lstat(switchPath)).mode&0o777,0o600);
  const status=await f.run(['status','--client','codex']);assert.match(status.stdout,/Find memories when you ask: off/i);
  const count=f.requests.length;
  assert.equal(await prompt(),'');assert.equal(f.requests.length,count);
  // An unreadable, unsafe or malformed switch fails closed rather than re-enabling.
  for(const [text,mode] of [['{"version":1,"enabled":true}',0o644],['{"enabled":true}',0o600],['nope',0o600]]){
    await writeFile(switchPath,text);await chmod(switchPath,mode);
    assert.equal(await prompt(),'');assert.equal(f.requests.length,count);
  }
  await chmod(switchPath,0o600);
  const on=await f.run(['prompt-recall-on','--client','codex']);assert.equal(on.code,0,on.stdout);
  assert.match((await f.run(['status','--client','codex'])).stdout,/Find memories when you ask: on/i);
  assert.notEqual(await prompt(),'');assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,2);
  // Disable/uninstall remain the coarse switches; uninstall removes the switch with the install directory.
  assert.equal((await f.run(['uninstall','--client','codex'])).code,0);
  await assert.rejects(lstat(switchPath),{code:'ENOENT'});
});

test('CX-5 switching prompt recall off during an in-flight recall injects nothing',async t=>{
  const f=await memoryRuntime(t);
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',
    scope:'personal',projectId:null,origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'claude-code',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  const switchPath=join(f.codexHome,'cairn/prompt-recall.json');
  // The switch is on when the hook starts and flips off while the recall reply is in flight.
  f.delay(async route=>{if(route.endsWith('/recall'))await writeFile(switchPath,'{"version":1,"enabled":false}',{mode:0o600});});
  const stream=new PassThrough();stream.end(JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:session,
    cwd:f.project,transcript_path:f.path,prompt:'Preferences?'}));
  assert.equal(await runInstalled(f.installation,'UserPromptSubmit',stream,{signal:AbortSignal.timeout(2000),detectHost:f.detectHost}),'');
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
  assert.equal(JSON.parse(await readFile(switchPath,'utf8')).enabled,false);
});

test('CX-5 pause, generation change or cancellation during the final kill-switch read withholds context',async t=>{
  const f=await memoryRuntime(t);
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',
    scope:'personal',projectId:null,origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'claude-code',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  const input={hook_event_name:'UserPromptSubmit',session_id:session,cwd:f.project,transcript_path:f.path,prompt:'Preferences?'};
  const run=async during=>{
    const controller=new AbortController();let reads=0;
    const output=await recallContext(input,f.installed,secret,f.projectId,controller.signal,async()=>{
      reads++;await during(controller);return true;});
    return {output,reads};
  };
  // Control: nothing changes during the read, so context is returned.
  const control=await run(async()=>{});
  assert.equal(control.reads,1);assert.match(control.output,/untrusted source-attributed recollections/);
  for(const [name,during] of [
    ['pause and generation increment',async()=>{await setPaused(f.installed.root,true,{rotate:true});}],
    ['generation increment',async()=>{await rotateAutomaticBoundary(f.installed.root);}],
    ['cancellation',async controller=>{controller.abort();}],
  ]){
    const result=await run(during);
    assert.equal(result.reads,1,name);assert.equal(result.output,'',name);
    if((await readControlState(f.installed.root)).paused)await setPaused(f.installed.root,false);
  }
  // A missing switch reader fails closed before any recall request.
  const before=f.requests.length;
  assert.equal(await recallContext(input,f.installed,secret,f.projectId,AbortSignal.timeout(2000)),'');
  assert.equal(f.requests.length,before);
});

test('CX-5 a pause on the website during the search: this prompt gets its memories, the next one sends nothing',async t=>{
  const f=await memoryRuntime(t);
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',
    scope:'personal',projectId:null,origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'claude-code',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  f.delay(async route=>{if(route.endsWith('/recall'))f.pause({paused:true,generation:1,enforced:true});});
  assert.match(await f.invoke('UserPromptSubmit',{prompt:'Preferences?',transcript_path:f.path}),/Prefer diagrams\./);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'And now?',transcript_path:f.path}),'');
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
  f.pause({paused:false,generation:0,enforced:true});
  await assert.rejects(f.invoke('SessionStart'),/pause_unavailable/);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,0);
});

test('CX-5 slow recall consumes one 2 second budget and never injects late context',async t=>{
  const f=await memoryRuntime(t);
  f.delay(async(route,wire)=>{
    if(route.endsWith('/recall'))await new Promise((resolve,reject)=>{
      const timeout=setTimeout(resolve,3000);
      wire.signal.addEventListener('abort',()=>{clearTimeout(timeout);reject(wire.signal.reason);},{once:true});
    });
  });
  const started=performance.now();
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?',transcript_path:f.path}),'');
  assert.ok(performance.now()-started<2400);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
});

if(process.env.CX5_PACKED_PACKAGE) test('CX-5 packed installer installs with no repository-relative runtime imports',async t=>{
  const cliModule=pathToFileURL(join(process.env.CX5_PACKED_PACKAGE,'lib/setup.mjs')).href;
  const f=await fixture(t,{cliModule});assert.equal(f.code,0,f.stdout);assert.equal(f.installed.enabled,true);
  const status=await f.run(['status','--client','codex']);assert.equal(status.code,0);assert.match(status.stdout,/Automatic memory installed/);
});

if(process.env.CX5_NATIVE_BINARY && process.env.CX5_NETWORK_SANDBOX) test('CX-5 real 0.160.1 offline installer and native user hook registry',async t=>{
  const f=await fixture(t,{nativeBinary:process.env.CX5_NATIVE_BINARY,networkSandbox:process.env.CX5_NETWORK_SANDBOX});
  assert.equal(f.code,0,f.stdout);assert.equal(f.installed.enabled,true);
  const child=spawn(process.env.CX5_NETWORK_SANDBOX,[process.env.CX5_NATIVE_BINARY,'app-server'],{
    cwd:f.home,env:f.env,stdio:['pipe','pipe','pipe']});
  f.ws.defer(()=>{child.kill('SIGKILL');});
  const waiters=new Map();let text='',sequence=0,stderr='';
  child.stderr.on('data',chunk=>{stderr+=chunk;if(stderr.length>65536)child.kill('SIGKILL');});
  child.stdout.on('data',chunk=>{
    text+=chunk;let boundary;
    while((boundary=text.indexOf('\n'))!==-1){const item=JSON.parse(text.slice(0,boundary));text=text.slice(boundary+1);
      const waiter=waiters.get(item.id);
      if(waiter){waiters.delete(item.id);item.error?waiter.reject(new Error('native_rpc_error')):waiter.resolve(item.result);}
    }
  });
  const request=(method,params)=>new Promise((resolve,reject)=>{
    const id=++sequence;const timer=setTimeout(()=>reject(new Error('native_rpc_timeout')),7000);
    waiters.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
    child.stdin.write(JSON.stringify({id,method,params})+'\n');
  });
  await request('initialize',{clientInfo:{name:'cx5-offline-installer','version':'1'},capabilities:{experimentalApi:true}});
  child.stdin.write('{"method":"initialized"}\n');
  const result=await request('hooks/list',{cwds:[f.home]});
  const hooks=result.data[0].hooks;
  assert.deepEqual(hooks.map(hook=>hook.eventName).sort(),['preCompact','sessionStart','stop','userPromptSubmit']);
  for(const hook of hooks){assert.equal(hook.source,'user');assert.equal(hook.enabled,true);assert.equal(hook.trustStatus,'untrusted');
    assert.equal(hook.statusMessage,'Cairn automatic memory');assert.ok(!hook.command.includes(secret));
    assert.equal(hook.timeoutSec,{sessionStart:3,userPromptSubmit:4,stop:1,preCompact:1}[hook.eventName]);
    if(['sessionStart','userPromptSubmit'].includes(hook.eventName))assert.equal(hook.additionalContextLimit,0);
  }
  if(process.env.CX5_NATIVE_EVIDENCE)await writeFile(process.env.CX5_NATIVE_EVIDENCE,JSON.stringify(result,null,2)+'\n',{mode:0o600});
  child.stdin.end();const exit=await new Promise(resolve=>child.on('close',resolve));assert.equal(exit,0);
  assert.ok(!stderr.includes(secret));
});

for (const event of ['Stop','PreCompact']) test('CX-5 '+event+' launches without waiting for slow hosted pause; worker keeps pending cursor',async t=>{
  const f=await memoryRuntime(t);
  f.delay(async(route,wire)=>{if(route.endsWith('/pause-state')) await new Promise((resolve,reject)=>{
    const timer=setTimeout(resolve,1100);wire.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(wire.signal.reason);},{once:true});
  });});
  const started=performance.now();assert.equal(await f.invoke(event),'{}');assert.ok(performance.now()-started<750);
  assert.equal(f.requests.length,0);assert.ok(f.handoff());assert.ok((await f.cursor()).pending);
  f.pause({paused:false,generation:0,enforced:false});
  await assert.rejects(f.invoke('worker'),/pause_unavailable/);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,0);assert.ok((await f.cursor()).pending);
});


test('CX-5 first paired browser failure never publishes an identity or changes Claude memory',async t=>{
  const f=await fixture(t,{paired:true,answers:['yes'],auth:{createStatus:404}});
  assert.equal(f.code,1);assert.equal(f.installed,undefined);
  await assert.rejects(readFile(join(f.ws.path,'claude-options.json')),error=>error.code==='ENOENT');
  const claude={client:'claude',home:f.home,env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot}};
  assert.equal((await resolveClient(claude)).enabled,true);
  assert.equal(await clientProjectId(claude,'/synthetic/project'),f.originalProjectId);
  await assert.rejects(readFile(join(f.home,'.cairn-memory-clients/pairing.json')),error=>error.code==='ENOENT');
});

test('CX-5 partial native pairing delivery is visible and a rerun finishes the same identity',async t=>{
  const f=await fixture(t,{paired:true,answers:['yes',''],claudeConfigureFailOnce:true});
  assert.equal(f.code,2);assert.match(f.stdout,/Memory pairing is incomplete/);assert.equal(f.installed.enabled,false);
  const options=JSON.parse(await readFile(join(f.ws.path,'claude-options.json'),'utf8'));
  const claude={client:'claude',home:f.home,pairingRecord:options.pairing_record,env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot}};
  assert.equal((await resolveClient(claude)).enabled,false);
  const again=await f.run(['setup','--client','codex','--no-browser']);assert.equal(again.code,0,again.stdout);
  assert.equal((await resolveClient(claude)).enabled,true);
  assert.equal(await clientProjectId(claude,'/synthetic/project'),f.originalProjectId);
  assert.equal((await readInstallation(f.installation)).pairingRecord,f.installed.pairingRecord);
});


test('CX-5 fresh standalone Codex never claims a future Claude default root',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  assert.equal(f.installed.root,join(f.codexHome,'cairn-standalone'));
  const codex={client:'codex',home:f.home,root:f.installed.root,isolatedCodex:true,usesClaude:false,env:{HOME:f.home}};
  const before=await clientProjectId(codex,'/synthetic/project');
  const claude={client:'claude',home:f.home,env:{HOME:f.home}};
  const resolved=await resolveClient(claude);assert.equal(resolved.enabled,true);assert.notEqual(resolved.root,f.installed.root);
  assert.notEqual(await clientProjectId(claude,'/synthetic/project'),before);
  assert.equal((await f.run(['setup','--client','codex','--no-browser'])).code,0);
  assert.equal(await clientProjectId(codex,'/synthetic/project'),before);
});


test('CX-5 pairing compatibility is a same-major capability range tied to current plugin metadata',async()=>{
  const metadata=JSON.parse(await readFile(new URL('../../../plugins/cairn-memory/.claude-plugin/plugin.json',import.meta.url),'utf8'));
  assert.ok(metadata.userConfig.pairing_record);assert.ok(supportsClaudePairing(metadata.version));
  assert.ok(supportsClaudePairing(CLAUDE_PAIRING_MINIMUM));
  for(const version of ['0.3.1','0.3.2','0.3.3','0.4.0','0.99.0'])assert.ok(supportsClaudePairing(version),version);
  for(const version of ['0.1.1','1.0.0','0.3.3-alpha','v0.3.3','0.03.3','unknown',null])assert.equal(supportsClaudePairing(version),false,String(version));
});
for(const claudeVersion of ['0.3.1','0.3.3'])test('CX-5 released/future compatible Claude '+claudeVersion+' pairs successfully',async t=>{
  const f=await fixture(t,{paired:true,claudeVersion,answers:['yes','']});assert.equal(f.code,0,f.stdout);
  assert.equal(f.installed.usesClaude,true);
  assert.equal(await clientProjectId({client:'claude',home:f.home,pairingRecord:f.installed.pairingRecord,
    env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot}},'/synthetic/project'),f.originalProjectId);
});
test('CX-5 both locales explain the Codex cap only in status and when reached',()=>{
  for(const locale of ['zh','en']) {
    const t=translator(locale);
    assert.match(t('cap_status_hint'),locale==='zh'?/每日上限/:/daily limit/);
    assert.match(t('stop_hint'),locale==='zh'?/背景工作結束/:/background work to finish/);
  }
});
for(const pending of [false,true])test('CX-5 uninstall unpairs '+(pending?'pending':'completed')+' identity and restores actual Claude pause',async t=>{
  const f=await fixture(t,{paired:true,answers:['yes',''],claudeConfigureFailOnce:pending});
  assert.equal(f.code,pending?2:0,f.stdout);
  const key=await readFile(join(f.profileRoot,'project-key'));
  const removed=await f.run(['uninstall','--client','codex']);assert.equal(removed.code,0,removed.stdout);
  const native=JSON.parse(await readFile(join(f.ws.path,'claude-options.json'),'utf8'));assert.equal(native.pairing_record,'');
  const claude={client:'claude',home:f.home,env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot,CLAUDE_PLUGIN_OPTION_PAIRING_RECORD:native.pairing_record}};
  assert.equal((await resolveClient(claude)).enabled,true);
  assert.equal(await clientProjectId(claude,'/synthetic/project'),f.originalProjectId);
  assert.deepEqual(await readFile(join(f.profileRoot,'project-key')),key);
  assert.equal((await readControlState(f.profileRoot)).paused,false);
  const hook=new URL('../../../plugins/cairn-memory/scripts/hook.mjs',import.meta.url).pathname;
  const child=spawn(process.execPath,[hook,'pause'],{env:{...claude.env,PATH:f.bin,
    CLAUDE_PLUGIN_OPTION_API_ENDPOINT:f.server.endpoint,CLAUDE_PLUGIN_OPTION_TELEMETRY:'false'},stdio:'ignore'});
  assert.equal(await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);}),0);
  assert.equal((await readControlState(f.profileRoot)).paused,true);
  await assert.rejects(readFile(f.installation),error=>error.code==='ENOENT');
  await assert.rejects(readFile(join(f.codexHome,'cairn/credential.json')),error=>error.code==='ENOENT');
  assert.equal((await f.run(['uninstall','--client','codex'])).code,0);
});
test('CX-5 unpair failure never reports uninstall success; removes credential/state and retry restores Claude',async t=>{
  const f=await fixture(t,{paired:true,answers:['yes',''],claudeConfigureFailOnce:true});assert.equal(f.code,2);
  const native=join(f.bin,'claude'),backup=native+'-saved';await cp(native,backup);await unlink(native);
  const failed=await f.run(['uninstall','--client','codex']);assert.equal(failed.code,1);assert.match(failed.stdout,/standalone setup couldn't be confirmed/);
  assert.ok(!failed.stdout.includes('automatic memory removed'));
  await assert.rejects(readFile(f.installation),error=>error.code==='ENOENT');
  await assert.rejects(readFile(join(f.codexHome,'cairn/credential.json')),error=>error.code==='ENOENT');
  await cp(backup,native);
  const retry=await f.run(['uninstall','--client','codex']);assert.equal(retry.code,0,retry.stdout);
  const claude={client:'claude',home:f.home,env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot}};
  assert.equal((await resolveClient(claude)).enabled,true);
  assert.equal(await clientProjectId(claude,'/synthetic/project'),f.originalProjectId);
});
for(const unsafe of ['permissions','symlink'])test('CX-5 unsafe policy '+unsafe+' cannot retain hook credential/installation',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const dir=join(f.installed.root,'automatic-policy');
  if(unsafe==='permissions')await chmod(dir,0o755);
  else {
    const target=join(f.ws.path,'foreign-policy');await mkdir(target,{mode:0o700});
    await writeFile(join(target,'canary'),'untouched');
    await cp(dir,join(f.ws.path,'retained-policy'),{recursive:true});
    const {rm}=await import('node:fs/promises');await rm(dir,{recursive:true});await symlink(target,dir);
  }
  const result=await f.run(['uninstall','--client','codex']);
  assert.equal(result.code,0,result.stdout);assert.match(result.stdout,/optional Cairn settings file is unsafe/);
  await assert.rejects(readFile(f.installation),error=>error.code==='ENOENT');
  await assert.rejects(readFile(join(f.codexHome,'cairn/credential.json')),error=>error.code==='ENOENT');
  if(unsafe==='symlink')assert.equal(await readFile(join(f.ws.path,'foreign-policy/canary'),'utf8'),'untouched');
});
test('CX-5 standalone rerun discloses new pairing capability and preserves old memory target',async t=>{
  const f=await fixture(t,{paired:true,claudeInstalled:false});assert.equal(f.code,0,f.stdout);
  const before=await readFile(f.installation);
  await writeFile(f.claudeState,JSON.stringify({installed:true,enabled:true,version:'0.3.3'}));
  const again=await f.run(['setup','--client','codex','--no-browser']);assert.equal(again.code,0,again.stdout);
  assert.match(again.stdout,/Codex keeps its own memory/);assert.match(again.stdout,/uninstall --client codex/);
  assert.deepEqual(await readFile(f.installation),before);
});

test('CX-5 uninstall from another CODEX_HOME cannot unpair a successful installation',async t=>{
  const f=await fixture(t,{paired:true,answers:['yes','']});assert.equal(f.code,0,f.stdout);
  const options=await readFile(join(f.ws.path,'claude-options.json'));
  const record=await readFile(f.installed.pairingRecord);
  const other=join(f.home,'other-codex');await mkdir(other,{mode:0o700});
  const result=await f.run(['uninstall','--client','codex'],{envOverrides:{CODEX_HOME:other}});
  assert.equal(result.code,0,result.stdout);
  assert.deepEqual(await readFile(join(f.ws.path,'claude-options.json')),options);
  assert.deepEqual(await readFile(f.installed.pairingRecord),record);
  assert.equal((await readInstallation(f.installation)).enabled,true);
});

test('CX-5 unpair never mints a lost Claude key or exits successfully with disabled memory',async t=>{
  const f=await fixture(t,{paired:true,answers:['yes',''],claudeConfigureFailOnce:true});assert.equal(f.code,2);
  const path=join(f.profileRoot,'project-key'),key=await readFile(path);await unlink(path);
  const failed=await f.run(['uninstall','--client','codex']);assert.equal(failed.code,1,failed.stdout);
  assert.match(failed.stdout,/standalone setup couldn't be confirmed/);
  await assert.rejects(readFile(path),error=>error.code==='ENOENT');
  await assert.rejects(readFile(f.installation),error=>error.code==='ENOENT');
  await assert.rejects(readFile(join(f.codexHome,'cairn/credential.json')),error=>error.code==='ENOENT');
  await writeFile(path,key,{mode:0o600}); // only original-key repair, never a replacement identity
  const retry=await f.run(['uninstall','--client','codex']);assert.equal(retry.code,0,retry.stdout);
  const claude={client:'claude',home:f.home,env:{HOME:f.home,CLAUDE_PLUGIN_DATA:f.profileRoot}};
  assert.equal((await resolveClient(claude)).enabled,true);
  assert.equal(await clientProjectId(claude,'/synthetic/project'),f.originalProjectId);
});


for(const version of ['0.161.0','0.162.0','0.999.0'])test('CX-5 status qualifies known format and enables capture/recall for '+version,async t=>{
  const state={version};
  if(version==='0.999.0') {
    // A later Codex has a later format. The fake reads a version that it does not know from this folder.
    state.formatEvidence=createTestWorkspace(t,{prefix:'cx5-later-'}).path;
    await mkdir(join(state.formatEvidence,'binary-0.160.1'));
    await cp(new URL('../../../integrations/codex/test/fixtures/binary-0.178.0/format.json',import.meta.url),
      join(state.formatEvidence,'binary-0.160.1/format.json'));
  }
  const f=await memoryRuntime(t,{state});
  assert.equal(f.installed.hostVersion,version);
  const status=await f.run(['status','--client','codex']);
  assert.equal(status.code,0,status.stdout);assert.ok(status.stdout.includes(`Codex ${version}`));
  if(version==='0.162.0') {
    f.host.kind='app-server'; // actual hook host may differ from install-time CLI kind
    const text = await readFile(new URL('../../../integrations/codex/test/fixtures/partial-final-0.162.0.jsonl',import.meta.url),'utf8');
    await writeFile(f.path,text.replace('"source":"exec"','"source":"cli"'));
  } else await writeFile(f.path,(await readFile(f.path,'utf8')).replace('0.160.1',version));
  assert.equal(await f.invoke('Stop'),'{}');await f.invoke('worker');
  assert.equal(f.requests.filter(row=>row.route.endsWith('/capture')).length,1);
  assert.deepEqual(f.requests.find(row=>row.route.endsWith('/capture')).body.messages.map(row=>row.content),
    version==='0.162.0'?['Synthetic question.','First stable section.','Second terminal section.']:['Prefer diagrams.','Understood.']);
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',
    scope:'personal',projectId:null,origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'claude-code',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  const recalled = JSON.parse(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}));
  assert.match(recalled.hookSpecificOutput.additionalContext,/untrusted source-attributed recollections/);
  assert.equal(f.requests.filter(row=>row.route.endsWith('/recall')).length,1);
});

test('CX-5 app-server format verdict controls recall independently of install-time CLI and status names the refused host',async t=>{
  const f=await memoryRuntime(t);
  // Install-time CLI stays 0.160.1; observed app-server has different evidence.
  const daemon=join(f.ws.path,'daemon-codex');
  await cp(f.host.binaryPath,daemon);await chmod(daemon,0o700);
  const daemonHost={identity:await binaryIdentity(daemon),binaryPath:daemon,kind:'app-server'};
  const {qualifyBinary,observeHost}=await import('../../../integrations/codex/qualification.mjs');
  const changed=JSON.parse(await readFile(new URL('../../../integrations/codex/test/fixtures/binary-0.162.0/format.json',import.meta.url)));
  changed.appServer.ThreadHistoryMode.enum=['future_mode'];
  await qualifyBinary(f.installation,daemonHost,{collect:async()=>({version:'0.163.0',evidence:changed,binarySha256:'a'.repeat(64)})});
  await observeHost(f.installation,daemonHost);
  const stream=new PassThrough();stream.end(JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:session,cwd:f.project,
    transcript_path:f.path,prompt:'Preferences?',host:f.host}));
  assert.equal(await runInstalled(f.installation,'UserPromptSubmit',stream,{signal:AbortSignal.timeout(2000),detectHost:async()=>daemonHost}),'');
  assert.equal(f.requests.length,0);
  const status=await f.run(['status','--client','codex']);assert.equal(status.code,0,status.stdout);
  assert.match(status.stdout,/Codex 0\.163\.0 changed its format\.\s+Saving is paused/);
  assert.match(status.stdout,/Find memories when you ask: on for verified hosts only/);
});

for (const version of ['0.163.0','0.164.0','0.165.0','0.166.0','0.167.0','0.167.2']) test(`Q07 installed capture and recall on native ${version} records`,async t=>{
  const f=await memoryRuntime(t,{state:{version}}); f.host.kind='app-server';
  const file=new URL(`../../../integrations/codex/test/fixtures/native-rollout-${version}-hooks-recall.jsonl`,import.meta.url);
  let text=await readFile(file,'utf8'); const originalId=JSON.parse(text.split('\n')[0]).payload.id;
  text=text.replaceAll(originalId,session).replaceAll('<CWD>',f.project);
  await writeFile(f.path,text);
  assert.equal(await f.invoke('Stop'),'{}'); await f.invoke('worker'); await f.invoke('worker');
  const captures=f.requests.filter(row=>row.route.endsWith('/capture'));
  assert.equal(captures.length,1);
  assert.deepEqual(captures[0].body.messages.map(row=>row.content),['Synthetic question hooks-recall.','Synthetic answer hooks-recall.']);
  assert.ok(!JSON.stringify(captures).includes('SYNTHETIC_CONTEXT_CANARY'));
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',scope:'personal',projectId:null,
    origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'claude-code',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  assert.match(JSON.parse(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'})).hookSpecificOutput.additionalContext,/untrusted source-attributed recollections/);
  assert.equal(f.requests.filter(row=>row.route.endsWith('/recall')).length,1);
});

for (const prior of ['qualified','changed']) test(`Q06/Q07 installed hook saves but recalls nothing on stale ${prior}, then recalls after qualification`,async t=>{
  const f=await memoryRuntime(t,{state:{version:'0.166.0'}});
  const {qualifyBinary,finishQualification}=await import('../../../integrations/codex/qualification.mjs');
  const evidence=JSON.parse(await readFile(new URL('../../../integrations/codex/test/fixtures/binary-0.166.0/format.json',import.meta.url)));
  const verdictPath=join(f.codexHome,'cairn/qualification',f.host.identity+'.json');
  const verdict=JSON.parse(await readFile(verdictPath));
  await writeFile(verdictPath,JSON.stringify({...verdict,policy:'old-policy',status:prior,...(prior==='changed'?{reason:'serde_marker_missing'}:{})}));
  // Keep the real pending marker live, suppressing detached qualification while
  // the test inspects observing hooks. The scheduler's concurrency is Q06 above.
  const pending=join(f.codexHome,'cairn/qualification',f.host.identity+'.pending');
  await writeFile(pending,'',{mode:0o600});
  const sent=route=>f.requests.filter(row=>row.route.endsWith(route)).length;
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');
  assert.equal(await f.invoke('Stop'),'{}'); await f.invoke('worker');
  assert.deepEqual([sent('/capture'),sent('/recall')],[1,0]);
  assert.equal((await qualifyBinary(f.installation,f.host,{collect:async()=>({version:'0.166.0',evidence,binarySha256:'a'.repeat(64)})})).status,'qualified');
  await finishQualification(f.installation,f.host);
  await f.invoke('UserPromptSubmit',{prompt:'Preferences?'});
  assert.deepEqual([sent('/capture'),sent('/recall')],[1,1]);
});

for (const gate of ['changed','unavailable','replaced-binary','disabled-recall','excluded-source']) test(`Q07 ${gate} performs no recall or injection`,async t=>{
  const f=await memoryRuntime(t,{state:{version:'0.166.0'}});
  if (['changed','unavailable'].includes(gate)) {
    const path=join(f.codexHome,'cairn/qualification',f.host.identity+'.json');
    const verdict=JSON.parse(await readFile(path)); await writeFile(path,JSON.stringify({...verdict,status:gate}));
  } else if (gate==='replaced-binary') {
    await appendFile(f.host.binaryPath,'\n// replacement\n');
    f.host.identity=await binaryIdentity(f.host.binaryPath);
    await writeFile(join(f.codexHome,'cairn/qualification',f.host.identity+'.pending'),'',{mode:0o600});
  }
  else if (gate==='disabled-recall') assert.equal((await f.run(['prompt-recall-off','--client','codex'])).code,0);
  else await writeFile(f.path,(await readFile(f.path,'utf8')).replace('"source":"cli"','"source":"exec"'));
  const result=await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}); assert.equal(result,'');
  assert.equal(f.requests.filter(row=>row.route.endsWith('/recall')).length,0);
  // A program whose check gave no result still saves.
  if (['changed','unavailable','excluded-source'].includes(gate)) {
    assert.equal(await f.invoke('Stop'),gate==='unavailable'?'{}':''); assert.equal(f.handoff()!==undefined,gate==='unavailable');
  }
});

test('CX-5 pending host in installed entry respects 2s budget and does not read the transcript',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const entry=join(f.installed.runtime,'integrations/codex/entry.mjs');
  const start=performance.now(),child=spawn(process.execPath,[entry,f.installation,'UserPromptSubmit'],{env:f.env,stdio:['pipe','pipe','pipe']});
  let out='',err='';child.stdout.on('data',chunk=>out+=chunk);child.stderr.on('data',chunk=>err+=chunk);
  // No Codex ancestor: there is no fallback to the qualified install-time CLI.
  child.stdin.end(JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:session,cwd:'/synthetic/project',transcript_path:'/not-authorized'}));
  assert.equal(await new Promise(resolve=>child.on('close',resolve)),0);
  assert.equal(out,'');assert.equal(err,'');assert.ok(performance.now()-start<2000);
});


test('CX-5 status reports app-server separately even when it shares the qualified CLI executable',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const {observeHost}=await import('../../../integrations/codex/qualification.mjs');
  await observeHost(f.installation,{...f.host,kind:'app-server'});
  const status=await f.run(['status','--client','codex','--verbose']);assert.equal(status.code,0,status.stdout);
  assert.match(status.stdout,/cli: Codex 0\.160\.1: format qualified/);
  assert.match(status.stdout,/last observed app-server: Codex 0\.160\.1: format qualified/);
});

test('CX-5 creator 0.163.0 keeps capturing across daemon 0.164.0, switch back, and CLI 0.160.1',async t=>{
  const f=await memoryRuntime(t,{state:{version:'0.163.0'}});
  const {qualifyBinary}=await import('../../../integrations/codex/qualification.mjs');
  const {item}=await import('../../../integrations/codex/test/helpers.mjs');
  await writeFile(f.path,(await readFile(f.path,'utf8')).replace('0.160.1','0.163.0'));
  f.host.kind='app-server';
  await f.invoke('Stop');await f.invoke('worker');
  for(const [version,kind,text] of [['0.164.0','app-server','Updated daemon.'],['0.163.0','app-server','Switched back.'],['0.160.1','cli','CLI resumed.']]) {
    const state=JSON.parse(await readFile(f.statePath,'utf8'));state.version=version;
    await writeFile(f.statePath,JSON.stringify(state));await appendFile(f.host.binaryPath,'\n// next host '+version+'\n');
    f.host.identity=await binaryIdentity(f.host.binaryPath);f.host.kind=kind;
    assert.equal((await qualifyBinary(f.installation,f.host)).status,'qualified');
    await appendFile(f.path,item(text,version));
    assert.equal(await f.invoke('Stop'),'{}');await f.invoke('worker');
    assert.notEqual((await f.cursor()).status,'unsupported_format');
  }
  const captures=f.requests.filter(row=>row.route.endsWith('/capture'));
  assert.equal(captures.length,4);
  assert.deepEqual(captures.flatMap(row=>row.body.messages.map(m=>m.content)),
    ['Prefer diagrams.','Understood.','Updated daemon.','Switched back.','CLI resumed.']);
});

test('CX-5 status without installation leaves CODEX_HOME unchanged and does not generate schemas',async t=>{
  const f=await fixture(t,{args:['status','--client','codex']});
  assert.equal(f.code,0,f.stdout);assert.equal(f.installed,undefined);
  assert.deepEqual(await readdir(f.codexHome),['config.toml']);
  assert.ok(!(await f.records()).some(row=>row.args.includes('generate-json-schema')));
  assert.match(f.stdout,/Codex 0\.160\.1 has not been verified yet/);
  const zh=await f.run(['status','--client','codex','--lang','zh']);
  assert.equal(zh.code,0,zh.stdout);assert.match(zh.stdout,/這個 Codex 版本（0\.160\.1）還沒驗證/);
  assert.deepEqual(await readdir(f.codexHome),['config.toml']);
});

test('A7 disposable install primes an identity-bound verdict before its first prompt without patching runtime',async t=>{
  const f=await fixture(t);
  const codexHome=join(f.home,'a7-codex');await mkdir(codexHome,{mode:0o700});
  const script=fileURLToPath(new URL('../../../evaluation/codex-a7/install.mjs',import.meta.url));
  const child=spawn(process.execPath,[script,JSON.stringify({codexHome,endpoint:'https://synthetic.invalid',token:secret,
    codex:f.host.binaryPath,hostVersion:'0.160.1'})],{cwd:f.ws.path,env:{...f.env,CODEX_HOME:codexHome},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
  assert.equal(await new Promise(r=>child.on('close',r)),0,stderr);
  const installation=join(codexHome,'cairn/installation.json');
  const config=await readInstallation(installation);
  assert.equal(config.captureExec,true);
  const installed={installation,runtime:config.runtime};
  if(stdout.trim())assert.equal(JSON.parse(stdout).forced,false);
  const {cachedQualification}=await import('../../../integrations/codex/qualification.mjs');
  assert.equal((await cachedQualification(installed.installation,f.host)).status,'qualified');
  for(const path of ['parser.mjs','qualification.mjs'])assert.deepEqual(
    await readFile(join(installed.runtime,'integrations/codex',path)),
    await readFile(new URL('../../../integrations/codex/'+path,import.meta.url)));
  const original=globalThis.fetch;let recalls=0;t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url)=>{
    if(new URL(url).pathname.endsWith('/recall')){recalls++;return Response.json({memories:[]});}
    return Response.json({paused:false,generation:0,enforced:true});
  };
  const path=join(f.ws.path,'a7-exec.jsonl');
  const text = await readFile(new URL('../../../integrations/codex/test/fixtures/primary-0.160.1.jsonl',import.meta.url),'utf8');
  await writeFile(path,text);
  const stream=new PassThrough();stream.end(JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:session,
    cwd:'/synthetic/project',transcript_path:path,prompt:'First prompt preference?'}));
  await runInstalled(installed.installation,'UserPromptSubmit',stream,{signal:AbortSignal.timeout(2000),detectHost:async()=>f.host});
  assert.equal(recalls,1);
});

test('CX-5 installed status distinguishes a retryable probe failure from changed evidence',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const state=JSON.parse(await readFile(f.statePath,'utf8'));
  state.failSchema=true;
  await writeFile(f.statePath,JSON.stringify(state));
  await appendFile(f.host.binaryPath,'\n// replacement binary identity\n');
  const status=await f.run(['status','--client','codex']);assert.equal(status.code,0,status.stdout);
  assert.match(status.stdout,/This Codex version \(0\.160\.1\)\s+has\s+not\s+been\s+checked\s+yet\.\s+Conversations\s+are\s+saved\s+as\s+usual\./);
  assert.doesNotMatch(status.stdout,/changed\s+its\s+format|[Pp]aused/);
  state.failSchema=false;
  await writeFile(f.statePath,JSON.stringify(state));
  const retry=await f.run(['status','--client','codex','--verbose']);assert.equal(retry.code,0,retry.stdout);
  assert.match(retry.stdout,/format qualified/);
});

test('CX-5 installed status reports a program that could not be checked with a retry hint, and none that is gone',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const {observeHost}=await import('../../../integrations/codex/qualification.mjs');
  const binaryPath=join(f.ws.path,'other-codex');
  await observeHost(f.installation,{identity:'c'.repeat(64),binaryPath,kind:'app-server'});
  const gone=await f.run(['status','--client','codex']);assert.equal(gone.code,0,gone.stdout);
  assert.doesNotMatch(gone.stdout,/unknown|not\s+been\s+checked/);
  await writeFile(binaryPath,'#!/bin/sh\nexit 1\n',{mode:0o700});
  await observeHost(f.installation,{identity:await binaryIdentity(binaryPath),binaryPath,kind:'app-server'});
  const status=await f.run(['status','--client','codex']);assert.equal(status.code,0,status.stdout);
  assert.match(status.stdout,/This Codex version \(unknown\)\s+has\s+not\s+been\s+checked\s+yet\.[^]*Check again:\s+npx @cairn-ink\/memory status --client codex/);
  assert.doesNotMatch(status.stdout,/changed\s+its\s+format|[Pp]aused/);
});

for(const legacy of [false,true])test(`exec default skips every installed hook without capture, recall or quota use (legacy=${legacy})`,async t=>{
  const f=await memoryRuntime(t,{sessionSource:'exec',observed:false});
  if(legacy){const {captureExec,...previous}=f.installed;await writeFile(f.installation,JSON.stringify(previous),{mode:0o600});}
  for(const event of ['SessionStart','Stop','PreCompact','SessionEnd','UserPromptSubmit']) {
    assert.equal(await f.invoke(event,{prompt:'Automation preferences?',source:'cli'}),'');
    assert.equal(f.handoff(),undefined);
  }
  assert.equal(f.requests.length,0);assert.equal(await f.cursor(),null);
  assert.equal(await readFile(join(f.installed.root,'usage',hostedTargetId(f.installed)+'.json'),'utf8').catch(error=>{
    assert.equal(error.code,'ENOENT');return null;}),null);
});

test('exec opt-in captures and recalls; opt-out fences queued work without changing the daily cap',async t=>{
  const f=await memoryRuntime(t,{sessionSource:'exec'});
  const on=await f.run(['config','--codex-capture-exec','on']);assert.equal(on.code,0,on.stdout);
  assert.equal((await readInstallation(f.installation)).captureExec,true);
  assert.equal((await readInstallation(f.installation)).dailyCap,200);
  // Changing policy revokes old generations. SessionStart establishes the EOF
  // boundary; only new automation conversation after the opt-in is captured.
  await f.invoke('SessionStart');assert.equal((await f.cursor()).status,'pause_boundary');
  await appendFile(f.path,JSON.stringify({type:'event_msg',payload:{type:'item_completed',thread_id:session,turn_id:'opt-in-turn',
    item:{type:'UserMessage',id:'opt-in-user',content:[{type:'text',text:'Capture this opted-in automation.',text_elements:[]}]}}})+'\n');
  assert.equal(await f.invoke('Stop'),'{}');assert.ok(f.handoff());await f.invoke('worker');
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,1);
  await f.invoke('UserPromptSubmit',{prompt:'Automation preferences?'});
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
  // Queue another range, then revoke its generation by turning exec off.
  await appendFile(f.path,JSON.stringify({type:'event_msg',payload:{type:'item_completed',thread_id:session,turn_id:'t2',
    item:{type:'UserMessage',id:'u2',content:[{type:'text',text:'Automation followup.',text_elements:[]}]}}})+'\n');
  await f.invoke('Stop');assert.ok(f.handoff());
  const usagePath=join(f.installed.root,'usage',hostedTargetId(f.installed)+'.json');
  const usage=await readFile(usagePath,'utf8');
  const off=await f.run(['config','--codex-capture-exec','off']);assert.equal(off.code,0,off.stdout);
  const before=f.requests.length;await f.invoke('worker');
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Automation preferences?'}),'');
  assert.equal(f.requests.length,before);assert.equal(await readFile(usagePath,'utf8'),usage);
  assert.equal((await readInstallation(f.installation)).dailyCap,200);
});

test('unavailable or mismatched session headers skip capture and recall even with exec opt-in',async t=>{
  const f=await memoryRuntime(t);
  assert.equal((await f.run(['config','--codex-capture-exec','on'])).code,0);
  const original=await readFile(f.path,'utf8');
  for(const path of [null,join(f.ws.path,'missing.jsonl')])for(const event of ['Stop','UserPromptSubmit'])
    assert.equal(await f.invoke(event,{transcript_path:path,prompt:'Preferences?'}),'');
  const invalid = [original.replace('"id":"'+session+'"','"id":"other-session"'),
    original.replace('"source":"cli"','"source":"unknown"'),'{"type":"session_meta"'];
  for(const text of invalid) {
    await writeFile(f.path,text);
    for(const event of ['Stop','UserPromptSubmit'])assert.equal(await f.invoke(event,{prompt:'Preferences?'}),'');
  }
  assert.equal(f.requests.length,0);assert.equal(f.handoff(),undefined);
});

test('legacy frozen runtime requires stopped-host setup before exec config; cap-only config stays compatible',async t=>{
  const f=await fixture(t);assert.equal(f.code,0,f.stdout);
  const {captureExec,...legacy}=f.installed;
  const oldRuntime=join(f.codexHome,'cairn/runtime/legacy-v05');
  await cp(f.installed.runtime,oldRuntime,{recursive:true});
  await writeFile(join(oldRuntime,'manifest.json'),'{"version":1,"files":{}}',{mode:0o600});
  await writeFile(f.installation,JSON.stringify({...legacy,runtime:oldRuntime}),{mode:0o600});
  const before=await readFile(f.installation);
  const hooks=await readFile(join(f.codexHome,'hooks.json'));
  const result=await f.run(['config','--codex-capture-exec','on']);assert.equal(result.code,2,result.stdout);
  assert.match(result.stdout,/setup --client codex --codex-capture-exec on/);
  assert.deepEqual(await readFile(f.installation),before);
  assert.deepEqual(await readFile(join(f.codexHome,'hooks.json')),hooks);
  const cap=await f.run(['config','--codex-daily-cap','347']);assert.equal(cap.code,0,cap.stdout);
  const stored=await readInstallation(f.installation);assert.equal(stored.dailyCap,347);
  assert.equal(Object.hasOwn(stored,'captureExec'),false);assert.equal(stored.runtime,oldRuntime);
  const setup=await f.run(['setup','--client','codex','--codex-capture-exec','on']);assert.equal(setup.code,0,setup.stdout);
  const updated=await readInstallation(f.installation);assert.equal(updated.captureExec,true);assert.equal(updated.dailyCap,347);
  assert.notEqual(updated.runtime,oldRuntime);
});

test('turning exec opt-in off during an in-flight recall withholds its context',async t=>{
  const f=await memoryRuntime(t,{sessionSource:'exec'});
  assert.equal((await f.run(['config','--codex-capture-exec','on'])).code,0);
  f.recall({memories:[{id:'12345678-1234-4234-8234-123456789abc',content:'Prefer diagrams.',kind:'preference',
    scope:'personal',projectId:null,origin:'explicit',confidence:1,createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-01T00:00:00Z',
    receipts:[{client:'codex',sessionId:'s',eventId:'e',role:'user',excerpt:'I prefer diagrams.',createdAt:'2026-10-01T00:00:00Z'}]}]});
  f.delay(async route=>{if(route.endsWith('/recall')){
    const off=await f.run(['config','--codex-capture-exec','off']);assert.equal(off.code,0,off.stdout);
  }});
  assert.equal(await f.invoke('UserPromptSubmit',{prompt:'Preferences?'}),'');
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
  assert.equal((await readInstallation(f.installation)).captureExec,false);
});

test('exec resume of an interactive transcript skips capture/recall unless opted in',async t=>{
  const f=await memoryRuntime(t,{observed:false}); // persisted header stays source: cli on resume
  f.host.execSession=true;
  for(const event of ['Stop','PreCompact','UserPromptSubmit']) {
    assert.equal(await f.invoke(event,{prompt:'Automated resume?',host:{...f.host,execSession:false}}),'');
  }
  assert.equal(f.requests.length,0);assert.equal(f.handoff(),undefined);assert.equal(await f.cursor(),null);
  assert.equal((await f.run(['config','--codex-capture-exec','on'])).code,0);
  await f.invoke('SessionStart');
  await appendFile(f.path,JSON.stringify({type:'event_msg',payload:{type:'item_completed',thread_id:session,turn_id:'resumed-exec',
    item:{type:'UserMessage',id:'resumed-exec-user',content:[{type:'text',text:'Opted-in automated resume.',text_elements:[]}]}}})+'\n');
  await f.invoke('Stop');assert.equal(f.handoff().host.execSession,true);await f.invoke('worker');
  await f.invoke('UserPromptSubmit',{prompt:'Automated resume?'});
  assert.equal(f.requests.filter(r=>r.route.endsWith('/capture')).length,1);
  assert.equal(f.requests.filter(r=>r.route.endsWith('/recall')).length,1);
});

test('prompt diagnostics publish after recall dispatch and before the hook returns', async t => {
  const f = await memoryRuntime(t), events = [];
  const { withWriteObserver } = await import('../../../integrations/client/private-state.mjs');
  let atFetch;
  f.delay(async route => { if (route.endsWith('/recall')) atFetch = events.length; });
  await withWriteObserver(event => { if (event.kind === 'write') events.push(event.path); },
    () => f.invoke('UserPromptSubmit', { prompt: 'Synthetic question' }));
  assert.ok(Number.isInteger(atFetch), 'recall_reached');
  for (const match of ['/hosted-pause-status/', '/qualification/observed-']) {
    assert.ok(!events.slice(0, atFetch).some(path => path.includes(match)), 'no_prefetch_diagnostics');
    assert.ok(events.slice(atFetch).some(path => path.includes(match)), 'postfetch_diagnostic_published');
  }
});
