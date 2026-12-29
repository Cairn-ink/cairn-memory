import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  await installHandoff({...ctx,clients:['claude'],authorize:async()=>{await writeFile(path,'{"edit":true}');}});
  assert.equal(JSON.parse(await readFile(path,'utf8')).edit,true);
  if (process.platform !== 'win32') {
    await mkdir(ctx.env.CODEX_HOME);
    await symlink(path,join(ctx.env.CODEX_HOME,'hooks.json'));
    await assert.rejects(installHandoff({...ctx,authorize:async()=>{attempted=true;}}));
    assert.equal(attempted,false);
  }
});

test('Codex inline MCP tables are refused before approval or any host changes', async t => {
  const ctx = fixture(t);
  await mkdir(ctx.env.CODEX_HOME);
  const path = join(ctx.env.CODEX_HOME, 'config.toml');
  let approvals = 0;
  for (const key of ['mcp_servers', '"mcp_servers"', "'mcp_servers'", '"\\u006dcp_servers"', '"\\U0000006dcp_servers"']) {
    const original = 'model = "example"\r\n\t' + key + ' \t= {} # sealed\r\n';
    await writeFile(path, original);
    await assert.rejects(installHandoff({ ...ctx, authorize: async () => { approvals++; } }));
    assert.equal(approvals, 0);
    assert.equal(await readFile(path, 'utf8'), original);
    assert.deepEqual(await readdir(ctx.env.CODEX_HOME), ['config.toml']);
  }
});

test('failed setup keeps the original login, preserves rotations and respects concurrent account changes', t => {
  const { home } = fixture(t);
  // Isolate the real SQLite store and the fake OAuth issuer from the test runner.
  const script = `
    import assert from 'node:assert/strict';
    import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
    import { installHandoff } from ${JSON.stringify(installer.href)};
    import { readGrant, updateGrant } from ${JSON.stringify(new URL('./handoff/state.mjs', installer).href)};
    const first = 'a'.repeat(64), second = 'b'.repeat(64), winner = 'c'.repeat(64);
    const origin = 'https://synthetic.invalid';
    const options = { origin, clients: ['claude', 'codex'], env: {}, reauthorize: true, open };
    await mkdir('.codex');
    const file = '.codex/config.toml';
    await writeFile(file, 'model = "initial"');
    await updateGrant(() => ({ key: first, clients: ['claude'], origin, clientId: 'old',
      access: 'expired', refresh: 'original', until: 0 }));
    const local = globalThis.fetch;
    async function open(url) {
      const params = new URL(url).searchParams;
      const callback = new URL(params.get('redirect_uri'));
      assert.equal(callback.hostname, '127.0.0.1');
      callback.search = new URLSearchParams({ state: params.get('state'), iss: origin, code: 'test' });
      assert.ok((await local(callback)).ok);
    }
    let duringApproval = () => writeFile(file, 'model = "edited"');
    globalThis.fetch = async (url, { headers, body }) => {
      assert.equal(new URL(url).origin, origin);
      if (url.endsWith('/register')) return Response.json({ client_id: 'new' });
      if (url.endsWith('/token')) {
        const rotating = body.get('grant_type') === 'refresh_token';
        if (rotating) assert.equal(body.get('refresh_token'), 'original');
        return Response.json({ access_token: rotating ? 'old' : 'new',
          refresh_token: rotating ? 'rotated' : 'replacement', expires_in: 3600 });
      }
      const { method } = JSON.parse(body);
      const owner = headers.Authorization === 'Bearer old' ? first : second;
      if (method === 'tools/call' && owner === second) await duringApproval();
      return Response.json({ id: 1, result: method === 'tools/list' ? { tools: [{ name: 'handoff_send' }] }
        : { structuredContent: { agents: ['dot'], owner } } });
    };
    await assert.rejects(installHandoff({ ...options, owner: second }));
    assert.equal(readGrant().key, first);
    assert.equal(readGrant().refresh, 'rotated');
    assert.equal(readGrant('codex'), undefined);
    assert.equal(await readFile(file, 'utf8'), 'model = "edited"');
    assert.ok(!(await readdir('.')).includes('.claude.json'));

    duringApproval = () => updateGrant(g => ({ ...g, key: winner }));
    await assert.rejects(installHandoff({ ...options, owner: second }));
    assert.equal(readGrant().key, winner);
    assert.equal(await readFile(file, 'utf8'), 'model = "edited"');
    assert.deepEqual(await readdir('.codex'), ['config.toml']);
    assert.ok(!(await readdir('.')).includes('.claude.json'));
    duringApproval = () => {};
    await installHandoff({ ...options, owner: second, clients: ['claude'] });
    const active = readGrant('claude');
    assert.equal(active.refresh, 'replacement');
    assert.notEqual(active.key, winner);
    assert.equal(readGrant('codex'), undefined);
    duringApproval = () => updateGrant(g => ({ ...g, refresh: 'newer' }));
    await installHandoff({ ...options, owner: second, clients: ['codex'] });
    assert.equal(readGrant('codex').refresh, 'newer');
    assert.equal(readGrant('claude').key, active.key);
  `;
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script],
    { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 12000 });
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

