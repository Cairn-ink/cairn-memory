import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { parseOptions } from '../lib/options.mjs';
import { translator } from '../lib/messages.mjs';
import { recordInstallation, browserAuthorize } from '../lib/auth.mjs';

const installer = process.env.CAIRN_SETUP_TEST_PACKAGE
  ? pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/handoff-install.mjs'))
  : new URL('../lib/handoff-install.mjs', import.meta.url);
const { installHandoff, showHandoffStatus } = await import(installer);

function fixture(t) {
  const { path: home } = createTestWorkspace(t, { prefix: 'handoff-install-' });
  const env = { CODEX_HOME: join(home, 'codex profile') };
  return { home, env, clients: ['claude', 'codex'], origin: 'https://synthetic.invalid' };
}

test('temporary tasks require explicit cloud setup and reject mixed modes', () => {
  assert.equal(parseOptions(['setup','--cloud','--handoff']).handoff, true);
  assert.equal(parseOptions(['setup','--cloud']).handoff, false);
  for (const args of [['setup'],['setup','--local'],['status'],['setup','--cloud','--handoff']])
    assert.throws(() => parseOptions([...args,'--handoff']), {code:2});
});

test('one approval registers both clients once, preserves other tools and separately reports local status', async t => {
  const ctx = fixture(t);
  const files = [join(ctx.home,'.claude.json'), join(ctx.home,'.claude/settings.json'),
    join(ctx.env.CODEX_HOME,'config.toml'), join(ctx.env.CODEX_HOME,'hooks.json')];
  await mkdir(ctx.env.CODEX_HOME);
  await writeFile(files[0], JSON.stringify({ mcpServers: { other: { command:'other' } }, projects: { other:true } }));
  await writeFile(files[2], '[mcp_servers.cairn]\nurl = "https://synthetic.invalid/api/mcp"');
  await writeFile(files[3], JSON.stringify({hooks:{ UserPromptSubmit:[{hooks:[{type:'command',command:'memory-test'}]}] }}));
  let approvals = 0;
  const authorize = async options => {
    assert.deepEqual(options.clients,['claude','codex']);
    assert.equal(options.origin,ctx.origin);
    approvals++;
  };
  const snapshots = async () => Promise.all(files.map(path => readFile(path,'utf8')));
  await installHandoff({...ctx,authorize});
  assert.equal(approvals,1);
  const first = await snapshots();
  const claude = JSON.parse(first[0]);
  assert.equal(claude.mcpServers.other.command,'other');
  assert.equal(claude.projects.other,true);
  const [flag,entry,...command] = claude.mcpServers.cairn_handoff.args;
  assert.deepEqual(command,['serve','claude']);
  assert.equal(flag,'--disable-warning=ExperimentalWarning');
  assert.ok(entry.startsWith(join(ctx.home,'.cairn-handoff','runtime')));
  if (process.platform !== 'win32') assert.equal((await stat(entry)).mode & 0o777,0o600);
  assert.match(first[2],/mcp_servers\.cairn\]/);
  assert.match(first[2],/mcp_servers\.cairn_handoff\]/);
  const hooks = JSON.parse(first[1]).hooks;
  assert.equal(hooks.PreToolUse[0].matcher,'^mcp__cairn_handoff__handoff_');
  assert.equal(hooks.PostToolUse[0].hooks[0].async,true);
  assert.equal(JSON.parse(first[3]).hooks.UserPromptSubmit[0].hooks[0].command,'memory-test');
  assert.equal(JSON.parse(first[3]).hooks.UserPromptSubmit.length,2);
  await installHandoff({...ctx,authorize});
  assert.deepEqual(await snapshots(),first);
  const reformatted = JSON.stringify(claude);
  await writeFile(files[0],reformatted);
  await installHandoff({...ctx,authorize});
  assert.equal(await readFile(files[0],'utf8'),reformatted);
  const report = [];
  await showHandoffStatus({...ctx,t:translator('en'),write:line=>report.push(line),saved:client=>client==='claude'});
  assert.match(report[0],/Claude Code.*configured locally/);
  assert.match(report[1],/Check.*Codex/);
});

