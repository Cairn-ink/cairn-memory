import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { privateWrite } from '../../client/private-state.mjs';
import { unchecked } from './unchecked-host.mjs';
import { publishCursor } from '../cursor.mjs';
import { PARSER_REVISION } from '../parser.mjs';
import { header, item, jsonl } from './helpers.mjs';

for (const status of ['pending','failed','unavailable']) for (const changed of [false,true])
test(`${status} first message with earlier change ${changed}`,async t => {
  const f = await unchecked(t);
  if (changed) await f.verdict('changed',true);
  if (status !== 'pending') {
    const failure = await f.verdict('unavailable');
    if (status === 'unavailable') {
      const {identity,policy} = await f.verdict('qualified');
      await privateWrite(join(f.cache,identity+'.json'),JSON.stringify({...failure,identity,policy}));
    }
  }
  await f.turn('First');
  assert.deepEqual(f.sent,changed ? [] : ['First']);
  assert.equal(f.probes.length,status === 'unavailable' ? 0 : 1);
  assert.equal(f.requests.some(url => url.endsWith('/recall')),false);
  assert.equal(Boolean(await f.cursor()),!changed);
  const notice = await f.hook('SessionStart');
  if (changed) {
    assert.match(JSON.parse(notice).systemMessage,/Saving is paused/);
    assert.equal(await f.hook('SessionStart'),'');
    await f.verdict('qualified');
    await f.hook('SessionStart');
    await f.append(item('After'));
    await (await f.stop())();
    assert.deepEqual(f.sent,['After']);
  } else assert.equal(notice,'');
});

test('a changed verdict between PreCompact and the worker freezes progress',async t => {
  const f = await unchecked(t);
  await f.hook('UserPromptSubmit');
  await f.append(item('First'));
  const worker = await f.stop('PreCompact'), before = await f.cursor();
  assert.ok(before.pending);
  await f.verdict('changed');
  const count = f.requests.length;
  await worker();
  assert.equal(f.requests.length,count);
  assert.deepEqual(await f.cursor(),before);
});

test('a changed verdict while a worker sends stops it before the next piece, and the rest waits',async t => {
  // One request holds at most 24 messages.
  const f = await unchecked(t), texts = Array.from({length:60},(_,index) => 'Message '+index);
  await f.hook('UserPromptSubmit');
  await f.append(texts.map((text,index) => item(text,index)).join(''));
  f.onCapture = () => f.verdict('changed');
  await (await f.stop())();
  assert.deepEqual(f.sent,texts.slice(0,24));
  assert.equal((await f.cursor()).pending.next,1);
  delete f.onCapture;
  await f.verdict('qualified');
  await f.append(item('Next'));
  await (await f.stop())();
  assert.deepEqual(f.sent,[...texts,'Next']);
});

for (const [history_mode,stops] of [['future',true],['legacy',false]])
test('a chat with history mode '+history_mode+' is '+(stops ? 'stopped until an update' : 'left out'),async t => {
  const f = await unchecked(t), start = header({source:'cli',cli_version:f.config.hostVersion,history_mode});
  await writeFile(f.transcript,start);
  await f.turn('First');
  assert.deepEqual(f.sent,[]);
  const cursor = await f.cursor();
  assert.equal(cursor?.parserRevision,stops ? PARSER_REVISION : undefined);
  assert.equal(Boolean(cursor),stops);
  if (stops) {
    await publishCursor(f.cp,{...cursor,parserRevision:'a'.repeat(64)},cursor);
    await writeFile(f.transcript,f.start + item('First'));
    await f.turn('Next');
    assert.deepEqual(f.sent,['First','Next']);
  }
});

test('unsafe folder, corrupt verdict, stale policy and exec ancestry',async t => {
  const f = await unchecked(t);
  await mkdir(f.cache,{mode:0o700});
  await chmod(f.cache,0o755);
  assert.equal(await f.hook('SessionStart'),'');
  await f.turn('Unsafe');
  await chmod(f.cache,0o700);
  const path = join(f.cache,'c'.repeat(64)+'.json');
  await privateWrite(path,'{');
  await f.turn('Corrupt');
  await privateWrite(path,JSON.stringify({...await f.verdict('changed',true),policy:'a'.repeat(64)}));
  await chmod(path,0o644);
  await f.turn('Insecure');
  await chmod(path,0o600);
  f.host.execSession = true;
  await f.turn('Automation');
  assert.equal(await f.cursor(),null);
  delete f.host.execSession;
  await f.turn('Interactive');
  assert.deepEqual(f.sent,['Interactive']);
  await unlink(path);
  await f.append(item('Replaced'));
  const worker = await f.stop();
  await writeFile(f.host.binaryPath,'replacement');
  await worker();
  assert.deepEqual(f.sent,['Interactive']);
});

test('unchecked fixed values omit the record and withhold replies to unread users',async t => {
  const f = await unchecked(t);
  await f.hook('UserPromptSubmit');
  const cells = [
    ['row',r => { r.type = 'future'; }],
    ['event',(_,p) => { p.type = 'future'; }],
    ['item',(_,p,i) => { i.type = 'future'; }],
    ['user part',(_,p,i) => { i.content[0].type = 'future'; }],
    ['agent part',(_,p,i) => { i.content[0].type = 'future'; },true],
    ['delivery',(_,p,i) => { i.delivery = 'future'; },true],
    ['phase',(_,p,i) => { i.phase = 'future'; },true],
    ['moderated',(_,p,i) => { i.moderation = {moderated:'future'}; },true],
    ['display',(_,p,i) => { i.moderation = {moderated:false,display:{mode:'future'}}; },true],
  ];
  let input = '';
  for (const [name,change,agent] of cells) {
    const row = JSON.parse(item(name,name,agent ? 'assistant' : 'user'));
    change(row,row.payload,row.payload.item);
    input += jsonl(row) + (agent ? '' : item('Reply '+name,name,'assistant')) + item('After '+name);
  }
  await f.append(input);
  await (await f.stop())();
  assert.deepEqual(f.sent,cells.map(([name]) => 'After '+name));
  assert.equal(JSON.parse(await readFile(join(f.root,'codex-unread.json'))).count,1);
});
