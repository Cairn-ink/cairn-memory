import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

const main = process.env.CAIRN_SETUP_TEST_PACKAGE
  ? join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/handoff/index.mjs')
  : fileURLToPath(new URL('../lib/handoff/index.mjs', import.meta.url));
const owner = '3'.repeat(64);
const request = { to: '@Dot', body: 'synthetic private task', request_id: 'my_task-1' };
const modern = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
};

async function fixture(t, { fallback = false } = {}) {
  const work = createTestWorkspace(t, { prefix: 'cairn-handoff-' });
  const dir = join(work.path, '.cairn-handoff');
  const calls = [], items = new Map(), accounts = new Map();
  let registered = 0, challenge, refreshes = 0, redirect, login = owner;
  const server = createServer(async (req, res) => {
    const send = result => res.end(JSON.stringify(result));
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const headers = req.headers;
    if (req.url === '/api/auth/oauth2/register') {
      const registration = JSON.parse(raw);
      assert.equal(registration.client_name, 'Cairn Handoff');
      assert.equal(registration.token_endpoint_auth_method, 'none');
      redirect = registration.redirect_uris[0];
      assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      registered++;
      return send({ client_id: 'synthetic-client' });
    }
    if (req.url.startsWith('/verify?')) {
      const query = new URL(req.url, origin).searchParams;
      assert.equal(query.get('redirect_uri'), redirect);
      assert.equal(query.get('resource'), origin + '/api/mcp');
      assert.equal(query.get('code_challenge_method'), 'S256');
      challenge = query.get('code_challenge');
      return send({});
    }
    if (req.url === '/api/auth/oauth2/token') {
      const query = new URLSearchParams(raw);
      if (query.get('grant_type') === 'authorization_code') {
        assert.equal(query.get('redirect_uri'), redirect);
        assert.equal(query.get('code'), 'demo-code');
        assert.equal(createHash('sha256').update(query.get('code_verifier')).digest('base64url'), challenge);
      } else {
        assert.equal(query.get('refresh_token'), 'demo-refresh-' + refreshes);
        refreshes++;
      }
      const access = 'demo-access-' + registered;
      accounts.set('Bearer ' + access, login);
      return send({ access_token: access, refresh_token: 'demo-refresh-' + refreshes, expires_in: 3600 });
    }
    if (req.url.startsWith('/connect?')) { fallback = false; return send({}); }
    assert.equal(req.url, '/api/mcp');
    assert.ok(accounts.has(headers.authorization));
    const frame = JSON.parse(raw);
    const rpc = result => send({ jsonrpc: '2.0', id: frame.id, result });
    if (frame.method === 'tools/list') return rpc({ tools: [{ name: fallback ? 'handoff_connect' : 'handoff_send' }] });
    const { name, arguments: args } = frame.params;
    if (name === 'handoff_connect') {
      const url = origin + '/connect?ai=handoff&connection=' + 'ab'.repeat(12);
      return rpc({ structuredContent: { url, code: 'ababab' } });
    }
    const thread = headers['x-cairn-handoff'];
    assert.match(thread, /^[a-f0-9]{64}$/);
    calls.push({ name, args, thread, source: headers['x-cairn-handoff-client'] });
    if (name === 'handoff_agents') return rpc({ structuredContent: { agents: ['dot'], owner: accounts.get(headers.authorization) } });
    let row = items.get(args.id);
    if (name === 'handoff_send') {
      row = [...items.values()].find(x => x.thread === thread && x.request === args.request_id);
      if (!row) {
        row = { id: randomUUID(), thread, request: args.request_id, status: 'queued', to: 'dot',
          createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 604800000).toISOString() };
        items.set(row.id, row);
      }
    }
    assert.equal(row.thread, thread);
    if (name === 'handoff_cancel') row.status = 'cancelled';
    return rpc({ structuredContent: row });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  work.defer(() => new Promise(resolve => server.close(resolve)));

  async function run(args, lines) {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], {
      cwd: work.path, env: { ...process.env, HOME: work.path, USERPROFILE: work.path }, timeout: 12000,
    });
    const out = new Response(child.stdout).text(), err = new Response(child.stderr).text();
    child.stdin.end(lines.map(x => JSON.stringify(x)).join('\n') + '\n');
    const [exit] = await once(child, 'close');
    assert.equal(exit, 0, await err);
    const text = await out;
    assert.doesNotMatch(text, /demo-access|demo-refresh|synthetic private task/);
    return text.trim() ? text.trim().split('\n').map(x => JSON.parse(x)) : [];
  }
  async function setup({ account = owner, deny = false, wrongOrigin = false, reauthorize = false, reuse = false } = {}) {
    const text = [
      'import { connect, status } from ' + JSON.stringify(pathToFileURL(main).href),
      'import assert from "node:assert/strict"',
      'const open = async url => {',
      '  const target = new URL(url)',
      '  if (target.pathname === "/connect") { await fetch(url); return }',
      '  await fetch(target.origin + "/verify" + target.search)',
      '  const reply = new URL(target.searchParams.get("redirect_uri"))',
      '  reply.searchParams.set("iss",target.origin)',
      '  reply.searchParams.set("state","wrong-state")',
      '  assert.equal((await fetch(reply)).status,400)',
      '  reply.searchParams.set("state",target.searchParams.get("state"))',
      '  reply.searchParams.set(' + (deny ? '"error","access_denied"' : '"code","demo-code"') + ')',
      '  await fetch(reply)',
      '}',
      'let error',
      'try { await connect({clients:["codex","claude"], locale:"en", note:()=>{}, open, reauthorize:' +
        reauthorize + ',confirmReuse:async()=>' + reuse + ',origin:' +
        JSON.stringify(wrongOrigin ? 'http://127.0.0.1:1' : origin) + ',owner:' + JSON.stringify(account) + '}) }',
      'catch (e) {error=e.code || e.name}',
      'console.log(JSON.stringify({error,ready:status("codex") && status("claude")}))',
    ].join('\n');
    return (await run(['--input-type=module', '-e', text], []))[0];
  }
  async function frame(client, method, params) {
    const [answer] = await run([main, 'serve', client], [{ id: 1, jsonrpc: '2.0', method, params }]);
    assert.equal(answer.id, 1);
    return answer;
  }
  const tool = async (client, meta, name, args) =>
    (await frame(client, 'tools/call', { name, arguments: args, _meta: meta })).result;
  async function hook(client, session, event, use = '', tool = 'handoff_send') {
    return run([main, 'hook', client, event], [{ hook_event_name: event, session_id: session,
      tool_use_id: use, tool_name: 'mcp__cairn_handoff__' + tool, tool_input: request }]);
  }
  function finish(id, reply) { Object.assign(items.get(id), { status: 'replied', reply }); }
  async function expire() {
    const state = new URL('./state.mjs', pathToFileURL(main));
    await run(['--input-type=module', '-e',
      'import { updateGrant } from ' + JSON.stringify(state.href) + '; await updateGrant(g => ({...g,until:0}))'], []);
  }
  return { calls, dir, origin, setup, frame, tool, hook, finish, expire, run, loginAs: value => { login = value; },
    registered: () => registered, refreshes: () => refreshes };
}

