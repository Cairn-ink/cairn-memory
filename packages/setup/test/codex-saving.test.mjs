import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unchecked } from '../../../integrations/codex/test/unchecked-host.mjs';
import { header, item, jsonl } from '../../../integrations/codex/test/helpers.mjs';
import { privateWrite } from '../../../integrations/client/private-state.mjs';
import { PARSER_REVISION } from '../../../integrations/codex/parser.mjs';
import { binaryIdentity, observeHost } from '../../../integrations/codex/qualification.mjs';
import { publishCursor } from '../../../integrations/codex/cursor.mjs';
import { policyPath } from '../../../integrations/client/automatic-policy.mjs';
import { setPaused } from '../../../integrations/client/control-state.mjs';
import { hostedPauseRecord } from '../../../integrations/client/hosted-pause.mjs';
import { withAccount } from '../../../integrations/codex/installed-state.mjs';
import { controlCodex, installedStatus, mergeHooks, setupInstalledCodex } from '../lib/codex-runtime.mjs';
import { translator } from '../lib/messages.mjs';

const hooks = f => mergeHooks('',f.installation,f.config,null,true);
async function status(f,verdict,language = 'en',{hooks:text = hooks(f),dryRun = false} = {}) {
  const lines = [];
  lines.saves = await installedStatus({home:f.home,hostVersion:f.config.hostVersion,cliHost:f.host,hostVerdict:verdict,
    write:line => lines.push(line),t:translator(language),snapshot:async () => ({text}),dryRun});
  assert.ok(!lines.includes(translator(language)('status_unsafe')));
  return lines;
}

test('unchecked saving is on, recall stays off and an earlier change blocks both',async t => {
  const f = await unchecked(t);
  for (const language of ['en','zh']) {
    const tr = translator(language);
    for (const state of ['pending','unavailable']) {
      const lines = await status(f,{status:state},language);
      assert.ok(lines.includes(tr('codex_format_unchecked',{version:f.config.hostVersion})));
      assert.ok(lines.includes(tr('codex_prompt_recall_status',{state:tr('off')})));
      assert.ok(lines.includes(tr('codex_hooks_status',{state:tr('registered',{host:'example.invalid'})})));
    }
  }
  await f.verdict('changed',true);
  const lines = await status(f,{status:'pending'});
  // Status can look at more than one Codex, so it names the version.
  const notice = JSON.parse(await f.hook('SessionStart')).systemMessage;
  assert.match(notice,/^Codex changed its format\. Saving is paused/u);
  assert.ok(lines.includes(notice.replace('Codex','Codex '+f.config.hostVersion)));
  const tr = translator('en');
  assert.ok(lines.includes(tr('codex_hooks_status',{state:tr('unsupported_host')})));
});

const files = {snapshot:async path => ({text:await readFile(path,'utf8')}),unchanged:(a,b) => a.text === b.text};
async function setup(f,hostVerdict,{fresh = true,...options} = {}) {
  const configPath = join(f.home,'config.toml'), transport = {url:f.config.endpoint+'/api/mcp'};
  const before = {text:'[mcp_servers.cairn]\nurl = "'+transport.url+'"\n'};
  await writeFile(configPath,before.text);
  if (fresh) await writeFile(join(f.home,'hooks.json'),hooks(f));
  await rm(join(f.path,'cx5-candidate'),{recursive:true,force:true});
  const {HOME,PATH} = process.env;
  try {
    process.env.HOME = f.home;
    process.env.PATH = f.path;
    const existing = {enabled:true,transport};
    const code = await setupInstalledCodex({action:'setup',flags:[],home:f.home,hostVersion:f.config.hostVersion,
      hostVerdict,write:()=>{},t:translator('en'),interactive:true,hostsStopped:true,configPath,before,...files,
      existing,usable:true,neutral:f.path,get:async () => existing,authOptions:{},SetupError:Error,...options});
    assert.equal(code,0);
  } finally { process.env.HOME = HOME; process.env.PATH = PATH; }
}

