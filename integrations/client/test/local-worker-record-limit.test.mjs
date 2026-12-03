import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { localAuthorityInput } from '../../../core/local-authority-input.mjs';
import { keyed, loadIdentity, validateCursor } from '../../../packaging/core-local/capture-state.mjs';
import { withWriteObserver } from '../private-state.mjs';
import { useCapture } from './fixtures/local-worker-retry-transport.mjs';
import { claude, codex } from './fixtures/raw-fixtures.mjs';

const transport = new URL('../raw/local-transport.mjs',import.meta.url).href;
const replacement = new URL('./fixtures/local-worker-retry-transport.mjs',import.meta.url).href;
const sourceOpen = new URL('../raw/local-source-open.mjs',import.meta.url).href;
const hooks = registerHooks({ load(url,context,nextLoad) {
  if (url === transport) return { format:'module',shortCircuit:true,
    source:`export { createLocalCaptureTransport } from ${JSON.stringify(replacement)};` };
  if (url === sourceOpen) return { format:'module',shortCircuit:true,source:`
    import { openLocalSource as open } from ${JSON.stringify(sourceOpen+'?original')};
    let observe;
    export function observeSourceOpens(callback) { observe = callback; }
    export async function openLocalSource(path) {
      const file = await open(path);
      try { observe?.(path,file); return file; }
      catch (error) { await file.close(); throw error; }
    }
  ` };
  return nextLoad(url,context);
} });
const { createLocalRawWorker } = await import('../raw/local-worker.mjs');
const { READ_LIMIT, RECORD_LIMIT } = await import('../raw/local-worker-source.mjs');
const { workerFixture } = await import('./fixtures/local-worker-workspace.mjs');
const { observeSourceOpens } = await import('../raw/local-source-open.mjs');
hooks.deregister();

const before = 'synthetic message A', after = 'synthetic message B';
const inserted = 'synthetic user record inserted in place';
const runLimitMs = 30000;
const precedingPadding = 128*1024;
const nearBudget = Math.floor(READ_LIMIT/3)-precedingPadding;

function fixture(t, client = 'claude-code') {
  const f = workerFixture(t,{ client,rows:[] });
  const directory = join(f.stateRoot,'sessions');
  const statePath = suffix => {
    const claim = readdirSync(directory).find(name => /^[a-f0-9]{64}\.claim\.json$/u.test(name));
    return join(directory,claim.slice(0,64)+suffix);
  };
  return { ...f,statePath,cursorPath:() => statePath('.json'),cursor:() => JSON.parse(readFileSync(statePath('.json'),'utf8')) };
}

async function initialize(f) {
  const start = f.client === 'codex' ? 'eof' : 'beginning';
  assert.equal((await createLocalRawWorker(f.options).initialize({ ...f.context,start })).status,'ready');
}

function row(client, name, content) {
  if (client === 'claude-code') return { ...claude(content),uuid:`synthetic-${name}` };
  const value = codex(content);
  value.payload.turn_id = `turn-${name}`;
  value.payload.item.id = `synthetic-${name}`;
  return value;
}

function appendLargeRecord(f, length, { value = row(f.client,'X','opaque text'), newline = true } = {}) {
  const json = JSON.stringify(value);
  appendFileSync(f.sourcePath,json);
  const padding = length-Buffer.byteLength(json)-Number(newline), chunk = Buffer.alloc(1024*1024,32);
  for (let written = 0; written < padding; written += chunk.length)
    appendFileSync(f.sourcePath,chunk.subarray(0,padding-written));
  if (newline) appendFileSync(f.sourcePath,'\n');
  return statSync(f.sourcePath).size;
}

function appendRow(f, value) {
  appendFileSync(f.sourcePath,JSON.stringify(value)+'\n');
}

function writeBefore(f, padding = 0) {
  f.writeSource([JSON.stringify(row(f.client,'A',before))+' '.repeat(padding)]);
  return statSync(f.sourcePath).size;
}

