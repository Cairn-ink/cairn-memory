import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { useCapture } from './fixtures/local-worker-retry-transport.mjs';
import { claude, codex } from './fixtures/raw-fixtures.mjs';

const transport = new URL('../raw/local-transport.mjs',import.meta.url).href;
const replacement = new URL('./fixtures/local-worker-retry-transport.mjs',import.meta.url).href;
const hooks = registerHooks({ load(url,context,nextLoad) {
  if (url === transport) return { format:'module',shortCircuit:true,
    source:`export { createLocalCaptureTransport } from ${JSON.stringify(replacement)};` };
  return nextLoad(url,context);
} });
const { createLocalRawWorker } = await import('../raw/local-worker.mjs');
const { READ_LIMIT, RECORD_LIMIT } = await import('../raw/local-worker-source.mjs');
const { workerFixture } = await import('./fixtures/local-worker-workspace.mjs');
hooks.deregister();

const before = 'synthetic message A', after = 'synthetic message B';
const paste = length => 'oversized row text'.padEnd(length,'z');
const runLimitMs = 30000;

function row(client, name, content) {
  if (client === 'claude-code') return { ...claude(content),uuid:`synthetic-${name}` };
  const value = codex(content);
  value.payload.turn_id = `turn-${name}`;
  value.payload.item.id = `synthetic-${name}`;
  return value;
}

function appendLargeRecord(path, client, length) {
  const [start,end] = JSON.stringify(row(client,'X','')).split('"text":""');
  appendFileSync(path,start+'"text":"');
  const chunk = Buffer.alloc(1024*1024,0x7a);
  for (let written = 0; written < length; written += chunk.length)
    appendFileSync(path,chunk.subarray(0,length-written));
  appendFileSync(path,'"'+end);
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

async function run(f, runs) {
  const start = performance.now();
  const result = await createLocalRawWorker(f.options).run(f.context,{ signal:AbortSignal.timeout(runLimitMs) });
  const elapsed = Math.ceil(performance.now()-start);
  runs.push({ result,elapsed });
  return result;
}

async function settle(f, runs) {
  let previous = readFileSync(f.cursorPath(),'utf8'), unchanged = 0;
  for (let attempt = 0; attempt < 64; attempt++) {
    const result = await run(f,runs);
    const cursor = readFileSync(f.cursorPath(),'utf8');
    unchanged = cursor === previous ? unchanged+1 : 0;
    previous = cursor;
    if (!result.remainingWork || unchanged === 3) return result;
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
    skipped:cursor.skippedOverLimitRecords ?? 0,parts:[...messages.values()].map(parts => parts.length) }));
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
  delete cursor.skippedOverLimitRecords;
  delete cursor.recordLimitUpgradeHandled;
  writeFileSync(f.cursorPath(),JSON.stringify({ ...cursor,blockedReason:'record_limit' }));
  return cursor;
}

for (const [label, settings] of [
  ['(a) Claude captures 25,000 units in parts',{ length:25000 }],
  ['(b) Claude captures a redacted 4,000,000-character paste with bounded runs',{ length:4000000,redact:true }],
  ['(c) Claude skips one record extending past the read budget',{ length:READ_LIMIT+1,skip:true }],
  ['(d) Claude skips a deterministic metadata limit',{ length:25000,skip:true,metadataLimit:true }],
  ['(e) Codex skips one record over the 32 MiB window',{ client:'codex',length:RECORD_LIMIT+1,skip:true }],
  ['(f) Claude clears a legacy record_limit block and skips the now-delimited record',{ length:RECORD_LIMIT+1,skip:true,oldBlock:true }],
]) test(label,{ timeout:90000 },async t => {
  const { client = 'claude-code',length,skip = false,redact,metadataLimit,oldBlock } = settings;
  const f = workerFixture(t,{ client,rows:[] }), messages = captureRequests(), runs = [];
  const start = client === 'codex' ? 'eof' : 'beginning';
  assert.equal((await createLocalRawWorker(f.options).initialize({ ...f.context,start })).status,'ready');

  // One fabricated redaction match keeps this a full-length producer test
  // without making the shared test runner acknowledge a thousand parts.
  const content = redact ? 'Bearer '.padEnd(length,'z') : length <= RECORD_LIMIT ? paste(length) : null;
  f.writeSource([row(client,'A',before)]);
  if (oldBlock) {
    assert.equal((await run(f,runs)).completedRecords,1);
    seedLegacyBlock(f);
  }
  const xOffset = statSync(f.sourcePath).size;
  if (content === null) appendLargeRecord(f.sourcePath,client,length);
  else {
    const oversized = row(client,'X',content);
    if (metadataLimit) oversized['metadata'.padEnd(65537,'z')] = true;
    appendFileSync(f.sourcePath,JSON.stringify(oversized));
  }
  const recordBytes = statSync(f.sourcePath).size-xOffset+1;
  appendFileSync(f.sourcePath,'\n'+JSON.stringify(row(client,'B',after))+'\n');

  const result = await settle(f,runs);
  diagnose(t,f,runs,messages);
  assert.equal(recordBytes > RECORD_LIMIT,length > RECORD_LIMIT);
  if (recordBytes > READ_LIMIT) assert.ok(runs.some(({ result }) => result.status === 'waiting' && result.reason === 'work_limit'));
  assert.ok(runs.every(({ elapsed }) => elapsed < runLimitMs),'each hook run must stay within the wall time bound');
  assert.ok(runs.every(({ result }) => result.status !== 'blocked'),'capture must never be blocked');
  assert.equal(result.remainingWork,false);
  assert.equal(result.hasPending,false);
  assert.equal(result.reason,null);
  assertCaptured(messages,skip ? [before,after] : [before,redact ? '[REDACTED]' : content,after]);
  const cursor = f.cursor();
  assert.equal(cursor.offset,statSync(f.sourcePath).size);
  assert.equal(cursor.issuedOrdinal,skip ? 2 : 3);
  assert.equal(cursor.blockedReason,null);
  if (oldBlock) assert.equal(cursor.recordLimitUpgradeHandled,true);
  assert.equal(cursor.skippedOverLimitRecords ?? 0,Number(skip));
  assert.equal(result.skippedOverLimitRecords ?? 0,Number(skip));
  assert.equal(runs.reduce((sum,{ result }) => sum+result.completedRecords,0),3);
  assert.equal(runs.reduce((sum,{ result }) => sum+result.savedParts,0),[...messages.values()].flat().length);
  const idle = await run(f,runs);
  assert.equal(idle.status,'ready');
  assert.equal(idle.skippedOverLimitRecords ?? 0,Number(skip));
  assert.deepEqual(f.cursor(),cursor);
});