test('setup repairs broken verdicts so an unchecked program can save its first message',async t => {
  const f = await unchecked(t);
  const verdict = await f.verdict('qualified',true);
  const file = key => join(f.cache,key.repeat(64)+'.json');
  await privateWrite(file('a'),'{');
  await f.turn('Blocked');
  assert.deepEqual(f.sent,[]);
  assert.equal(await f.cursor(),null);
  await privateWrite(file('b'),JSON.stringify({...verdict,identity:'b'.repeat(64),policy:'old'}));
  await privateWrite(file('d'),JSON.stringify({...verdict,identity:'d'.repeat(64),status:'unknown'}));
  const unrelated = join(f.cache,'other.json');
  await privateWrite(unrelated,'{');
  await setup(f,verdict);
  for (const key of ['a','b','d']) await assert.rejects(stat(file(key)),{code:'ENOENT'});
  assert.deepEqual(JSON.parse(await readFile(file('c'))),verdict);
  assert.equal(await readFile(unrelated,'utf8'),'{');
  await f.turn('First');
  assert.deepEqual(f.sent,['First']);
});

test('updating an active installation catches up only previously saved chats',async t => {
  const f = await unchecked(t);
  await f.turn('Earlier');
  await f.verdict('changed');
  await f.turn('Catch up');
  const fresh = {session_id:'fresh',transcript_path:join(f.path,'fresh.jsonl')};
  await writeFile(fresh.transcript_path,header({id:'fresh',source:'cli'}));
  await f.hook('UserPromptSubmit',fresh);
  const say = async text => {
    const row = JSON.parse(item(text));
    row.payload.thread_id = 'fresh';
    await writeFile(fresh.transcript_path,jsonl(row),{flag:'a'});
    await (await f.stop('Stop',fresh))?.();
  };
  await say('Before update');
  assert.deepEqual(f.sent,['Earlier']);
  const hostVerdict = await f.verdict('qualified');
  await setup(f,hostVerdict);
  await f.turn('Later');
  await f.hook('UserPromptSubmit',fresh);
  await say('First after update');
  assert.deepEqual(f.sent,['Earlier','Catch up','Later','First after update']);
});

// The hooks of the new version are in place, and the switch to it did not happen.
test('an update that stopped half-way keeps the position when it runs again',async t => {
  const f = await unchecked(t);
  // An older version wrote no captureExec.
  const {captureExec,...older} = f.config;
  await privateWrite(f.installation,JSON.stringify(older));
  await f.turn('Earlier');
  await f.verdict('changed');
  await f.turn('Catch up');
  const hostVerdict = await f.verdict('qualified'), path = join(f.home,'hooks.json');
  await assert.rejects(setup(f,hostVerdict,{snapshot:async name => {
    const found = await files.snapshot(name);
    if (name === path && found.text !== hooks(f)) throw new Error('stopped here');
    return found;
  }}));
  assert.notEqual(await readFile(path,'utf8'),hooks(f));
  assert.equal(JSON.parse(await readFile(f.installation)).runtime,f.config.runtime);
  await setup(f,hostVerdict,{fresh:false});
  await f.turn('Later');
  assert.deepEqual(f.sent,['Earlier','Catch up','Later']);
});

const signInAs = (token,...flags) => ({flags,
  authOptions:{authorization:{authorize:async (_,{save}) => { await save({api_token:token}); return {reported:true}; }}}});
const signIn = signInAs('other','--reauthorize');
const turnOff = async f => {
  await writeFile(join(f.home,'hooks.json'),hooks(f));
  assert.equal(await controlCodex({action:'disable',home:f.home,write:()=>{},t:translator('en'),...files,neutral:f.path,SetupError:Error}),0);
};
for (const failed of [false,true]) test('a new sign-in never sends what waited under the old one'+(failed ? ', also when setup then fails' : ''),async t => {
  const f = await unchecked(t), hostVerdict = await f.verdict('qualified');
  await f.turn('Earlier');
  await f.append(item('Left behind'));
  let checks = 0;
  const again = setup(f,hostVerdict,{...signIn,
    ...(failed ? {get:async () => { checks++; throw new Error('no such program'); }} : {})});
  if (failed) {
    await assert.rejects(again);
    assert.equal(checks,1);
    // The old installation is still at work, and a second try is an ordinary update.
    await (await f.stop())?.();
    await setup(f,hostVerdict);
  } else await again;
  await f.turn('First after it');
  await f.turn('Second after it');
  assert.deepEqual(f.sent.map((text,index) => [f.tokens[index],text]),
    [['synthetic','Earlier'],['other','First after it'],['other','Second after it']]);
});