test('desktop profiles without CLIs require opt-in, do not report memory and keep existing settings', async t => {
  const f = await fixture(t);
  const entry = new URL('../setup.mjs', pathToFileURL(main)).href;
  const program = `
    import { main } from ${JSON.stringify(entry)};
    import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    import { join } from 'node:path';
    const home=process.cwd();
    Object.assign(process.env,{ PATH:home, CODEX_HOME:join(home,'.codex'), CLAUDE_CONFIG_DIR:join(home,'.claude') });
    const args=['setup','--cloud','--handoff','--lang','en','--endpoint',${JSON.stringify(f.origin)}];
    let calls=0;
    const output=[];
    const run=(flags,answer)=>main([...args,...flags],{
      interactive:true,write:line=>output.push(line),prompt:async()=>answer,
      browse:async (_,url)=>{
        calls++;
        const target=new URL(url);
        await fetch(target.origin+'/verify'+target.search);
        const callback=new URL(target.searchParams.get('redirect_uri'));
        callback.searchParams.set('iss',target.origin);
        callback.searchParams.set('state',target.searchParams.get('state'));
        callback.searchParams.set('code','demo-code');
        assert.equal((await fetch(callback)).status,200);
      }
    });
    assert.equal(await run(['--client','codex','--dry-run'],'n'),2);
    mkdirSync('.codex',{mode:0o700});
    mkdirSync('.claude',{mode:0o700});
    const original='model = "example"';
    writeFileSync('.codex/config.toml',original);
    writeFileSync('.claude/settings.json','{}');
    const report=async lang=>{
      const lines=[];
      assert.equal(await main(['status','--lang',lang],{write:line=>lines.push(line)}),0);
      return lines.join(' ');
    };
    const before=await report('en');
    assert.ok(before.includes('Codex: not installed (command not found)'));
    assert.ok(before.includes('Claude Code: not installed (command not found)'));
    assert.equal(await run(['--dry-run'],'n'),0);
    assert.equal(await run(['--client','codex'],'n'),0);
    assert.equal(calls,0);
    assert.equal(readFileSync('.codex/config.toml','utf8'),original);
    assert.equal(await run([],'y'),0,output.join(' '));
    assert.equal(calls,1);
    assert.match(output.join(' '),/desktop profile/);
    assert.match(readFileSync('.codex/config.toml','utf8'),/cairn_handoff/);
    assert.ok(JSON.parse(readFileSync('.claude/.claude.json')).mcpServers.cairn_handoff);
    assert.equal(existsSync('.codex/cairn/installation.json'),false);
    const after=await report('en');
    for (const client of ['Claude Code','Codex']) {
      assert.ok(after.includes('CLI for '+client+': not installed or not on PATH.'));
      assert.ok(after.includes(client+' temporary tasks configured locally.'));
    }
    writeFileSync('.codex/config.toml',original);
    const mixed=await report('zh');
    assert.ok(mixed.includes('找不到 Claude Code 的命令列工具。'));
    assert.ok(mixed.includes('Codex：沒有安裝（找不到指令）'));
    console.log(JSON.stringify({calls}));
  `;
  assert.deepEqual(await f.run(['--input-type=module','-e',program],[]),[{calls:1}]);
});