function rewriteRecordPrefix(f, offset) {
  // Keep the inode and old final newline. The remainder is a valid padded row.
  const prefix = Buffer.alloc(4096,32);
  prefix.write(JSON.stringify(row(f.client,'new',inserted))+'\n'+JSON.stringify({ type:'progress' }));
  const file = openSync(f.sourcePath,'r+');
  try { assert.equal(writeSync(file,prefix,0,prefix.length,offset),prefix.length); }
  finally { closeSync(file); }
}

function captureRequests() {
  const messages = new Map();
  useCapture(async request => {
    for (const message of request.messages) {
      const records = messages.get(message.message_ordinal) ?? [];
      records.push(message);
      messages.set(message.message_ordinal,records);
    }
    return { status:200,body:{ version:2,duplicate:false,memoryCount:0,raw:{ conversationId:'synthetic-conversation',revision:1,
      parts:request.messages.map(message => ({ messageId:message.id,index:message.part.index,saved:true,reason:null })) } } };
  });
  return messages;
}

async function run(f, runs, limit = runLimitMs) {
  const start = performance.now();
  const result = await createLocalRawWorker(f.options).run(f.context,{ signal:AbortSignal.timeout(limit) });
  const elapsed = Math.ceil(performance.now()-start);
  runs.push({ result,elapsed });
  return result;
}

async function settle(f, runs, limit) {
  let previous = readFileSync(f.cursorPath(),'utf8'), unchanged = 0;
  for (let attempt = 0; attempt < 64; attempt++) {
    const result = await run(f,runs,limit);
    const cursor = readFileSync(f.cursorPath(),'utf8');
    unchanged = cursor === previous ? unchanged+1 : 0;
    previous = cursor;
    if (!result.remainingWork || result.status === 'blocked' || result.reason === 'cancelled' || unchanged === 3) return result;
  }
  return runs.at(-1).result;
}

function diagnose(t, f, runs, messages) {
  const outcomes = {};
  for (const { result } of runs) {
    const outcome = [result.status,result.reason].filter(Boolean).join('/');
    outcomes[outcome] = (outcomes[outcome] ?? 0)+1;
  }
  const cursor = f.cursor();
  t.diagnostic(JSON.stringify({ outcomes,maxRunMs:Math.max(...runs.map(({ elapsed }) => elapsed)),
    offset:cursor.offset,eof:statSync(f.sourcePath).size,blocked:cursor.blockedReason,
    skipped:runs.at(-1).result.skippedOverLimitRecords ?? 0,parts:[...messages.values()].map(parts => parts.length) }));
}

function assertCaptured(messages, expected) {
  assert.deepEqual([...messages.keys()],expected.map((_,index) => index+1));
  for (const [index, text] of expected.entries()) {
    const parts = messages.get(index+1);
    let offset = 0;
    for (const [partIndex, message] of parts.entries()) {
      assert.equal(message.part.index,partIndex);
      assert.equal(message.part.start,offset);
      assert.equal(message.part.totalUnits,text.length);
      assert.ok(message.content.length <= 4000);
      assert.ok(message.content === text.slice(offset,offset+message.content.length),'captured content must match the source');
      offset += message.content.length;
    }
    assert.equal(offset,text.length);
  }
}

function seedLegacyBlock(f) {
  const cursor = f.cursor();
  assert.equal(cursor.offset,statSync(f.sourcePath).size);
  writeFileSync(f.cursorPath(),JSON.stringify({ ...cursor,blockedReason:'record_limit' }));
  return cursor;
}

async function assertCoreCursor(f, cursor, marker = false) {
  const { stateRoot,identityKeyPath,expectedAuthority } = f.options;
  const identity = await loadIdentity({ stateRoot,identityKeyPath,authority:localAuthorityInput(expectedAuthority) },f.context,{ check() {} });
  try {
    assert.deepEqual(validateCursor(cursor,identity,f.client),cursor);
    if (marker) {
      const position = [cursor.source.identity,cursor.source.anchor.commitment,cursor.offset,cursor.rearmRevision ?? 0];
      const path = f.statePath('.record-limit-block');
      assert.equal(readFileSync(path,'utf8'),keyed(identity.key,'record-limit-block',position).digest('hex'));
      assert.equal(statSync(path).mode & 0o777,0o600);
    }
  } finally { identity.key.fill(0); }
}

