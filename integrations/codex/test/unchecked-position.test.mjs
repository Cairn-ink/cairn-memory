import test from 'node:test';
import assert from 'node:assert/strict';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setPaused } from '../../client/control-state.mjs';
import { rotateAutomaticBoundary } from '../../client/automatic-policy.mjs';
import { privateWrite } from '../../client/private-state.mjs';
import { clientProjectId } from '../../client/pairing.mjs';
import { hostedTargetId } from '../../client/transport-hosted.mjs';
import { clientOptions } from '../installed-state.mjs';
import { publishCursor } from '../cursor.mjs';
import { resetCapture } from '../worker.mjs';
import { MAX_READ, MAX_LINE } from '../parser.mjs';
import { item, jsonl, session } from './helpers.mjs';
import { unchecked } from './unchecked-host.mjs';

const omitted = item('Unknown',1,'user',{future:true});
const rest = item('Reply',2,'assistant') + item('First',3) + item('Answer',4,'assistant');
for (const prefix of [false,true]) test('unchecked window with preceding message '+prefix,async t => {
  const f = await unchecked(t);
  await f.hook('UserPromptSubmit');
  const earlier = prefix ? item('Earlier') : '';
  const length = MAX_READ - MAX_LINE - 1024 - earlier.length - omitted.length;
  const pad = jsonl({type:'other'});
  await f.append(earlier + pad.padStart(200000).repeat(3) + pad.padStart(length-600000) + omitted + rest);
  await (await f.stop())();
  assert.deepEqual(f.sent,[...(prefix ? ['Earlier'] : []),'First','Answer']);
});

async function boundary(f,kind) {
  if (kind === 'pause') {
    await setPaused(f.root,true);
    await f.turn('While paused');
    await setPaused(f.root,false);
  }
  if (kind === 'switch-off') {
    await rotateAutomaticBoundary(f.root);
    await privateWrite(f.installation,JSON.stringify({...f.config,enabled:false}));
    await f.turn('While off');
    await privateWrite(f.installation,JSON.stringify(f.config));
  }
  if (kind === 'reset') {
    await resetCapture({root:f.root,targetId:hostedTargetId(f.config),sessionId:session,path:f.transcript,
      projectId:await clientProjectId(clientOptions(f.config),f.path)},{hostsStopped:true,confirm:true});
  }
  if (kind === 'source') {
    await rename(f.transcript,f.transcript+'.old');
    await writeFile(f.transcript,f.start + item('In another file'));
  }
  if (kind === 'project') {
    await f.append(item('In another project'));
    await f.hook('SessionStart',{cwd:join(f.path,'other')});
  }
  await f.hook('UserPromptSubmit');
}

for (const kind of ['pause','reset','source','project','image','rich'])
test('unchecked reply suppression across '+kind,async t => {
  const f = await unchecked(t);
  await f.hook('UserPromptSubmit');
  await f.append(omitted);
  await (await f.stop())();
  assert.equal((await f.cursor()).suppressReplies,true);
  await boundary(f,kind);
  const readable = ['image','rich'].includes(kind);
  if (readable) await f.append(item('',2,'user',{content:kind === 'image' ?
    [{type:'image'}] : [{type:'text',text:'file',text_elements:[{}]}]}));
  await f.append(rest);
  await (await f.stop())?.();
  await f.turn('Next');
  assert.deepEqual(f.sent,[...(readable ? ['Reply'] : []),'First','Answer','Next']);
});

for (const kind of ['none','pause','project','switch-off'])
test('unchecked revision retry with '+kind,async t => {
  const f = await unchecked(t);
  await f.hook('UserPromptSubmit');
  await f.append(jsonl({type:'private'}) + item('Gap'));
  assert.equal(await f.stop(),undefined);
  const prior = await f.cursor();
  assert.equal(prior.status,'unsupported_format');
  await publishCursor(f.cp,{...prior,parserRevision:'a'.repeat(64)},prior);
  await writeFile(f.transcript,f.start + jsonl({type:'neutral'}) + item('Gap'));
  await boundary(f,kind);
  await f.turn('First');
  await f.turn('Next');
  assert.deepEqual(f.sent,[...(kind === 'none' ? ['Gap'] : []),'First','Next']);
});