test('one dedicated PKCE approval for both clients, optional fallback and account verification', async t => {
  const f = await fixture(t, { fallback: true });
  assert.deepEqual(await f.setup({ deny: true }), { error: 'handoff_denied', ready: false });
  assert.deepEqual(await f.setup({ account: 'b'.repeat(64) }), { error: 'handoff_account', ready: false });
  assert.deepEqual(await f.setup(), { ready: true });
  assert.deepEqual(await f.setup(), { ready: true });
  assert.equal(f.registered(), 3);
  assert.deepEqual(await f.setup({ wrongOrigin: true }), { error: 'handoff_origin', ready: true });
  if (process.platform !== 'win32') assert.equal(statSync(join(f.dir, 'auth.sqlite')).mode & 0o077, 0);
});

test('only explicit reauthorization replaces a different account and preserves verified same-account routes', async t => {
  const f = await fixture(t);
  const account = 'b'.repeat(64);
  const send = async () => (await f.tool('codex', { threadId:'A' }, 'handoff_send', request)).structuredContent.id;
  assert.deepEqual(await f.setup(), { ready: true });
  const first = await send();
  assert.deepEqual(await f.setup({ reauthorize: true }), { ready: true });
  assert.deepEqual(await f.setup({ account: null }), { error: 'handoff_account', ready: true });
  assert.deepEqual(await f.setup({ account: null, reuse: true }), { ready: true });
  f.loginAs(account);
  assert.deepEqual(await f.setup({ account }), { error: 'handoff_account', ready: true });
  assert.equal(f.registered(), 1);
  assert.deepEqual(await f.setup({ account, reauthorize: true, deny: true }), { error: 'handoff_denied', ready: true });
  assert.equal(await send(), first);
  assert.deepEqual(await f.setup({ account, reauthorize: true }), { ready: true });
  assert.equal(f.registered(), 3);
  assert.notEqual(await send(), first);
  assert.ok((await f.tool('codex', { threadId:'A' }, 'handoff_get', {id:first})).isError);
});

