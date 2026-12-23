import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { verifyHeader,parseLine,FORMAT,CODEX_COMMIT,QUALIFIED_CREATORS,SOURCES,INTERACTIVE_ORIGINATORS,interactiveSession } from '../parser.mjs';
import { planBatches,preflight,normalizeBlocks } from '../../client/common-profile.mjs';

const fixture=await readFile(new URL('./fixtures/primary-paginated.jsonl',import.meta.url),'utf8');
const lines=fixture.trimEnd().split('\n');
const sessionId=JSON.parse(lines[0]).payload.id;
const evidence=JSON.parse(await readFile(new URL('./fixtures/format-evidence.json',import.meta.url),'utf8'));
const context={sessionId,wireSessionId:'a'.repeat(64),epoch:0,start:0,end:100};
test('0.160.1 binary evidence is immutable and qualifies exactly the observed paginated layout',async()=>{
  const evidence=JSON.parse(await readFile(new URL('./fixtures/format-evidence-0.160.1.json',import.meta.url)));
  assert.equal(evidence.schemaExitCode,0);assert.equal(evidence.hooksListExitCode,0);
  assert.match(evidence.networkIsolation,/socket creation denied/);
  for (const file of evidence.files) {
    const bytes=await readFile(new URL('./fixtures/'+file.path,import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),file.sha256,file.path);
  }
  const fixture=(await readFile(new URL('./fixtures/primary-0.160.1.jsonl',import.meta.url),'utf8')).trimEnd().split('\n');
  const id=JSON.parse(fixture[0]).payload.id;
  assert.equal(verifyHeader(Buffer.from(fixture[0]),id),FORMAT);
  const parsed=fixture.map((line,i)=>parseLine(Buffer.from(line),{...context,sessionId:id,start:i,end:i+1}));
  assert.deepEqual(parsed.filter(record=>record.message).map(record=>record.message.content),['Prefer diagrams.','Understood.']);
  assert.ok(!JSON.stringify(parsed).includes('CANARY'));
  const output=JSON.parse(await readFile(new URL('./fixtures/binary-0.160.1/user-prompt-submit.command.output.json',import.meta.url)));
  assert.equal(output.definitions.UserPromptSubmitHookSpecificOutputWire.properties.additionalContext.type,'string');
});
test('unseeded creators need qualification evidence, while malformed versions fail closed',()=>{
  assert.deepEqual(QUALIFIED_CREATORS,['0.157.1','0.160.1','0.161.0','0.162.0',
    '0.163.0','0.164.0','0.165.0','0.166.0','0.167.0','0.167.1','0.167.2',
    '0.168.0','0.169.0','0.169.1','0.170.0','0.171.0',
    '0.172.0','0.173.0','0.174.0','0.175.0','0.176.0','0.176.1','0.177.0',
    '0.177.1','0.177.3','0.177.4','0.178.0','0.179.0','0.180.0-alpha.28',
    '0.171.0-alpha.13','0.171.0-alpha.13.2','0.173.0-alpha.4.1','0.174.0-alpha.17',
    '0.176.0-alpha.10','0.177.0-alpha.2.1','0.178.0-alpha.5','0.179.0-alpha.5.1','0.180.0-alpha.5']);
  for (const version of ['0.157.2','0.160.0','0.160.2','0.160.99','0.999.0','0.160.1-dev']) {
    const row=JSON.parse(lines[0]);row.payload.cli_version=version;
    assert.throws(()=>verifyHeader(Buffer.from(JSON.stringify(row)),sessionId),/creator_unqualified/);
    assert.equal(verifyHeader(Buffer.from(JSON.stringify(row)),sessionId,{qualifiedCreatorVersion:version}),FORMAT);
  }
  const bad=JSON.parse(lines[0]);bad.payload.cli_version='unknown';
  assert.throws(()=>verifyHeader(Buffer.from(JSON.stringify(bad)),sessionId),/unsupported_format/);
});
test('primary synthetic host fixture selects one canonical representation',()=>{
  assert.equal(evidence.commit,CODEX_COMMIT);
  assert.equal(verifyHeader(Buffer.from(lines[0]),sessionId),FORMAT);
  const records=lines.map((line,i)=>parseLine(Buffer.from(line),{...context,start:i*100,end:(i+1)*100}));
  assert.deepEqual(records.filter(x=>x.message).map(x=>x.message.content),['Prefer diagrams.','Understood.']);
  assert.equal(records.filter(x=>x.message).length,2);
});

test('app-server threads (Codex 0.160+ TUI on the shared daemon) record source vscode in the same layout',()=>{
  assert.deepEqual(SOURCES,['cli','vscode','exec']);
  for(const originator of ['codex-tui','codex_vscode','Codex Desktop','codex_exec',undefined]) {
    const row=JSON.parse(lines[0]);Object.assign(row.payload,{source:'vscode',originator});
    assert.equal(verifyHeader(Buffer.from(JSON.stringify(row)),sessionId),FORMAT,String(originator));
  }
});

