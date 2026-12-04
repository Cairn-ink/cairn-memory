import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { localAuthorityInput } from '../../../core/local-authority-input.mjs';
import { keyed, loadIdentity, validateCursor } from '../../../packaging/core-local/capture-state.mjs';
import { useCapture } from './fixtures/local-worker-retry-transport.mjs';
import { claude } from './fixtures/raw-fixtures.mjs';

const transport = new URL('../raw/local-transport.mjs',import.meta.url).href;
const replacement = new URL('./fixtures/local-worker-retry-transport.mjs',import.meta.url).href;
const sourceOpen = new URL('../raw/local-source-open.mjs',import.meta.url).href;
const workerSource = new URL('../raw/local-worker-source.mjs',import.meta.url).href;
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
  if (url === workerSource) return { format:'module',shortCircuit:true,source:`
    export * from ${JSON.stringify(workerSource+'?original')};
    import { sourceBudget as createBudget } from ${JSON.stringify(workerSource+'?original')};
    let observe;
    export function observeSourceBudget(callback) { observe = callback; }
    export function sourceBudget(operation) {
      const bytes = createBudget(operation);
      observe?.(bytes);
      return bytes;
    }
  ` };
  return nextLoad(url,context);
} });
const { createLocalRawWorker } = await import('../raw/local-worker.mjs');
const { READ_LIMIT, sourceBudget, observeSourceBudget } = await import('../raw/local-worker-source.mjs');
const { observeSourceOpens } = await import('../raw/local-source-open.mjs');
const { workerFixture } = await import('./fixtures/local-worker-workspace.mjs');
hooks.deregister();

function appendRecords(f, length) {
  const json = JSON.stringify({ ...claude('opaque text'),uuid:'synthetic-oversized' });
  appendFileSync(f.sourcePath,json);
  const padding = length-Buffer.byteLength(json)-1, chunk = Buffer.alloc(1024*1024,32);
  for (let written = 0; written < padding; written += chunk.length)
    appendFileSync(f.sourcePath,chunk.subarray(0,padding-written));
  appendFileSync(f.sourcePath,'\n');
  assert.equal(statSync(f.sourcePath).size,length);

  const following = Array.from({ length:20 },(_,index) => `synthetic trailing row ${index}`.padEnd(3500,'z'));
  for (const [index,content] of following.entries()) {
    appendFileSync(f.sourcePath,JSON.stringify({ ...claude(content),uuid:`synthetic-trailing-${index}` })+'\n');
  }
  assert.ok(statSync(f.sourcePath).size-length >= 64*1024);
  return following;
}

async function assertBlockMarker(f, cursor, path) {
  const { stateRoot,identityKeyPath,expectedAuthority } = f.options;
  const identity = await loadIdentity({ stateRoot,identityKeyPath,authority:localAuthorityInput(expectedAuthority) },f.context,{ check() {} });
  try {
    assert.deepEqual(validateCursor(cursor,identity,'claude-code'),cursor);
    const position = [cursor.source.identity,cursor.source.anchor.commitment,cursor.offset,cursor.rearmRevision ?? 0];
    assert.equal(readFileSync(path,'utf8'),keyed(identity.key,'record-limit-block',position).digest('hex'));
    assert.equal(statSync(path).mode & 0o777,0o600);
  } finally { identity.key.fill(0); }
}