function assertSkipCount(f, throughOffset, skippedOverLimitRecords = 1) {
  const cursor = f.cursor(), path = f.statePath('.record-limit.json');
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),{ skippedOverLimitRecords,throughOffset,
    sourceIdentity:cursor.source.identity,rearmRevision:cursor.rearmRevision ?? 0 });
  assert.equal(statSync(path).mode & 0o777,0o600);
}

async function assertSettled(f, runs, messages, expected, { limit = runLimitMs, skips = 0, records = 3 } = {}) {
  const result = runs.at(-1).result, cursor = f.cursor();
  assert.ok(runs.every(({ elapsed }) => elapsed < limit),'each hook run must stay within the wall time bound');
  assert.ok(runs.every(({ result }) => result.status !== 'blocked'),'capture must never be blocked');
  assert.equal(result.remainingWork,false);
  assert.equal(result.hasPending,false);
  assert.equal(result.reason,null);
  assertCaptured(messages,expected);
  assert.equal(cursor.offset,statSync(f.sourcePath).size);
  assert.equal(cursor.issuedOrdinal,expected.length);
  assert.equal(cursor.blockedReason,null);
  assert.equal(result.skippedOverLimitRecords ?? 0,skips);
  assert.equal(runs.reduce((sum,{ result }) => sum+result.completedRecords,0),records);
  assert.equal(runs.reduce((sum,{ result }) => sum+result.savedParts,0),[...messages.values()].flat().length);
  await assertCoreCursor(f,cursor);
  const idle = await run(f,runs);
  assert.equal(idle.status,'ready');
  assert.equal(idle.skippedOverLimitRecords ?? 0,skips);
  assert.deepEqual(f.cursor(),cursor);
}

for (const [label,content,captured,limit] of [
  ['(a) Claude captures 25,000 units in parts','oversized row text'.padEnd(25000,'z')],
  // One synthetic redaction match keeps this a full-length producer test.
  ['(b) Claude captures a redacted 4,000,000-character paste with bounded runs','Bearer '.padEnd(4000000,'z'),'[REDACTED]',60000],
]) test(label,{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  f.writeSource([row(f.client,'A',before),row(f.client,'X',content),row(f.client,'B',after)]);
  await settle(f,runs,limit);
  diagnose(t,f,runs,messages);
  await assertSettled(f,runs,messages,[before,captured ?? content,after],{ limit });
});

for (const [label,client,length,legacy] of [
  ['(c) Claude waits for a fresh byte budget then skips one over-window record','claude-code',nearBudget],
  ['(e) Codex skips one record over the 32 MiB window','codex',RECORD_LIMIT+1],
  ['(f) Claude clears an old block and skips the now-delimited record','claude-code',RECORD_LIMIT+1,true],
]) test(label,{ timeout:90000 },async t => {
  const f = fixture(t,client), messages = captureRequests(), runs = [];
  await initialize(f);
  const needsFreshBudget = length === nearBudget;
  const offset = writeBefore(f,needsFreshBudget ? precedingPadding : 0);
  if (legacy) {
    assert.equal((await run(f,runs)).completedRecords,1);
    seedLegacyBlock(f);
  }
  const overWindowEnd = appendLargeRecord(f,length);
  appendRow(f,row(client,'B',after));

  if (needsFreshBudget) {
    const first = await run(f,runs), cursor = f.cursor();
    assert.equal(first.status,'waiting');
    assert.equal(first.reason,'work_limit');
    assert.equal(cursor.offset,offset);
    assert.equal(cursor.blockedReason,null);
    assert.equal(existsSync(f.statePath('.record-limit.json')),false);
    await assertCoreCursor(f,cursor);
  }
  await settle(f,runs);
  diagnose(t,f,runs,messages);
  await assertSettled(f,runs,messages,[before,after],{ skips:1 });
  assertSkipCount(f,overWindowEnd);
});