test('only allowlisted interactive originators make an app-server thread interactive',()=>{
  assert.deepEqual(INTERACTIVE_ORIGINATORS,['codex-tui','codex_vscode','Codex Desktop']);
  for(const originator of INTERACTIVE_ORIGINATORS)assert.equal(interactiveSession({source:'vscode',originator}),true,originator);
  // Automation on the daemon has no exec source or exec ancestor; only its
  // self-declared name differs, so unknown, near-miss and missing names fail closed.
  for(const originator of ['codex_exec','codex_cli_rs','vibe-codex-executor','codex_sdk_ts','codex-app-server-sdk',
    'codex_desktop','Codex','Codex Desktop Automation','codex-tui ','CODEX-TUI','',undefined,null,['codex-tui']])
    assert.equal(interactiveSession({source:'vscode',originator}),false,JSON.stringify(originator));
  assert.equal(interactiveSession({source:'cli',originator:'codex_cli_rs'}),true);
  for(const originator of ['codex-tui','codex_exec'])assert.equal(interactiveSession({source:'exec',originator}),false);
  for(const source of ['mcp',undefined,{subagent:'review'}])assert.equal(interactiveSession({source,originator:'codex-tui'}),false);
  assert.equal(interactiveSession(),false);
});

for(const patch of [{history_mode:'legacy'},{source:'mcp'},{source:'unknown'},{source:{subagent:'review'}},
  {forked_from_id:'fork'},{history_base:{ordinal:1}},{parent_thread_id:'parent'},
  {subagent_history_start_ordinal:0},{thread_source:'subagent'}]) test(`unsupported metadata ${JSON.stringify(patch)}`,()=>{
    const row=JSON.parse(lines[0]);Object.assign(row.payload,patch);
    assert.throws(()=>verifyHeader(Buffer.from(JSON.stringify(row)),sessionId),/unsupported_format/);
  });

for(const [mutate,unread=true] of [[r=>r.type='new_format'],[r=>r.payload.type='new_event'],[r=>r.payload.item.type='new_item',false],
  [r=>r.payload.item.channel='analysis'],[r=>r.payload.item.phase='analysis'],[r=>r.payload.item.content[0].type='output_text'],
  [r=>r.payload.item.content[0].secret='fake']]) test(`unknown discriminator leaves the record out ${mutate}`,()=>{
    const row=JSON.parse(lines[4]);mutate(row);
    assert.deepEqual(parseLine(Buffer.from(JSON.stringify(row)),context),{start:0,end:100,reason:'non_conversation',...(unread?{unread}:{})});
  });
for(const mutate of [r=>r.payload.thread_id='another-thread']) test(`fail closed discriminator ${mutate}`,()=>{
    const row=JSON.parse(lines[4]);mutate(row);
    assert.throws(()=>parseLine(Buffer.from(JSON.stringify(row)),context),/unsupported_format/);
  });

test('invalid UTF-8 and malformed complete JSON are content-free exclusions',()=>{
  assert.equal(parseLine(Buffer.from([255]),context).reason,'malformed');
  assert.equal(parseLine(Buffer.from('{broken}'),context).reason,'malformed');
});
test('rich markers exclude whole record; image/skill/audio/mention paths never enter message',()=>{
  const row=JSON.parse(lines[2]);row.payload.item.content[0].text_elements=[{byte_range:{start:0,end:3},placeholder:'CANARY'}];
  assert.equal(parseLine(Buffer.from(JSON.stringify(row)),context).reason,'rich_input');
  row.payload.item.content[0].text_elements=[];
  for(const type of ['image','local_image','audio','local_audio','skill','mention']) row.payload.item.content.push({type,path:'/CANARY',audio_url:'CANARY'});
  assert.equal(parseLine(Buffer.from(JSON.stringify(row)),context).message.content,'Prefer diagrams.');
});
test('24 message and 20000 unit limits freeze deterministic ordered batch identities',()=>{
  for(const [count,length,expected] of [[50,2,3],[6,3999,2]]) {
    const records=Array.from({length:count},(_,i)=>({start:i,end:i+1,message:{id:`m${i}`,role:'user',content:'x'.repeat(length)}}));
    const binding={projectId:'p',sessionId:'s'};
    const batches=planBatches(records,binding,0,0,count);
    assert.equal(batches.length,expected);assert.deepEqual(batches,planBatches(records,binding,0,0,count));
    for(const b of batches) preflight(b.body);
  }
  assert.ok(normalizeBlocks(['\uFDFA'.repeat(1000)]).truncated);
});