test('only send allows time for the gateway cold start', async t => {
  const f = await fixture(t);
  const script = [
    'import { invoke } from ' + JSON.stringify(new URL('./cloud.mjs',pathToFileURL(main)).href),
    'const deadlines = [], timeout = AbortSignal.timeout',
    'AbortSignal.timeout = ms => { deadlines.push(ms); return timeout(ms) }',
    'globalThis.fetch = async () => Response.json({id:1,result:{structuredContent:{}}})',
    'const grant = {origin:"https://synthetic.invalid",until:Date.now()+60000}',
    'for (const name of ["handoff_send","handoff_get","handoff_agents","handoff_cancel"])',
    '  await invoke(grant,"a".repeat(64),name,{})',
    'console.log(JSON.stringify(deadlines))',
  ].join('\n');
  const [deadlines] = await f.run(['--input-type=module','-e',script], []);
  assert.deepEqual(deadlines,[24000,9000,9000,9000]);
});

test('Codex routes reverse-order replies to original threads across restarts, without caching contents', async t => {
  const f = await fixture(t);
  assert.ok((await f.setup()).ready);
  for (const method of ['server/discover', 'tools/list']) {
    const { result } = await f.frame('codex', method, { _meta: modern });
    assert.equal(result.resultType, 'complete');
    assert.equal(result.ttlMs, 0);
    assert.equal(result.cacheScope, 'private');
    assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'cairn_handoff');
  }
  const call = (threadId, name = 'handoff_send', args = request) => f.tool('codex', { threadId }, name, args);
  assert.deepEqual((await call('A', 'handoff_agents', {})).structuredContent, { agents: ['dot'] });
  await f.expire();
  const [a, b] = await Promise.all([call('A'), call('B')]);
  assert.equal(f.refreshes(), 1);
  const aid = { id: a.structuredContent.id }, bid = { id: b.structuredContent.id };
  assert.notEqual(aid.id, bid.id);
  assert.equal((await call('A')).structuredContent.id, aid.id);
  const before = f.calls.length;
  assert.ok((await call('B', 'handoff_get', aid)).isError);
  assert.ok((await call('A', 'handoff_cancel', bid)).isError);
  assert.ok((await call(undefined)).isError);
  assert.ok((await call('A', 'handoff_send', { ...request, threadId: 'B' })).isError);
  assert.equal(f.calls.length, before);
  f.finish(bid.id, 'private B');
  const [notice] = await f.hook('codex', 'B', 'PostToolUse');
  assert.ok(notice.hookSpecificOutput.additionalContext.includes(bid.id));
  assert.doesNotMatch(JSON.stringify(notice), /private B/);
  assert.deepEqual(await f.hook('codex', 'A', 'UserPromptSubmit'), []);
  f.finish(aid.id, 'private A');
  assert.equal((await call('B', 'handoff_get', bid)).structuredContent.reply, 'private B');
  const [resume] = await f.hook('codex', 'A', 'UserPromptSubmit');
  assert.ok(resume.hookSpecificOutput.additionalContext.includes(aid.id));
  assert.equal((await call('A', 'handoff_get', aid)).structuredContent.reply, 'private A');
  assert.deepEqual(await f.hook('codex', 'A', 'UserPromptSubmit'), []);
  const third = (await call('A', 'handoff_send', { ...request, request_id: 'cancelled' })).structuredContent;
  assert.equal((await call('A', 'handoff_cancel', { id: third.id })).structuredContent.status, 'cancelled');
  const contents = readFileSync(join(f.dir, 'receipts.sqlite')).toString();
  assert.doesNotMatch(contents, /private [AB]|synthetic private task|demo-access/);
});