test('(g) Claude clears a legacy block once and re-blocks at an oversized EOF',{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  writeBefore(f);
  assert.equal((await run(f,runs)).completedRecords,1);
  const original = seedLegacyBlock(f);
  appendLargeRecord(f,RECORD_LIMIT+1,{ newline:false });

  const writes = [];
  const blocked = await withWriteObserver(({ path }) => {
    if (path === f.cursorPath()) writes.push(f.cursor().blockedReason);
    if (path === f.statePath('.record-limit-block')) writes.push('marker');
  },() => run(f,runs));
  const atEof = f.cursor();
  appendFileSync(f.sourcePath,'\n');
  appendRow(f,row(f.client,'B',after));
  const later = await run(f,runs);
  diagnose(t,f,runs,messages);

  assert.deepEqual(writes,[null,'marker','record_limit']);
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.reason,'record_limit');
  assert.deepEqual(atEof,{ ...original,blockedReason:'record_limit' });
  await assertCoreCursor(f,atEof,true);
  assert.equal(later.status,'blocked');
  assert.equal(later.reason,'record_limit');
  assert.equal(later.skippedOverLimitRecords,0);
  assert.deepEqual(f.cursor(),atEof);
  assert.ok(runs.slice(1).every(({ result }) => result.dispatchedParts === 0));
  assertCaptured(messages,[before]);
});

test('(h) Claude keeps a fresh oversized EOF block after the newline arrives',{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  appendLargeRecord(f,RECORD_LIMIT+1,{ newline:false });
  const result = await run(f,runs), cursor = f.cursor();
  appendFileSync(f.sourcePath,'\n');
  appendRow(f,row(f.client,'B',after));
  const later = await run(f,runs);
  diagnose(t,f,runs,messages);
  for (const hook of [result,later]) {
    assert.equal(hook.status,'blocked');
    assert.equal(hook.reason,'record_limit');
    assert.equal(hook.dispatchedParts,0);
    assert.equal(hook.skippedOverLimitRecords ?? 0,0);
  }
  assert.equal(cursor.offset,0);
  assert.equal(cursor.issuedOrdinal,0);
  assert.equal(cursor.blockedReason,'record_limit');
  assert.deepEqual(f.cursor(),cursor);
  await assertCoreCursor(f,cursor);
  assert.equal(messages.size,0);
});

test('(i) Claude withholds the assistant reply until a user boundary after a skip',{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  writeBefore(f);
  appendLargeRecord(f,RECORD_LIMIT+1,{ value:{ type:'assistant',message:{ content:[
    { type:'tool_use',name:'Skill',input:{ skill:'cairn-memory:status' } },
  ] } } });
  appendRow(f,{ type:'assistant',uuid:'withheld',message:{ content:[{ type:'text',text:'synthetic skill reply' }] } });
  const withheld = await settle(f,runs), selection = f.cursor().selection;
  const dispatchedBeforeBoundary = [...messages.values()].flat().length;
  appendRow(f,row(f.client,'B',after));
  const regularReply = 'synthetic ordinary reply';
  appendRow(f,{ type:'assistant',uuid:'regular',message:{ content:[{ type:'text',text:regularReply }] } });
  await settle(f,runs);
  diagnose(t,f,runs,messages);

  assert.equal(withheld.reason,'awaiting_user_boundary');
  assert.deepEqual(selection,{ ownSkillTurn:true,awaitingUserBoundary:true });
  assert.equal(dispatchedBeforeBoundary,1);
  assert.deepEqual(f.cursor().selection,{ ownSkillTurn:false,awaitingUserBoundary:false });
  await assertSettled(f,runs,messages,[before,after,regularReply],{ skips:1,records:5 });
});