test('a failed installation report preserves cloud login and adds only the safe warning', async t => {
  const { wrapLine } = await import(new URL('./output.mjs', installer));
  const { assertFixtureClients, fixtureBinaryGuard } = await import('./fixture-clients.mjs');
  const fake = await readFile(new URL('./fake-claude.mjs', import.meta.url), 'utf8');
  const endpoint = 'https://synthetic.invalid';
  const expires = new Date(Date.now() + 180000).toISOString();
  const warning = wrapLine(translator('en')('installation_unverified'));

  async function setup(outcome) {
    const { home } = fixture(t);
    const env = { HOME: home, USERPROFILE: home, PATH: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
      FAKE_STATE: join(home, 'state.json'), FAKE_CALLS: join(home, 'calls.jsonl') };
    await writeFile(join(home, 'claude'), `#!${process.execPath}\n${fixtureBinaryGuard(home)}${fake}`, { mode: 0o755 });
    await writeFile(env.FAKE_STATE, '{}');
    assertFixtureClients(env, home);
    // Isolate both CLI discovery and the installer's home, including module-level defaults.
    const script = `
      import { main } from ${JSON.stringify(new URL('./setup.mjs', installer).href)};
      import { AuthError } from ${JSON.stringify(new URL('./errors.mjs', installer).href)};
      import assert from 'node:assert/strict';
      const endpoint = ${JSON.stringify(endpoint)}, expires = ${JSON.stringify(expires)};
      const outcome = ${JSON.stringify(outcome)};
      const token = 'synthetic-device-pat', raw = 'synthetic-transport-detail', opaque = 'b'.repeat(43);
      const output = [], calls = [];
      let reportTimeout;
      async function request(url, options) {
        const route = url.pathname.split('/').pop();
        calls.push(route);
        switch (route) {
          case 'device-authorizations': return { status: 200, value: { request_id: 'test', device_code: opaque,
            user_code: 'ABCD-EFGH', verification_uri: endpoint + '/device', expires_in: 60, interval: 5 } };
          case 'token': return { status: 200, value: { access_token: token, token_type: 'Bearer',
            scope: 'memory:capture memory:recall', expires_at: expires, token_id: 'synthetic',
            delivery_receipt: opaque, ack_deadline: expires } };
          case 'credential': return { status: 200, installation: true, value: { valid: true, token_id: 'synthetic',
            scopes: ['memory:capture', 'memory:recall'], expires_at: expires } };
          case 'ack': return { status: 200, value: { delivered: true } };
          case 'installed':
            reportTimeout = options.timeout;
            if (outcome === 'throw') throw new Error(raw + ' ' + token);
            // requestJSON maps its deadline to a transient AuthError.
            if (outcome === 'timeout') throw new AuthError('transient');
            return { status: outcome, value: outcome === 200
              ? { installed: true, owner: 'a'.repeat(64) } : { error: raw, detail: token } };
          default: throw new Error('unexpected route');
        }
      }
      const code = await main(['setup', '--cloud', '--client', 'claude', '--lang', 'en', '--endpoint', endpoint,
        '--no-browser', '--no-clipboard'], { interactive: true, write: line => output.push(line),
        prompt: async () => '', authOptions: { request, tty: false, now: () => 0, sleep: async () => {} } });
      assert.equal(code, 0, String(outcome));
      assert.deepEqual(calls, ['device-authorizations', 'token', 'credential', 'ack', 'installed']);
      assert.equal(reportTimeout, 3000);
      assert.ok(!output.some(line => line.includes(token) || line.includes(raw)));
      process.stdout.write(JSON.stringify(output));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script],
      { cwd: home, env, encoding: 'utf8', timeout: 15000 });
    const saved = JSON.parse(await readFile(env.FAKE_STATE, 'utf8'));
    assert.equal(saved.configured, true);
    assert.equal(saved.tokenReceived, true);
    assert.equal(saved.endpoint, endpoint);
    return JSON.parse(output);
  }

  const success = await setup(200);
  assert.ok(!success.includes(warning[0]));
  for (const outcome of [403, 503, 'throw', 'timeout']) {
    const output = await setup(outcome);
    const index = output.indexOf(warning[0]);
    assert.notEqual(index, -1, String(outcome));
    assert.deepEqual(output.splice(index, warning.length), warning);
    assert.deepEqual(output, success, String(outcome));
  }
});