test('Claude binds one tool use to a session and only emits a neutral MCP Task after negotiation', async t => {
  const f = await fixture(t);
  assert.ok((await f.setup()).ready);
  const call = (use, name = 'handoff_send', args = request, extra = {}) =>
    f.tool('claude', { 'claudecode/toolUseId': use, ...extra }, name, args);
  assert.equal((await call('missing')).isError, true);
  await f.hook('claude', 'A', 'PreToolUse', 'collision');
  await f.hook('claude', 'B', 'PreToolUse', 'collision');
  assert.ok((await call('collision')).isError);
  await f.hook('claude', 'A', 'PreToolUse', 'first');
  const send = await call('first');
  assert.equal(send.structuredContent.status, 'queued');
  assert.ok((await call('first')).isError);
  await f.hook('claude', 'A', 'PreToolUse', 'monitor');
  const queued = await call('monitor', 'handoff_send', request, modern);
  assert.equal(queued.resultType, 'task');
  const get = () => f.frame('claude', 'tasks/get', { taskId: queued.taskId, _meta: modern });
  assert.equal((await get()).result.status, 'working');
  const id = send.structuredContent.id;
  f.finish(id, 'private answer');
  const completed = (await get()).result;
  assert.equal(completed.status, 'completed');
  assert.ok(completed.result.content[0].text.includes(id));
  assert.doesNotMatch(JSON.stringify(completed), /private answer/);
  await f.hook('claude', 'B', 'PreToolUse', 'wrong', 'handoff_get');
  assert.ok((await call('wrong', 'handoff_get', { id })).isError);
  await f.hook('claude', 'A', 'PreToolUse', 'correct', 'handoff_get');
  assert.equal((await call('correct', 'handoff_get', { id })).structuredContent.reply, 'private answer');
});

test('first Claude background send returns a usable task handle only in the originating conversation', async t => {
  const f = await fixture(t);
  assert.ok((await f.setup()).ready);
  async function call(session, name, args) {
    const use = randomUUID();
    await f.hook('claude', session, 'PreToolUse', use, name);
    return f.tool('claude', { ...modern, 'claudecode/toolUseId': use }, name, args);
  }
  const sent = await call('A', 'handoff_send', request);
  assert.equal(sent.resultType, 'task');
  assert.equal(sent.status, 'working');
  const handle = { id: sent.taskId };
  const count = f.calls.length;
  for (const name of ['handoff_get', 'handoff_cancel']) {
    assert.equal((await call('B', name, handle)).structuredContent.error, 'not_found');
  }
  assert.equal(f.calls.length, count);

  const pending = (await call('A', 'handoff_get', handle)).structuredContent;
  assert.equal(pending.status, 'queued');
  assert.notEqual(pending.id, sent.taskId);
  assert.deepEqual(f.calls.at(-1).args, { id: pending.id });
  const watch = { taskId: sent.taskId, _meta: modern };
  await f.frame('claude', 'tasks/cancel', watch);
  assert.equal((await f.frame('claude', 'tasks/get', watch)).result.status, 'cancelled');
  assert.equal((await call('A', 'handoff_get', handle)).structuredContent.status, 'queued');
  assert.equal((await call('A', 'handoff_cancel', handle)).structuredContent.status, 'cancelled');
  assert.deepEqual(f.calls.at(-1).args, { id: pending.id });
  assert.equal((await call('A', 'handoff_get', { id: pending.id })).structuredContent.status, 'cancelled');
});