test('a sign-in after the record of the installation was lost sends nothing that waited before it',async t => {
  const f = await unchecked(t), hostVerdict = await f.verdict('qualified');
  await rm(f.installation);
  await setup(f,hostVerdict,signInAs('first'));
  await f.turn('Earlier');
  await f.append(item('Left behind'));
  await rm(f.installation);
  await setup(f,hostVerdict,{...signInAs('other'),fresh:false});
  await f.turn('First after it');
  await f.turn('Second after it');
  assert.deepEqual(f.sent.map((text,index) => [f.tokens[index],text]),
    [['first','Earlier'],['other','First after it'],['other','Second after it']]);
});

test('text from while automatic memory was off stays out after setup turns it on again',async t => {
  const f = await unchecked(t), hostVerdict = await f.verdict('qualified');
  await f.turn('Earlier');
  await f.append(item('Before it was off'));
  await turnOff(f);
  await f.turn('While off');
  await setup(f,hostVerdict,{fresh:false});
  await f.turn('First after it');
  await f.turn('Second after it');
  assert.deepEqual(f.sent,['Earlier','First after it','Second after it']);
});

test('turning automatic memory off also ends what a worker was about to send',async t => {
  const f = await unchecked(t), hostVerdict = await f.verdict('qualified');
  await f.hook('UserPromptSubmit');
  await f.append(item('Waiting'));
  const worker = await f.stop();
  let asked = 0;
  // The worker has read that it is on, and asks the server whether it may go on.
  f.onPauseState = async () => { if (!asked++) await turnOff(f); };
  await worker();
  assert.ok(asked);
  assert.deepEqual(f.sent,[]);
  await setup(f,hostVerdict,{fresh:false});
  await f.turn('Later');
  assert.deepEqual(f.sent,['Later']);
});

for (const kind of ['a new sign-in','turning automatic memory off and on'])
test('an unknown question and an earlier stop leave nothing behind for '+kind,async t => {
  const again = async f => {
    const hostVerdict = await f.verdict('qualified');
    if (kind === 'a new sign-in') return setup(f,hostVerdict,signIn);
    await turnOff(f);
    await setup(f,hostVerdict,{fresh:false});
  };
  const unknown = await unchecked(t);
  await unknown.turn('Earlier');
  await unknown.append(item('Unknown',1,'user',{future:true}));
  await (await unknown.stop())();
  await again(unknown);
  await unknown.hook('UserPromptSubmit');
  await unknown.append(item('Late reply',2,'assistant') + item('First') + item('Answer',3,'assistant'));
  await (await unknown.stop())();
  assert.deepEqual(unknown.sent,['Earlier','First','Answer']);

  const stopped = await unchecked(t);
  await stopped.turn('Earlier');
  await stopped.append(jsonl({type:'private'}) + item('Gap'));
  assert.equal(await stopped.stop(),undefined);
  const prior = await stopped.cursor();
  await publishCursor(stopped.cp,{...prior,parserRevision:'a'.repeat(64)},prior);
  const text = (await readFile(stopped.transcript,'utf8')).replace('"private"','"neutral"');
  await writeFile(stopped.transcript,text);
  await again(stopped);
  await stopped.turn('First');
  await stopped.turn('Second');
  assert.deepEqual(stopped.sent,['Earlier','First','Second']);
});