for (const [label,length,fits] of [
  ["(o1') skips the record when trailing rows fill the delimiter read",44_737_800,true],
  ["(o2') blocks the record when the proof exceeds the budget",44_737_878,false],
  ["(o3') skips the largest record that fits the proof budget",44_737_877,true],
]) test(label,{ timeout:90000 },async t => {
  const f = workerFixture(t,{ rows:[] }), messages = [];
  useCapture(async request => {
    messages.push(...request.messages);
    return { status:200,body:{ version:2,duplicate:false,memoryCount:0,raw:{ conversationId:'synthetic-conversation',revision:1,
      parts:request.messages.map(message => ({ messageId:message.id,index:message.part.index,saved:true,reason:null })) } } };
  });
  assert.equal((await createLocalRawWorker(f.options).initialize({ ...f.context,start:'beginning' })).status,'ready');
  const directory = join(f.stateRoot,'sessions');
  const claim = readdirSync(directory).find(name => /^[a-f0-9]{64}\.claim\.json$/u.test(name));
  const statePath = suffix => join(directory,claim.slice(0,64)+suffix);
  const cursor = () => JSON.parse(readFileSync(statePath('.json'),'utf8'));
  const run = () => createLocalRawWorker(f.options).run(f.context,{ signal:AbortSignal.timeout(30000) });
  assert.equal(cursor().offset,0);
  const following = appendRecords(f,length), end = statSync(f.sourcePath).size;

  const first = await run(), atDecision = cursor();
  t.diagnostic(JSON.stringify({ status:first.status,reason:first.reason,offset:atDecision.offset,
    skipped:first.skippedOverLimitRecords,trailingBytes:end-length }));
  if (fits) {
    assert.equal(atDecision.offset,length);
    assert.equal(first.skippedOverLimitRecords,1);
    assert.deepEqual(JSON.parse(readFileSync(statePath('.record-limit.json'),'utf8')),{ skippedOverLimitRecords:1,
      throughOffset:length,sourceIdentity:atDecision.source.identity,rearmRevision:atDecision.rearmRevision ?? 0 });
    let result = first;
    for (let attempt = 0; attempt < following.length && result.remainingWork && result.status !== 'blocked'; attempt++) {
      result = await run();
    }
    assert.equal(result.remainingWork,false);
    assert.equal(result.skippedOverLimitRecords,1);
    assert.equal(cursor().offset,end);
    assert.equal(cursor().issuedOrdinal,following.length);
    assert.equal(cursor().blockedReason,null);
    assert.deepEqual(messages.map(message => [message.message_ordinal,message.content]),
      following.map((content,index) => [index+1,content]));
  } else {
    assert.equal(first.status,'blocked');
    assert.equal(first.reason,'record_limit');
    assert.equal(first.skippedOverLimitRecords,0);
    assert.equal(atDecision.offset,0);
    assert.equal(messages.length,0);
    assert.equal(existsSync(statePath('.record-limit.json')),false);
    await assertBlockMarker(f,atDecision,statePath('.record-limit-block'));
    const next = await run();
    assert.equal(next.status,'blocked');
    assert.equal(next.reason,'record_limit');
    assert.deepEqual(cursor(),atDecision);
    assert.equal(messages.length,0);
  }
});

test('ordinary records that gain their newline during a hook charge all source reads',async t => {
  const f = workerFixture(t,{ rows:[] }), worker = createLocalRawWorker(f.options);
  assert.equal((await worker.initialize({ ...f.context,start:'beginning' })).status,'ready');
  const first = JSON.stringify({ type:'progress',data:'first' });
  const second = JSON.stringify({ type:'progress',data:'second' });
  const tail = JSON.stringify({ type:'progress',data:'tail' });
  f.writeSource([first],{ partial:true });

  const appends = [
    { start:0,length:Buffer.byteLength(first),suffix:`\n${second}` },
    { start:Buffer.byteLength(first+'\n'),length:Buffer.byteLength(second),suffix:`\n${tail}\n` },
  ];
  let appended = 0, physicalReads = 0, bytes;
  observeSourceBudget(budget => { bytes = budget; });
  observeSourceOpens((path,file) => {
    if (path !== f.sourcePath) return;
    const read = file.read.bind(file);
    file.read = async (buffer,offset,length,position) => {
      const next = appends[appended];
      // The scanner has fixed its end by the time it requests these bytes.
      if (next && position === next.start && length === next.length) {
        appendFileSync(path,next.suffix);
        appended++;
      }
      const result = await read(buffer,offset,length,position);
      physicalReads += result.bytesRead;
      return result;
    };
  });
  t.after(() => { observeSourceOpens(undefined); observeSourceBudget(undefined); });

  const result = await worker.run(f.context,{ signal:AbortSignal.timeout(30000) });
  assert.equal(appended,appends.length);
  assert.equal(result.completedRecords,3);
  assert.equal(result.skippedOverLimitRecords,0);
  assert.equal(result.remainingWork,false);
  assert.equal(f.cursor().offset,statSync(f.sourcePath).size);
  t.diagnostic(`charged ${bytes.consumed} bytes for ${physicalReads} physical source bytes`);
  assert.equal(bytes.consumed,physicalReads);
});

test('credit floors consumed bytes at zero and preserves exhaustion',async () => {
  const bytes = sourceBudget({ check() {} });
  const reader = bytes.reader({ async read() { return { bytesRead:10 }; } });
  const buffer = Buffer.alloc(10);
  await reader.read(buffer,0,buffer.length,0);
  assert.equal(bytes.consumed,10);
  assert.equal(bytes.exhausted,false);
  await assert.rejects(reader.read(buffer,0,READ_LIMIT,10),{ reason:'work_limit' });
  assert.equal(bytes.exhausted,true);
  bytes.credit(3);
  assert.equal(bytes.consumed,7);
  bytes.credit(10);
  assert.equal(bytes.consumed,0);
  assert.equal(bytes.remaining,READ_LIMIT);
  assert.equal(bytes.exhausted,true);
});