test('(j) a fresh hook captures a row inserted inside a previously delimited range',{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  const offset = writeBefore(f,precedingPadding), oldEnd = appendLargeRecord(f,nearBudget);
  const inode = statSync(f.sourcePath).ino;
  appendRow(f,row(f.client,'B',after));

  let furthest = 0, firstOpen = true;
  observeSourceOpens((path,file) => {
    if (path !== f.sourcePath || !firstOpen) return;
    firstOpen = false;
    const read = file.read.bind(file);
    file.read = async (buffer,offset,length,position) => {
      const result = await read(buffer,offset,length,position);
      furthest = Math.max(furthest,position+result.bytesRead);
      return result;
    };
  });
  t.after(() => observeSourceOpens(undefined));
  const first = await run(f,runs), atWait = f.cursor();
  observeSourceOpens(undefined);
  rewriteRecordPrefix(f,offset);
  appendRow(f,{ type:'progress' });
  assert.equal(statSync(f.sourcePath).ino,inode);

  await settle(f,runs);
  diagnose(t,f,runs,messages);
  assert.equal(first.status,'waiting');
  assert.equal(first.reason,'work_limit');
  assert.equal(atWait.offset,offset);
  assert.ok(furthest >= oldEnd,'the first hook must have read through the old delimiter');
  await assertSettled(f,runs,messages,[before,inserted,after],{ skips:1,records:5 });
  assertSkipCount(f,oldEnd);
});

test('(k) the fresh-source proof refuses an in-place rewrite after delimiting',{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  appendLargeRecord(f,RECORD_LIMIT+1);
  const original = f.cursor(), inode = statSync(f.sourcePath).ino;
  let opens = 0;
  observeSourceOpens(path => {
    if (path === f.sourcePath && ++opens === 2) rewriteRecordPrefix(f,original.offset);
  });
  t.after(() => observeSourceOpens(undefined));

  const result = await run(f,runs);
  diagnose(t,f,runs,messages);
  assert.equal(result.reason,'source_changed');
  assert.equal(opens,2);
  assert.equal(statSync(f.sourcePath).ino,inode);
  assert.equal(result.status,'blocked');
  assert.equal(result.dispatchedParts,0);
  assert.deepEqual(f.cursor(),{ ...original,blockedReason:'source_changed' });
  assert.equal(existsSync(f.statePath('.record-limit.json')),false);
  assert.equal(messages.size,0);
});

test('(l) the skip counter saturates, replays and resets without blocking capture',{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [], expected = [before];
  await initialize(f);
  writeBefore(f);
  assert.equal((await run(f,runs)).completedRecords,1);
  const max = Number.MAX_SAFE_INTEGER;
  for (const [label,seed,count] of [
    ['saturated',value => JSON.stringify({ ...value,skippedOverLimitRecords:max }),max],
    ['uncommitted',(value,end) => JSON.stringify({ ...value,throughOffset:end }),8],
    ['other-source',value => JSON.stringify({ ...value,sourceIdentity:'a'.repeat(64) }),1],
    ['other-revision',value => JSON.stringify({ ...value,rearmRevision:1 }),1],
    ['corrupt',() => '{',1],
    ['too-large',() => Buffer.alloc(65537,32),1],
  ]) {
    const cursor = f.cursor(), end = appendLargeRecord(f,RECORD_LIMIT+1), text = `synthetic after ${label}`;
    appendRow(f,row(f.client,label,text));
    const state = { skippedOverLimitRecords:8,throughOffset:cursor.offset,sourceIdentity:cursor.source.identity,rearmRevision:0 };
    writeFileSync(f.statePath('.record-limit.json'),seed(state,end),{ mode:0o600 });
    const result = await run(f,runs);
    assert.equal(result.status,'progress',label);
    assert.equal(result.skippedOverLimitRecords,count,label);
    assertSkipCount(f,end,count);
    expected.push(text);
  }
  diagnose(t,f,runs,messages);
  assertCaptured(messages,expected);
  assert.equal((await run(f,runs)).skippedOverLimitRecords,1);
});

for (const [label,length] of [
  ['(m1) blocks a delimited record whose whole proof cannot fit a fresh byte budget',Math.floor(READ_LIMIT/3)+65536],
  ['(m2) blocks when a fresh byte budget is spent before the delimiter',READ_LIMIT+1],
]) test(label,{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  appendLargeRecord(f,length);
  appendRow(f,row(f.client,'B',after));
  const result = await run(f,runs), cursor = f.cursor();
  diagnose(t,f,runs,messages);
  assert.equal(result.status,'blocked');
  assert.equal(result.reason,'record_limit');
  assert.equal(cursor.offset,0);
  assert.equal(result.dispatchedParts,0);
  assert.equal(messages.size,0);
  await assertCoreCursor(f,cursor,true);
});