test('(g) Claude clears a legacy block once and re-blocks at an oversized EOF',{ timeout:90000 },async t => {
  const f = workerFixture(t,{ rows:[] }), messages = captureRequests(), runs = [];
  assert.equal((await createLocalRawWorker(f.options).initialize({ ...f.context,start:'beginning' })).status,'ready');
  f.writeSource([row('claude-code','A',before)]);
  assert.equal((await run(f,runs)).completedRecords,1);
  const original = seedLegacyBlock(f);
  appendLargeRecord(f.sourcePath,'claude-code',READ_LIMIT+1);

  const first = await run(f,runs), afterClear = f.cursor();
  const blocked = await settle(f,runs), atEof = f.cursor();
  // Appending the newline would give a second clear a chance to make progress.
  appendFileSync(f.sourcePath,'\n'+JSON.stringify(row('claude-code','B',after))+'\n');
  const later = await run(f,runs);
  diagnose(t,f,runs,messages);

  assert.equal(first.status,'waiting');
  assert.equal(first.reason,'work_limit');
  assert.equal(afterClear.blockedReason,null);
  assert.equal(afterClear.recordLimitUpgradeHandled,true);
  assert.equal(afterClear.offset,original.offset);
  assert.ok(afterClear.overLimitRecord.end > original.offset+RECORD_LIMIT);
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.reason,'record_limit');
  assert.equal(atEof.offset,original.offset);
  assert.equal(atEof.issuedOrdinal,original.issuedOrdinal);
  assert.equal(atEof.blockedReason,'record_limit');
  assert.equal(atEof.recordLimitUpgradeHandled,true);
  assert.equal(atEof.skippedOverLimitRecords ?? 0,0);
  assert.equal(later.status,'blocked');
  assert.equal(later.reason,'record_limit');
  assert.deepEqual(f.cursor(),atEof);
  assert.ok(runs.slice(1).every(({ result }) => result.dispatchedParts === 0));
  assertCaptured(messages,[before]);
});

test('(h) Claude blocks a fresh oversized record without a newline at EOF',{ timeout:90000 },async t => {
  const f = workerFixture(t,{ rows:[] }), messages = captureRequests(), runs = [];
  writeFileSync(f.sourcePath,Buffer.alloc(RECORD_LIMIT+1,32));
  assert.equal((await createLocalRawWorker(f.options).initialize({ ...f.context,start:'beginning' })).status,'ready');
  const result = await run(f,runs), cursor = f.cursor();
  diagnose(t,f,runs,messages);
  assert.equal(result.status,'blocked');
  assert.equal(result.reason,'record_limit');
  assert.equal(result.dispatchedParts,0);
  assert.equal(cursor.offset,0);
  assert.equal(cursor.issuedOrdinal,0);
  assert.equal(cursor.blockedReason,'record_limit');
  assert.equal(cursor.skippedOverLimitRecords ?? 0,0);
  assert.equal(messages.size,0);
});