test('only sends carry a host hint, independent of the opaque route and model arguments', async t => {
  const f = await fixture(t);
  assert.ok((await f.setup()).ready);
  const { result } = await f.frame('codex', 'tools/list', {});
  const send = result.tools.find(tool => tool.name === 'handoff_send');
  assert.deepEqual(send.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  assert.deepEqual(Object.keys(send.inputSchema.properties), ['to', 'body', 'request_id']);
  const before = f.calls.length;
  assert.ok((await f.tool('codex', { threadId: 'A' }, 'handoff_send', { ...request, client: 'claude' })).isError);
  assert.equal(f.calls.length, before);
  const task = await f.tool('codex', { threadId: 'A' }, 'handoff_send', request);
  await f.hook('claude', 'A', 'PreToolUse', 'test-send');
  await f.tool('claude', { 'claudecode/toolUseId': 'test-send' }, 'handoff_send', request);
  await f.tool('codex', { threadId: 'A' }, 'handoff_get', { id: task.structuredContent.id });
  const [codex, claude, lookup] = f.calls.slice(before);
  assert.equal(codex.source, 'codex');
  assert.equal(claude.source, 'claude-code');
  assert.notEqual(codex.thread, claude.thread);
  assert.equal(lookup.thread, codex.thread);
  assert.equal(lookup.source, undefined);
  assert.equal(f.calls.filter(c => c.name !== 'handoff_send').every(c => !c.source), true);
});

test('Codex checks delayed answers with backoff, then recovers a half-hour reply on resume', async t => {
  const f = await fixture(t);
  assert.ok((await f.setup()).ready);
  const task = (await f.tool('codex', { threadId: 'A' }, 'handoff_send', request)).structuredContent;
  // Simulate time in the isolated hook process. Only the task id reaches the
  // notice, even when a real host would queue it until the next prompt.
  const script = `
    import assert from 'node:assert/strict';
    import { hook } from ${JSON.stringify(new URL('./server.mjs', pathToFileURL(main)).href)};
    const task = ${JSON.stringify(task)};
    let clock = Date.now(), start, due, checks;
    Date.now = () => clock;
    globalThis.fetch = async (_, init) => {
      const call = JSON.parse(init.body).params;
      assert.equal(call.name, 'handoff_get');
      assert.equal(call.arguments.id, task.id);
      checks++;
      const status = clock - start >= due ? 'replied' : 'read';
      return Response.json({ id: 1, result: { structuredContent: { ...task, status, reply: 'synthetic private answer' } } });
    };
    const post = { hook_event_name: 'PostToolUse', session_id: 'A',
      tool_name: 'mcp__cairn_handoff__handoff_send', tool_input: { request_id: ${JSON.stringify(request.request_id)} } };
    for (due of [60_000, 282_000, 300_000, 1_800_000]) {
      start = clock;
      checks = 0;
      const notice = await hook('codex', 'PostToolUse', post, async ms => { clock += ms; });
      assert.ok(checks > 0 && checks <= 12);
      assert.ok(clock - start <= 360_000);
      if (due < 1_800_000) {
        assert.ok(clock - start >= due);
        assert.ok(notice.hookSpecificOutput.additionalContext.includes(task.id));
        assert.doesNotMatch(JSON.stringify(notice), /synthetic private answer/);
      } else {
        assert.equal(notice, undefined);
        clock = start + due;
        const resumed = await hook('codex', 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'A' });
        assert.ok(resumed.hookSpecificOutput.additionalContext.includes(task.id));
      }
    }
  `;
  await f.run(['--input-type=module', '-e', script], []);
});

test('resume looks past a slow task, rotates a bounded batch and only acknowledges explicit retrieval', async t => {
  const f = await fixture(t);
  assert.ok((await f.setup()).ready);
  const ids = [];
  for (const n of [1, 2, 3, 4]) {
    const sent = await f.tool('codex', { threadId: 'A' }, 'handoff_send', { ...request, request_id: 'handoff-' + n });
    ids.push(sent.structuredContent.id);
  }
  f.finish(ids[3], 'private fourth answer');
  f.finish(ids[1], 'private second answer');
  const before = f.calls.length;
  assert.deepEqual(await f.hook('codex', 'B', 'UserPromptSubmit'), []);
  assert.equal(f.calls.length, before);
  const [first] = await f.hook('codex', 'A', 'UserPromptSubmit');
  assert.deepEqual(f.calls.slice(before).map(c => c.args.id), ids.slice(0, 3));
  assert.ok(first.hookSpecificOutput.additionalContext.includes(ids[1]));
  assert.doesNotMatch(JSON.stringify(first), /private/);
  const [resume] = await f.hook('codex', 'A', 'UserPromptSubmit');
  assert.equal(f.calls[before + 3].args.id, ids[3]);
  assert.ok(resume.hookSpecificOutput.additionalContext.includes(ids[3]));
  for (const id of [ids[1], ids[3]]) {
    const got = await f.tool('codex', { threadId: 'A' }, 'handoff_get', { id });
    assert.equal(got.structuredContent.status, 'replied');
  }
  assert.deepEqual(await f.hook('codex', 'A', 'UserPromptSubmit'), []);
  assert.ok(f.calls.every(c => c.name.startsWith('handoff_')));
});

test('handoff upgrades keep other hooks at their original positions', async t => {
  const { writeFile } = await import('node:fs/promises');
  const { installHandoff, showHandoffStatus } = await import(new URL('../handoff-install.mjs', pathToFileURL(main)));
  const { translator } = await import(new URL('../messages.mjs', pathToFileURL(main)));
  const { path: home } = createTestWorkspace(t, { prefix: 'handoff-positions-' });
  const ctx = { home, env: {}, clients: ['codex', 'claude'], authorize: async () => {} };
  await installHandoff(ctx);
  const expected = new Map();
  for (const path of [join(home, '.codex', 'hooks.json'), join(home, '.claude', 'settings.json')]) {
    const { hooks } = JSON.parse(readFileSync(path, 'utf8'));
    const sibling = { type: 'command', command: 'synthetic-user-hook' };
    const empty = { hooks: [] };
    const memory = { hooks: [{ type: 'command', command: 'synthetic-memory-hook' }] };
    const [prompt] = hooks.UserPromptSubmit;
    const [post] = hooks.PostToolUse;
    hooks.UserPromptSubmit = [empty, prompt, memory];
    hooks.PostToolUse = [memory, { ...post, hooks: [sibling, ...post.hooks, sibling] }, memory];
    // A customized group must never lend its matcher to our managed hook.
    if (hooks.PreToolUse) {
      const [before] = hooks.PreToolUse;
      const other = { matcher: 'other', hooks: [sibling] };
      hooks.PreToolUse = [other, before, other];
    }
    expected.set(path, { hooks: structuredClone(hooks) });
    if (hooks.PreToolUse) {
      const [other, before] = hooks.PreToolUse;
      hooks.PreToolUse = [{ ...other, hooks: [sibling, ...before.hooks, sibling] }];
    }
    post.hooks[0].timeout = 1;
    hooks.UserPromptSubmit.push(prompt);
    hooks.PostToolUse.push(post);
    await writeFile(path, JSON.stringify({ hooks }));
  }
  await installHandoff(ctx);
  const read = path => readFileSync(path, 'utf8');
  for (const [path, value] of expected) assert.deepEqual(JSON.parse(read(path)), value);
  const snapshots = [...expected.keys()].map(read);
  await installHandoff(ctx);
  assert.deepEqual([...expected.keys()].map(read), snapshots);
  const report = [];
  await showHandoffStatus({ ...ctx, saved: () => true, t: translator('en'), write: text => report.push(text) });
  assert.equal(report.length, 2);
  for (const line of report) assert.match(line, /configured locally/);
});

test('setup gives a plain-language first question and runnable handoff repair command', async () => {
  const { translator } = await import(new URL('../messages.mjs', pathToFileURL(main)));
  for (const [lang, question] of [['zh', 'Cairn 可以交辦給誰？'], ['en', 'Who can I send a task to through Cairn?']]) {
    const t = key => translator(lang)(key, { client: 'Codex' });
    assert.ok(t('handoff_ready').includes(question));
    assert.doesNotMatch(t('handoff_ready'), /room_send|handoff_/);
    for (const key of ['handoff_missing', 'handoff_check', 'handoff_option'])
      assert.ok(t(key).includes('npx @cairn-ink/memory@latest setup --cloud --handoff'), key);
  }
});