test('(n) keeps an old record_limit block with an attempted dispatch',{ timeout:90000 },async t => {
  const f = fixture(t), runs = [];
  let dispatches = 0;
  useCapture(async () => { dispatches++; return { status:429,body:{ error:'quota_reached' } }; });
  await initialize(f);
  writeBefore(f);
  assert.equal((await run(f,runs)).reason,'quota_reached');
  const cursor = { ...f.cursor(),blockedReason:'record_limit' };
  writeFileSync(f.cursorPath(),JSON.stringify(cursor));

  const result = await run(f,runs);
  assert.equal(cursor.pending.attempts,1);
  assert.equal(result.status,'blocked');
  assert.equal(result.reason,'record_limit');
  assert.equal(dispatches,1);
  assert.deepEqual(f.cursor(),cursor);
  assert.equal(existsSync(f.statePath('.record-limit-block')),false);
});

// With delimiter over-read credited, scanning and both proof reads charge three times the record length.
// The second record leaves 4094 bytes in the budget for the final 4096-byte anchor read.
for (const [label,length,readsAtDecision,fits] of [
  ['(o1) skips a delimited record that fits the actual read budget at offset zero',44_737_800,134_217_572,true],
  ['(o2) marks a fresh block when the final proof anchor exceeds the read budget',44_737_878,134_213_710,false],
]) test(label,{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  const end = appendLargeRecord(f,length), following = 'boundary B';
  appendRow(f,{ type:'user',message:{ content:[{ type:'text',text:following }] } });
  assert.equal(statSync(f.sourcePath).size-end,76);

  let readBytes = 0, publishedAt;
  observeSourceOpens((path,file) => {
    if (path !== f.sourcePath) return;
    const read = file.read.bind(file);
    file.read = async (...args) => {
      const result = await read(...args);
      readBytes += result.bytesRead;
      return result;
    };
  });
  t.after(() => observeSourceOpens(undefined));
  const cursorPath = f.cursorPath();
  const first = await withWriteObserver(({ path }) => {
    if (path === cursorPath) publishedAt ??= readBytes;
  },() => run(f,runs));
  observeSourceOpens(undefined);
  const cursor = f.cursor();
  t.diagnostic(`source bytes read at cursor publication: ${publishedAt} of ${READ_LIMIT}`);
  assert.equal(publishedAt,readsAtDecision);

  if (fits) {
    assert.equal(cursor.offset,end);
    await settle(f,runs);
    await assertSettled(f,runs,messages,[following],{ skips:1,records:2 });
    assertSkipCount(f,end);
  } else {
    assert.equal(first.status,'blocked');
    assert.equal(first.reason,'record_limit');
    assert.equal(cursor.offset,0);
    assert.equal(messages.size,0);
    assert.equal(existsSync(f.statePath('.record-limit.json')),false);
    await assertCoreCursor(f,cursor,true);
    assert.equal((await run(f,runs)).reason,'record_limit');
    assert.deepEqual(f.cursor(),cursor);
  }
});

test('(p) a rewrite at the count write preserves a user row inserted at the durable cursor',{ timeout:90000 },async t => {
  const f = fixture(t), messages = captureRequests(), runs = [];
  await initialize(f);
  const end = appendLargeRecord(f,RECORD_LIMIT+1), inode = statSync(f.sourcePath).ino;
  appendLargeRecord(f,8192,{ value:{ type:'progress' } });
  appendRow(f,row(f.client,'B',after));

  const countPath = f.statePath('.record-limit.json');
  let offsetAtCount;
  await withWriteObserver(({ path }) => {
    if (path !== countPath) return;
    offsetAtCount = f.cursor().offset;
    rewriteRecordPrefix(f,offsetAtCount);
  },() => run(f,runs));

  t.diagnostic(`cursor offset at count write: ${offsetAtCount}, skipped record ends at: ${end}`);
  await assertSettled(f,runs,messages,[inserted,after],{ skips:1,records:4 });
  assert.equal(offsetAtCount,end);
  assert.equal(statSync(f.sourcePath).ino,inode);
  assertSkipCount(f,end);
});
