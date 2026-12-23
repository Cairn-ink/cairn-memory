import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, copyFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';
import { setPaused } from '../../client/control-state.mjs';
import { resolveClient } from '../../client/pairing.mjs';
import { privateDirectory, privateWrite } from '../../client/private-state.mjs';
import { withLockClock } from '../../client/testing/lock-contention.mjs';
import { clientOptions, writeCredential, writePromptRecall } from '../installed-state.mjs';
import { runInstalled } from '../installed.mjs';
import { binaryIdentity, qualifyBinary } from '../qualification.mjs';
import { countUnclearRuns, recordUnclearRun } from '../unclear-runs.mjs';
import { formatFixture } from './format-fixtures.mjs';
import { header, item, session } from './helpers.mjs';

const DAY=86400000;
async function folder(t) {
  const directory=join(createTestWorkspace(t,{prefix:'cx-unclear-'}).path,'cairn');
  await privateDirectory(directory);
  return {directory,file:join(directory,'unclear-runs.json')};
}

test('a conversation counts once, for 30 days, and its file holds only a hash and a time',async t=>{
  const {directory,file}=await folder(t),at=value=>({now:()=>value*DAY});
  assert.equal(await countUnclearRuns(directory),undefined);
  await recordUnclearRun(directory,'first-session',at(100));
  await recordUnclearRun(directory,'second-session',at(110));
  await recordUnclearRun(directory,'first-session',at(120));
  assert.equal(await countUnclearRuns(directory,at(120)),'2');
  assert.equal(await countUnclearRuns(directory,at(145)),'1');
  assert.equal(await countUnclearRuns(directory,at(150)),undefined);
  // The computer's clock was set back, by a little and by a lot.
  assert.equal(await countUnclearRuns(directory,at(100)),'2');
  assert.equal(await countUnclearRuns(directory,at(85)),'1');
  assert.equal(await countUnclearRuns(directory,at(70)),undefined);
  const text=await readFile(file,'utf8'),value=JSON.parse(text);
  assert.deepEqual(Object.keys(value),['version','runs']);
  for(const run of value.runs){assert.deepEqual(Object.keys(run),['id','at']);assert.match(run.id,/^[a-f0-9]{64}$/u);}
  assert.doesNotMatch(text,/session/u);
  assert.equal((await stat(file)).mode&0o777,0o600);
});
test('the file stays small, and a damaged or unsafe one counts nothing and stops nothing',async t=>{
  const {directory,file}=await folder(t);
  for(let i=0;i<60;i++)await recordUnclearRun(directory,'session '+i,{now:()=>DAY+i});
  assert.equal(await countUnclearRuns(directory,{now:()=>DAY+60}),'50+');
  for(const damaged of ['','{','null','{"version":2,"runs":[]}','{"version":1,"runs":[{"id":"x","at":1},null]}']) {
    await writeFile(file,damaged);
    assert.equal(await countUnclearRuns(directory),undefined,damaged);
    await recordUnclearRun(directory,'next');
    assert.equal(await countUnclearRuns(directory),'1',damaged);
  }
  const run={id:'a'.repeat(64),at:Date.now()};
  await writeFile(file,JSON.stringify({version:1,runs:Array(3).fill(run)}));
  assert.equal(await countUnclearRuns(directory),'1','the same conversation twice');
  await chmod(file,0o666);
  assert.equal(await countUnclearRuns(directory),undefined);
  await recordUnclearRun(directory,'next');
});