test('unread runs count once, moderation stays silent and clean runs clear the notice',async t => {
  const f = await unchecked(t), path = join(f.root,'codex-unread.json');
  const verdict = {status:'pending'}, tr = translator('en');
  const run = async text => {
    await f.append(text);
    await (await f.stop())?.();
  };
  await f.hook('UserPromptSubmit');
  const unknown = item('Omitted',1,'assistant',{phase:'future'});
  await run(unknown + unknown + item('Saved'));
  await run(item('Hidden',2,'assistant',{moderation:{moderated:true},future:true}));
  assert.equal(JSON.parse(await readFile(path)).count,1);
  await run(unknown);
  assert.equal(await f.hook('SessionStart'),'');
  assert.ok(!(await status(f,verdict)).includes(tr('codex_format_unread')));
  await run(item('Before') + unknown);
  const value = JSON.parse(await readFile(path));
  assert.deepEqual(value,{version:1,parserRevision:PARSER_REVISION,at:value.at,count:3});
  assert.equal((await stat(path)).mode & 0o777,0o600);
  assert.ok((await status(f,verdict)).includes(tr('codex_format_unread')));
  assert.match(JSON.parse(await f.hook('SessionStart')).systemMessage,/some recent content/);
  assert.equal(await f.hook('SessionStart'),'');
  for (const stale of [{at:Date.now()-8*86400000},{parserRevision:'b'.repeat(64)}]) {
    await privateWrite(path,JSON.stringify({...value,...stale}));
    assert.ok(!(await status(f,verdict)).includes(tr('codex_format_unread')));
  }
  // A run that the daily limit stops proves nothing.
  const startDay = async dailyCap => {
    await rm(join(f.root,'usage'),{recursive:true});
    await privateWrite(f.installation,JSON.stringify({...f.config,dailyCap}));
    await privateWrite(policyPath(f.root,f.config.endpoint),JSON.stringify({version:1,dailyCap,concurrency:2}));
  };
  await startDay(1);
  await run(item('Last of the day'));
  await privateWrite(path,JSON.stringify(value));
  await run(item('Over the limit'));
  assert.deepEqual(JSON.parse(await readFile(path)),value);
  await startDay(100);
  await run(item('Clean'));
  await assert.rejects(stat(path),{code:'ENOENT'});
  await mkdir(path);
  await run(unknown + item('Still saved'));
  assert.deepEqual(f.sent,['Saved','Before','Last of the day','Over the limit','Clean','Still saved']);
  assert.ok((await stat(path)).isDirectory());
});

test('status says that conversations are saved only when saving is really set up',async t => {
  const f = await unchecked(t), version = f.config.hostVersion;
  const says = async (text,options) => {
    for (const language of ['en','zh']) {
      const lines = await status(f,{status:'pending'},language,options), tr = translator(language);
      for (const name of ['codex_format_pending','codex_format_unchecked','codex_format_changed'])
        assert.equal(lines.includes(tr(name,{version})),name === text,name+'\n'+lines.join('\n'));
      assert.equal(lines.saves,text === 'codex_format_unchecked');
    }
  };
  await says('codex_format_unchecked');
  await says('codex_format_pending',{hooks:''});
  await setPaused(f.root,true);
  await says('codex_format_pending');
  await setPaused(f.root,false);
  await privateWrite(f.installation,JSON.stringify({...f.config,enabled:false}));
  await says('codex_format_pending');
  await privateWrite(f.installation,JSON.stringify(f.config));
  const credential = join(f.home,'cairn','credential.json'), signedIn = await readFile(credential,'utf8');
  await rm(credential);
  await says('codex_format_pending');
  await privateWrite(credential,signedIn);
  // Hooks of an earlier Cairn wait for the check, and hooks without their files do nothing.
  const program = join(f.config.runtime,'integrations','codex','qualification.mjs'), current = await readFile(program,'utf8');
  await writeFile(program,current.replaceAll('savingAllowed','another'));
  await says('codex_format_pending');
  await rm(program);
  await says('codex_format_pending');
  await writeFile(program,current,{mode:0o600});
  await says('codex_format_unchecked');
  // The website was on pause when the hooks last asked.
  const account = await withAccount(f.config,JSON.parse(signedIn).token);
  const website = join(f.root,'hosted-pause',hostedPauseRecord(account)+'.json'), active = await readFile(website,'utf8');
  await privateWrite(website,JSON.stringify({...JSON.parse(active),paused:true}));
  await says('codex_format_pending');
  await privateWrite(website,active);
  // A damaged record of a check is no sign that Codex changed. It is removed, and saving goes on.
  await f.verdict('qualified',true);
  const damaged = join(f.cache,'a'.repeat(64)+'.json');
  await privateWrite(damaged,'{');
  await says('codex_format_unchecked');
  await assert.rejects(stat(damaged),{code:'ENOENT'});
  await f.verdict('changed',true);
  await says('codex_format_changed');
});