test('upgrading Node replaces only the exact managed registrations and old hooks', async t => {
  const ctx = fixture(t);
  const files = [join(ctx.home,'.claude.json'), join(ctx.home,'.claude/settings.json'),
    join(ctx.env.CODEX_HOME,'config.toml'), join(ctx.env.CODEX_HOME,'hooks.json')];
  const install = () => installHandoff({...ctx,authorize:async()=>{}});
  const other = 'unrelated-handler';
  await mkdir(ctx.env.CODEX_HOME);
  await writeFile(files[3],JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:other}]}]}}));
  await install();
  const expected = await Promise.all(files.map(f => readFile(f,'utf8')));
  const escaped = path => JSON.stringify(path).slice(1,-1);
  const oldNode = join(ctx.home,'old node','node');
  for (const [i,path] of files.entries()) {
    const previous = expected[i].replaceAll(escaped(process.execPath),escaped(oldNode));
    assert.notEqual(previous,expected[i]);
    await writeFile(path,previous);
  }
  await install();
  assert.deepEqual(await Promise.all(files.map(f => readFile(f,'utf8'))),expected);
});

test('decline, unrelated registrations, concurrent edits and symlinks do not overwrite host configuration', async t => {
  const ctx = fixture(t);
  const path = join(ctx.home,'.claude.json');
  const before = await readdir(ctx.home);
  await assert.rejects(installHandoff({...ctx,authorize:async()=>{throw new Error('declined');}}),/declined/);
  assert.deepEqual(await readdir(ctx.home),before);
  const unrelated = '{"mcpServers":{"cairn_handoff":{"command":"private"}}}';
  await writeFile(path,unrelated);
  let attempted = false;
  await assert.rejects(installHandoff({...ctx,authorize:async()=>{attempted=true;}}));
  assert.equal(attempted,false);
  assert.equal(await readFile(path,'utf8'),unrelated);
  await writeFile(path,'{}');
  await assert.rejects(installHandoff({...ctx,authorize:async()=>{await writeFile(path,'{"edit":true}');}}));
  assert.equal(await readFile(path,'utf8'),'{"edit":true}');
  if (process.platform !== 'win32') {
    await mkdir(ctx.env.CODEX_HOME);
    await symlink(path,join(ctx.env.CODEX_HOME,'hooks.json'));
    await assert.rejects(installHandoff({...ctx,authorize:async()=>{attempted=true;}}));
    assert.equal(attempted,false);
  }
});

test('credential capability reports an installed client after delivery, never during setup or on older servers', async () => {
  for (const enabled of [false,true]) {
    const actual = [], owner='a'.repeat(64), token='synthetic-device-pat';
    const opaque='b'.repeat(43), expires=new Date(Date.now()+100000).toISOString();
    const progress={};
    async function request(url,options) {
      const path=url.pathname.split('/').pop();
      actual.push(path);
      switch(path) {
        case 'device-authorizations':return {status:200,value:{request_id:'test',device_code:opaque,user_code:'ABCD-EFGH',verification_uri:'https://synthetic.invalid/device',expires_in:60,interval:5}};
        case 'token':return {status:200,value:{access_token:token,token_type:'Bearer',scope:'memory:capture memory:recall',expires_at:expires,token_id:'synthetic',delivery_receipt:opaque,ack_deadline:expires}};
        case 'credential':return {status:200,installation:enabled,value:{valid:true,token_id:'synthetic',scopes:['memory:capture','memory:recall'],expires_at:expires}};
        case 'ack':return {status:200,value:{delivered:true}};
        case 'installed':
          assert.equal(options.token,token);
          assert.deepEqual(options.body,{client:'claude-code'});
          return {status:200,value:{installed:true,owner}};
        default:throw new Error('Unexpected request');
      }
    }
    const endpoint='https://synthetic.invalid';
    await browserAuthorize(endpoint,{request,write:()=>{},noBrowser:true,noClipboard:true,tty:false,now:()=>0,sleep:async()=>{},
      save:async()=>{actual.push('saved');},
      afterAck:pat=>recordInstallation(endpoint,pat,'claude-code',{request,progress,t:translator('en'),write:()=>{}})});
    assert.deepEqual(actual,['device-authorizations','token','credential','saved','ack',...(enabled?['installed']:[])]);
    assert.equal(progress.memoryOwner,enabled?owner:undefined);
  }
});