test('only a conversation that would have been saved counts',{timeout:30000},async t=>{
  const {path}=createTestWorkspace(t,{prefix:'cx-unclear-hook-'}),home=join(path,'home'),root=join(home,'state');
  const installation=join(home,'cairn','installation.json'),version='0.166.0';
  const host={binaryPath:process.execPath,identity:await binaryIdentity(process.execPath),kind:'cli'};
  const config={version:1,enabled:true,hostVersion:version,codex:host.binaryPath,node:process.execPath,home,root,
    pairingRecord:null,usesClaude:false,endpoint:'http://127.0.0.1:1',runtime:path,dailyCap:100,captureExec:false};
  await mkdir(root,{recursive:true,mode:0o700});
  await privateWrite(installation,JSON.stringify(config));
  await writeCredential(installation,config.endpoint,'synthetic-token');
  await writePromptRecall(installation,false);
  await qualifyBinary(installation,host,{collect:async()=>({version,evidence:await formatFixture(version),binarySha256:'a'.repeat(64)})});
  assert.equal((await resolveClient({...clientOptions(config),initialize:true})).enabled,true);
  await privateWrite(policyPath(root,config.endpoint),JSON.stringify({version:1,concurrency:2,dailyCap:100}));
  const asked=[];
  let website={paused:false,generation:0,enforced:true};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    asked.push([String(url),options.method??'GET',options.body]);
    return website?Response.json(website):new Response('',{status:503});
  });
  const conversation=async(name,source)=>{
    const id=name+session.slice(name.length),transcript=join(path,name+'.jsonl');
    await writeFile(transcript,(header({source,cli_version:version})+item('Synthetic question')).replaceAll(session,id));
    // The hook, and what it hands to its worker.
    const hook=async(event,runs,more={})=>{
      const handed=[];
      await start(event,{hook_event_name:event,session_id:id,cwd:path,transcript_path:transcript,prompt:'Synthetic question',...more},
        {slowAt:5000,detectHost:async()=>({...host,...runs}),launch:async(_path,_config,content)=>{handed.push(JSON.parse(content));}});
      return handed;
    };
    // Both of them, one after the other.
    return Object.assign(async(...args)=>{
      const handed=await hook(...args);
      for(const content of handed)await start('worker',content);
      return handed.length;
    },{hook});
  };
  const start=(event,content,more={})=>withLockClock(t,()=>runInstalled(installation,event,Readable.from([Buffer.from(JSON.stringify(content))]),
    {signal:AbortSignal.timeout(10000),...more}));
  const unclear={execSession:true,unclear:true},count=()=>countUnclearRuns(join(home,'cairn'));
  const first=await conversation('aaaaaaaa','cli'),second=await conversation('bbbbbbbb','cli'),script=await conversation('cccccccc','exec');
  assert.equal(await first('UserPromptSubmit',unclear),0);
  assert.equal(await first('PreCompact',unclear),0);
  assert.equal(await count(),undefined,'only the end of a turn counts');
  assert.equal(await first('Stop',unclear),1);assert.equal(await first('Stop',unclear),1);
  assert.equal(await count(),'1');
  assert.equal(await second('Stop',{execSession:true}),0);
  assert.equal(await script('Stop',unclear),0);
  assert.equal(await count(),'1','a run that is known to be a program is no unclear one');
  assert.deepEqual([...new Set(asked.map(String))],[config.endpoint+'/api/memory/pause-state,GET,'],'it asks for the pause alone');
  const asks=asked.length,[handed]=await second.hook('Stop',unclear);
  assert.doesNotMatch(JSON.stringify(handed),/question/u);
  assert.deepEqual([asked.length,await count()],[asks,'1'],'the hook itself neither asks the website nor counts');
  await start('worker',handed);
  assert.equal(await count(),'2');
  // During a pause nothing is saved, so nothing is missing because of the host. The same for a
  // pause that began after the end of the turn, also when it is over before the worker counts.
  const paused=await conversation('eeeeeeee','cli'),[earlier]=await paused.hook('Stop',unclear);
  await setPaused(root,true);
  assert.equal(await paused('Stop',unclear),0);
  await start('worker',earlier);
  await setPaused(root,false);
  await start('worker',earlier);
  assert.equal(await count(),'2');
  // The same for a pause that was set on the website, for a website that does not answer, and
  // for the turn of a helper that Codex started itself.
  const another=await conversation('ffffffff','cli');
  website={paused:true,generation:1,enforced:true};
  await another('Stop',unclear);
  website=undefined;
  await another('Stop',unclear).catch(()=>{});
  website={paused:false,generation:2,enforced:true};
  await another('Stop',unclear,{agent_id:'synthetic-helper'});
  assert.equal(await count(),'2');
  // Nothing had asked since that pause ended. The first worker finds out. As with saving, the
  // next turn is the first one that counts.
  await another('Stop',unclear);
  assert.equal(await count(),'2');
  await another('Stop',unclear);
  assert.equal(await count(),'3');
  // Codex has just updated itself. A turn that ends before the first check of the new program
  // waits for that check in its worker. Only then the header of the conversation can be read.
  // A new run by a program ends there, without a question to the website.
  const updated=join(path,'codex');
  await copyFile(process.execPath,updated);
  const next={binaryPath:updated,identity:await binaryIdentity(updated)},marker=join(home,'cairn','qualification',next.identity+'.pending');
  await privateWrite(marker,'');
  const [early]=await (await conversation('99999999','cli')).hook('Stop',{...next,...unclear});
  const [scripted]=await (await conversation('88888888','exec')).hook('Stop',{...next,newRun:true});
  assert.doesNotMatch(JSON.stringify([early,scripted]),/question/u);
  const before=asked.length,waiting=[early,scripted].map(content=>
    runInstalled(installation,'worker',Readable.from([Buffer.from(JSON.stringify(content))]),{signal:AbortSignal.timeout(20000)}));
  await delay(300);
  assert.deepEqual([asked.length,await count()],[before,'3'],'the workers wait');
  await qualifyBinary(installation,{...host,...next},{collect:async()=>({version,evidence:await formatFixture(version),binarySha256:'b'.repeat(64)})});
  await unlink(marker);
  await Promise.all(waiting);
  assert.deepEqual([asked.length,await count()],[before+1,'4']);
  // Whoever saves runs by programs too loses nothing.
  await privateWrite(installation,JSON.stringify({...config,captureExec:true}));
  const fourth=await conversation('dddddddd','cli');
  await fourth('UserPromptSubmit',unclear);
  await appendFile(join(path,'dddddddd.jsonl'),item('Another synthetic question').replaceAll(session,'dddddddd'+session.slice(8)));
  assert.equal((await fourth.hook('Stop',unclear)).length,1);
  assert.equal(await count(),'4');
});
