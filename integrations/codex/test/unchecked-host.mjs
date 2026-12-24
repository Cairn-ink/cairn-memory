import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { withLockClock } from '../../client/testing/lock-contention.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';
import { privateWrite } from '../../client/private-state.mjs';
import { resolveClient } from '../../client/pairing.mjs';
import { hostedTargetId } from '../../client/transport-hosted.mjs';
import { clientOptions, withAccount, writeCredential } from '../installed-state.mjs';
import { observeHostedPause } from '../hosted-lifecycle.mjs';
import { cursorPath, readCursor } from '../cursor.mjs';
import { binaryIdentity, qualifyBinary } from '../qualification.mjs';
import { runInstalled } from '../installed.mjs';
import { formatFixture } from './format-fixtures.mjs';
import { header, item, session } from './helpers.mjs';

export async function unchecked(t) {
  const { path } = createTestWorkspace(t);
  const home = join(path,'home'), root = join(home,'state'), installation = join(home,'cairn','installation.json');
  const cache = join(home,'cairn','qualification'), transcript = join(path,'rollout.jsonl');
  const binaryPath = join(path,'codex'), hostVersion = '0.166.0', endpoint = 'https://example.invalid';
  await mkdir(root,{recursive:true,mode:0o700});
  // Status looks at this file of the installed hooks. Setup writes it for the owner alone.
  await mkdir(join(path,'integrations','codex'),{recursive:true,mode:0o700});
  await writeFile(join(path,'integrations','codex','qualification.mjs'),
    await readFile(new URL('../qualification.mjs',import.meta.url)),{mode:0o600});
  await writeFile(binaryPath,'synthetic',{mode:0o700});
  const host = {binaryPath,kind:'cli',identity:await binaryIdentity(binaryPath)};
  const config = {version:1,enabled:true,hostVersion,codex:binaryPath,node:process.execPath,home,root,
    pairingRecord:null,usesClaude:false,endpoint,runtime:path,dailyCap:100,captureExec:false};
  await privateWrite(installation,JSON.stringify(config));
  await writeCredential(installation,endpoint,'synthetic');
  await resolveClient({...clientOptions(config),initialize:true});
  await privateWrite(policyPath(root,endpoint),JSON.stringify({version:1,dailyCap:100,concurrency:2}));
  const f = {}, sent = [], tokens = [], requests = [], probes = [];
  t.mock.method(globalThis,'fetch',async (url,options) => {
    requests.push(url);
    if (url.endsWith('/pause-state')) {
      await f.onPauseState?.();
      return Response.json({paused:false,generation:0,enforced:true});
    }
    if (url.endsWith('/recall')) return Response.json({memories:[]});
    assert.ok(url.endsWith('/capture'));
    const contents = JSON.parse(options.body).messages.map(message => message.content);
    sent.push(...contents);
    tokens.push(...contents.map(() => new Headers(options.headers).get('authorization').slice('Bearer '.length)));
    await f.onCapture?.();
    return Response.json({duplicate:false,memoryCount:1});
  });
  await observeHostedPause(await withAccount(config,'synthetic'),'synthetic');
  const start = header({source:'cli',cli_version:hostVersion});
  await writeFile(transcript,start);
  const cp = cursorPath(root,hostedTargetId(config),session);
  Object.assign(f,{path,home,root,installation,cache,transcript,host,config,sent,tokens,requests,probes,start,cp,
    cursor: () => readCursor(cp), append: text => appendFile(transcript,text),
    verdict: async (status,other = false) => {
      const value = await qualifyBinary(installation,host,{cache:false,collect:async () => {
        if (status === 'unavailable') throw Object.assign(new Error('failed'),{version:hostVersion});
        return {version:hostVersion,evidence:status === 'changed' ? {} : await formatFixture(hostVersion),
          binarySha256:'b'.repeat(64)};
      }});
      assert.equal(value.status,status);
      if (other) value.identity = 'c'.repeat(64);
      if (status !== 'unavailable') await privateWrite(join(cache,value.identity+'.json'),JSON.stringify(value));
      return value;
    },
    async hook(event,extra = {},options = {}) {
      const input = {hook_event_name:event,session_id:session,transcript_path:transcript,cwd:path,prompt:'Hello',...extra};
      return invoke(event,input,options);
    },
    async stop(event = 'Stop',extra = {},options = {}) {
      let handoff;
      await f.hook(event,extra,{...options,launch:async (_,config,content) => { handoff = JSON.parse(content); }});
      return handoff && (() => invoke('worker',handoff));
    },
    async turn(text) {
      await f.hook('UserPromptSubmit');
      await f.append(item(text));
      await (await f.stop())?.();
    },
  });
  function invoke(event,input,options) {
    return withLockClock(t,() => runInstalled(installation,event,Readable.from([Buffer.from(JSON.stringify(input))]),{
      signal:AbortSignal.timeout(60000),detectHost:async () => host,launchProbe:async () => probes.push(host),
      launch:async () => assert.fail('unexpected launch'),noticeOptions:{env:{LANG:'en'}},...options,
    }));
  }
  return f;
}