test('status separates recent stops, explicit refusals and older permanent stops',async t => {
  const f = await unchecked(t), dir = join(f.root,'codex-cursors');
  await f.hook('UserPromptSubmit');
  await f.append(jsonl({type:'private'}));
  await f.stop();
  const current = await f.cursor();
  assert.equal(current.parserRevision,PARSER_REVISION);
  const {parserRevision,...older} = current;
  await privateWrite(join(dir,'a'.repeat(64)+'.json'),JSON.stringify(older));
  await privateWrite(join(dir,'b'.repeat(64)+'.json'),JSON.stringify({...current,parserRevision:'c'.repeat(64)}));
  const old = join(dir,'d'.repeat(64)+'.json');
  await privateWrite(old,JSON.stringify(older));
  const date = new Date(Date.now()-31*86400000);
  await utimes(old,date,date);
  await f.hook('SessionStart',{session_id:'refused',private:true});
  for (const language of ['en','zh']) {
    const lines = await status(f,{status:'pending'},language);
    for (const kind of ['current','refused','older'])
      assert.ok(lines.includes(translator(language)('codex_stopped_'+kind,{count:1})),lines.join('\n'));
  }
  // While nothing is saved, no line promises that new conversations are.
  await f.verdict('changed',true);
  const lines = await status(f,{status:'pending'}), tr = translator('en');
  const stops = lines => ['current','refused','older'].map(kind => lines.includes(tr('codex_stopped_'+kind,{count:1})));
  assert.deepEqual(stops(lines),[true,true,false]);
  await f.verdict('qualified',true);
  assert.deepEqual(stops(await status(f,{status:'qualified'})),[true,true,true]);
  await privateWrite(f.installation,JSON.stringify({...f.config,enabled:false}));
  assert.deepEqual(stops(await status(f,{status:'qualified'})),[true,true,false]);
});

test('a dry run checks another program too, and writes nothing',async t => {
  const f = await unchecked(t), binaryPath = join(f.path,'editor');
  // Its messages are gone from the schema.
  await writeFile(binaryPath,`#!/bin/sh
if [ "$1" = --version ]; then echo 'codex-cli 0.167.0'; exit; fi
echo '{"definitions":{"v2":{}}}' > "$4/codex_app_server_protocol.schemas.json"
`,{mode:0o700});
  await observeHost(f.installation,{binaryPath,kind:'app-server',identity:await binaryIdentity(binaryPath)});
  const cache = async () => Object.fromEntries(await Promise.all((await readdir(f.cache)).map(async name =>
    [name,await readFile(join(f.cache,name),'utf8')])));
  const before = await cache(), blocked = translator('en')('codex_format_changed',{version:'0.167.0'});
  assert.ok((await status(f,{status:'pending'},'en',{dryRun:true})).includes(blocked));
  assert.deepEqual(await cache(),before);
  assert.ok((await status(f,{status:'pending'})).includes(blocked));
  assert.notDeepEqual(await cache(),before);
});

test('a dry run says the same as status about a program that passed its check and does not answer now',async t => {
  const f = await unchecked(t), binaryPath = join(f.path,'editor');
  await writeFile(binaryPath,'#!/bin/sh\nexit 1\n',{mode:0o700});
  const editor = {binaryPath,kind:'app-server',identity:await binaryIdentity(binaryPath)};
  await observeHost(f.installation,editor);
  await f.verdict('qualified');
  // The same passed check, for the editor's program.
  const own = join(f.cache,f.host.identity+'.json'), passed = JSON.parse(await readFile(own,'utf8'));
  await privateWrite(join(f.cache,editor.identity+'.json'),JSON.stringify({...passed,identity:editor.identity}));
  await rm(own);
  await f.verdict('changed');
  const lines = await status(f,{status:'changed'},'en',{dryRun:true});
  assert.deepEqual(lines,await status(f,{status:'changed'}));
  assert.ok(lines.includes(translator('en')('codex_prompt_recall_status',{state:translator('en')('recall_per_host')})),lines.join('\n'));
});
