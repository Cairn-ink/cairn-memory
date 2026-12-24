import runTest from 'node:test';
const test = process.env.CAIRN_SETUP_TEST_GROUP ? () => {} : runTest;
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir, chmod, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { fakeAuthServer, secret } from './fake-auth-server.mjs';
import { wireChild } from './http-wire.mjs';
import { readInstallation } from '../runtime/integrations/codex/installed-state.mjs';
import { clientProjectId, opaqueProjectId } from '../runtime/integrations/client/pairing.mjs';
import { SERDE_MARKERS } from '../../../integrations/codex/schema-evidence.mjs';

export async function fixture(t, { claude = true, codex = true, qualified = true, auth = {}, legacyKey = false, codexHomeRelative = '.codex' } = {}) {
  const ws = createTestWorkspace(t, { prefix: 'both-clients-' });
  const home = join(ws.path, 'home'), bin = join(ws.path, 'bin');
  await mkdir(home, { mode: 0o700 }); await mkdir(bin);
  const codexHome = join(home, codexHomeRelative);
  const neutralParent = join(ws.path, 'neutral'), fallbackParent = join(ws.path, 'fallback');
  await mkdir(neutralParent); await mkdir(fallbackParent);
  const defaultInspection = { fallbackParent, managedPaths: [] };
  const profileRoot = join(home, '.claude/plugins/data/cairn-memory-cairn-memory');
  let originalId;
  if (legacyKey) {
    await mkdir(profileRoot, { recursive: true, mode: 0o700 });
    originalId = await opaqueProjectId(profileRoot, '/synthetic/project', { home });
  }
  const claudeState = join(ws.path, 'claude.json'), codexState = join(ws.path, 'codex.json');
  const claudeCalls = join(ws.path, 'claude.jsonl'), codexCalls = join(ws.path, 'codex.jsonl'), allCalls = join(ws.path, 'all-calls.jsonl');
  await writeFile(allCalls, '');
  await writeFile(claudeState, '{}'); await writeFile(claudeCalls, ''); await writeFile(codexCalls, '');
  await writeFile(codexState, JSON.stringify({ version: '0.160.1',
    formatEvidence: fileURLToPath(new URL('../../../integrations/codex/test/fixtures/', import.meta.url)) }));
  async function addClaude() {
    await writeFile(join(bin, 'claude'), `#!${process.execPath}\n${fixtureBinaryGuard(ws.path)}process.env.FAKE_STATE=${JSON.stringify(claudeState)};process.env.FAKE_CALLS=${JSON.stringify(claudeCalls)};\n` +
      await readFile(new URL('./fake-claude.mjs', import.meta.url), 'utf8'), { mode: 0o755 });
  }
  async function addCodex() {
    const evidence = JSON.parse(await readFile(new URL('../../../integrations/codex/test/fixtures/binary-0.160.1/format.json', import.meta.url)));
    // Both collectors inspect this same fake in the immutable-baseline matrix.
    const markers = [...new Set([...evidence.serdeMarkers, ...SERDE_MARKERS])];
    const embedded = qualified ? '\n/*\n' + Object.values(evidence.hooks).map(value => JSON.stringify(value, null, 2)).join('\n') + '\n' + markers.join('\n') + '\n*/\n' : '';
    await writeFile(join(bin, 'codex'), `#!${process.execPath}\n${fixtureBinaryGuard(ws.path)}process.env.FAKE_STATE=${JSON.stringify(codexState)};process.env.FAKE_CALLS=${JSON.stringify(codexCalls)};\n` +
      await readFile(new URL('./fake-codex.mjs', import.meta.url), 'utf8') + embedded, { mode: 0o755 });
  }
  if (claude) await addClaude(); if (codex) await addCodex();
  const server = await fakeAuthServer(t, auth);
  const targetModule = process.env.CAIRN_SETUP_TEST_MODULE || (process.env.CAIRN_SETUP_TEST_PACKAGE ? pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/setup.mjs')).href : new URL('../lib/setup.mjs', import.meta.url).href);
  const harness = join(ws.path, 'harness.mjs');
  const makeHarness = async (targetModule, path, historicalManagedPaths) => writeFile(path, `import{writeSync,writeFileSync}from'node:fs';import fsPromises from'node:fs/promises';import{syncBuiltinESMExports}from'node:module';import{main}from${JSON.stringify(targetModule)};
    import{SetupError}from${JSON.stringify(new URL('./errors.mjs', targetModule).href)};
    import{requestJSON}from${JSON.stringify(new URL('./transport.mjs', targetModule).href)};
    import{installChildWire}from${JSON.stringify(new URL('./http-wire.mjs', import.meta.url).href)};
    // Guard historical libraries that lack the internal fallback seam.
    const mkdtemp=fsPromises.mkdtemp;fsPromises.mkdtemp=(path,...args)=>{if(String(path).startsWith('/tmp/cairn-codex-inspect-'))throw Object.assign(new Error('unowned inspection parent'),{code:'EACCES'});return mkdtemp(path,...args);};
    const historicalManagedPaths=${JSON.stringify(historicalManagedPaths) ?? 'undefined'};
    if(historicalManagedPaths){const lstat=fsPromises.lstat;fsPromises.lstat=(path,...args)=>{
      const index=['/etc/codex/config.toml','/etc/codex/managed_config.toml'].indexOf(path);
      return lstat(index<0?path:historicalManagedPaths[index],...args);};}
    syncBuiltinESMExports();
    const disconnect=installChildWire();let clock=0;const choices=JSON.parse(process.env.TEST_CHOICES);
    if(process.env.TEST_FIXED_NOW){const{default:crypto}=await import('node:crypto');const{syncBuiltinESMExports}=await import('node:module');const uuids=new Map();
      // New versioned runtime copies need extra temporary UUIDs. Keep each
      // caller's deterministic sequence independent, without normalizing any
      // persisted control/identity data in the L06 comparison.
      crypto.randomUUID=()=>{const caller=new Error().stack.split('\\n')[2].trim().split(' ')[1];
        const next=(uuids.get(caller)??0)+1;uuids.set(caller,next);
        const hex=crypto.createHash('sha256').update(caller+':'+next).digest('hex');
        return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20,32);};syncBuiltinESMExports();
      const OriginalDate=Date,stamp=Number(process.env.TEST_FIXED_NOW);
      globalThis.Date=class extends OriginalDate{constructor(...args){super(...(args.length?args:[stamp]));}static now(){return stamp;}};}

    process.exitCode=await main(process.argv.slice(2),{inspection:JSON.parse(process.env.TEST_INSPECTION),disableLocalMode:process.env.TEST_HOSTED_BASELINE==='true',interactive:process.env.TEST_TTY==='true',
      ...(choices.inspectionError ? {inspectCodex:async()=>{throw new SetupError(choices.inspectionError,1,{client:'codex',args:'mcp get cairn --json',code:7});}} : {}),
      ...(choices.windows ? {inspectCodex:async()=>({qualified:false,reason:'codex_windows'})} : {}),
      prompt:async(q,o)=>{writeSync(1, JSON.stringify({prompt:q,secret:Boolean(o?.secret)})+'\\n');
        if(q.includes('Where should memory live?')||q.includes('記憶要存在哪裡'))return choices.mode??'2';
        if(q.includes('Connect Claude Code?')||q.includes('連接 Claude Code？'))return choices.claude??'';
        if(q.includes('Connect Codex')||q.includes('連接 Codex')||q.includes('Add the Cairn')||q.includes('加入 Cairn')||q.includes('automatic memory for Codex')||q.includes('Codex 的自動記憶'))return choices.codex??'yes';
        if(q.includes('Are both closed')||q.includes('都關好了嗎')){if(choices.changeConfig)writeFileSync(process.env.CODEX_HOME+'/config.toml','model = \"changed\"\\n');if(choices.stopCancel)throw new SetupError('input_cancelled',130);return choices.stopped?.shift()??'yes';}
        if(q.includes('Which one should both tools')||q.includes('要統一用哪一個'))return choices.endpointChoice??'';
        if(q.includes('Use the one Claude')||q.includes('要用 Claude')){if(choices.changeKey)writeFileSync(choices.changeKey,choices.keyBytes);return choices.keyChoice??'';}
        if(q.includes('instead?')||q.includes('改用'))return choices.otherKey??'no';
        if(q.includes('Which memory ID')||q.includes('要用哪一份'))return choices.keyNumber??'1';
        if(o?.secret)return ${JSON.stringify(secret)};
        if(q.includes('request cap'))return '100';
        if(q.includes('Press Enter')||q.includes('按 Enter'))return '';
        if(q.includes('OAuth'))return '';
        if(q.includes('確認 Cairn endpoint')||q.includes('Confirm Cairn endpoint'))return ${JSON.stringify(server.endpoint)};
        throw new Error('unexpected prompt');},browse:async()=>{writeSync(1, 'browser opened\\n');},
      authOptions:{now:()=>clock,sleep:async ms=>{clock+=ms;},request:(url,options)=>requestJSON(url,{...options,env:{}}),copy:async()=>false,progress:()=>()=>{}}});disconnect();`);
  await makeHarness(targetModule, harness);
  const installation = join(codexHome, 'cairn/installation.json');
  const lines = async path => (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  async function run({ args = ['setup'], choices = {}, interactive = true, tmpdir, disableLocalMode = true, fixedNow, module,
    inspection = defaultInspection, mapHistoricalManagedPaths = false } = {}) {
    const configured=JSON.parse(await readFile(claudeState,'utf8')).configured;
    const installed=await readInstallation(installation).then(()=>true,()=>false);
    if(args[0]==='setup'&&!args.includes('--local')&&!configured&&!installed&&!args.includes('--endpoint'))args=[...args,'--endpoint',server.endpoint];
    const selectedHarness = module ? join(ws.path, 'historical-harness.mjs') : harness;
    if (mapHistoricalManagedPaths) {
      assert.ok(module, 'Managed-file mapping is restricted to the historical harness');
      assert.equal(inspection.managedPaths.length, 2);
    }
    if (module) await makeHarness(module, selectedHarness, mapHistoricalManagedPaths ? inspection.managedPaths : undefined);
    assertFixtureClients({ PATH: bin }, ws.path);
    const child = spawn(process.execPath, [selectedHarness, ...args], { cwd: ws.path,
      env: { HOME: home, CODEX_HOME: codexHome, PATH: bin, LANG: 'en_US.UTF-8', TMPDIR: tmpdir ?? neutralParent,
        TEST_INSPECTION: JSON.stringify(inspection),
        FAKE_GLOBAL_CALLS: allCalls, TEST_CHOICES: JSON.stringify(choices), TEST_TTY: String(interactive), TEST_HOSTED_BASELINE: String(disableLocalMode), TEST_FIXED_NOW: fixedNow === undefined ? '' : String(fixedNow), CAIRN_MEMORY_HOME: join(home, 'local-memory') }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    wireChild(child, server.server);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    clearTimeout(timer);
    for (const text of [stdout, stderr, await readFile(claudeCalls, 'utf8'), await readFile(codexCalls, 'utf8')]) assert.ok(!text.includes(secret));
    const nativePaths = [join(codexHome, 'cairn/credential.json'), join(codexHome, 'config.toml')];
    const nativeStores = new Set([...nativePaths, ...await Promise.all(nativePaths.map(path => realpath(path).catch(error => {
      if (error.code !== 'ENOENT') throw error; return path;
    })))]);
    const audit = async directory => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await audit(path);
        else if (entry.isFile() && !nativeStores.has(path)) assert.ok(!(await readFile(path, 'utf8')).includes(secret), `extra plaintext credential: ${path}`);
      }
    };
    await audit(home);
    return { code, stdout, stderr, prompts: stdout.split('\n').filter(line => line.startsWith('{"prompt":')).map(JSON.parse) };
  }
  return { setAuth:value=>Object.assign(auth,value), home, bin, codexHome, installation, profileRoot, originalId, server, run, addClaude, addCodex, scratch: ws.path, neutralParent, fallbackParent, inspection: defaultInspection,
    setClaudeState: value => writeFile(claudeState, JSON.stringify(value)),
    setCodexState: async value => writeFile(codexState, JSON.stringify({ ...JSON.parse(await readFile(codexState, 'utf8')), ...value })),
    claudeState: () => readFile(claudeState, 'utf8').then(JSON.parse),
    orderedCalls: () => lines(allCalls),
    calls: async () => ({ claude: await lines(claudeCalls), codex: await lines(codexCalls) }) };
}

export async function assertPaired(f) {
  const installed = await readInstallation(f.installation), native = await f.claudeState();
  assert.equal(installed.usesClaude, true); assert.equal(installed.pairingRecord, native.pairingRecord);
  const codex = { client: 'codex', home: f.home, root: installed.root, usesClaude: true, pairingRecord: installed.pairingRecord, env: { HOME: f.home } };
  const claude = { client: 'claude', home: f.home, pairingRecord: native.pairingRecord, env: { HOME: f.home, CLAUDE_PLUGIN_DATA: f.profileRoot } };
  const id = await clientProjectId(codex, '/synthetic/project');
  assert.equal(await clientProjectId(claude, '/synthetic/project'), id);
  if (f.originalId) assert.equal(id, f.originalId);
  return installed;
}

for (const legacyKey of [false, true]) test(`one setup connects both, one browser/grant, same key (existing Claude key: ${legacyKey})`, async t => {
  const f = await fixture(t, { legacyKey }); const result = await f.run();
  assert.equal(result.code, 0, result.stdout); await assertPaired(f);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
  assert.equal(f.server.requests.filter(r => r.route === 'ack').length, 1);
  assert.equal(result.stdout.split('browser opened').length - 1, 1, result.stdout);
  assert.deepEqual(result.prompts.filter(p => /Connect|Are both closed/.test(p.prompt)).map(p=>p.prompt),[
    '? Connect Claude Code? (Y/n) ', '? Connect Codex? (y/N) ', '? Are both closed? (y/N) ',
  ]);
  const credential = join(f.home, '.cairn-memory-clients/setup-credential.json');
  await assert.rejects(readFile(credential), { code: 'ENOENT' });
  const again = await f.run(); assert.equal(again.code, 0, again.stdout); await assertPaired(f);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
  const status = await f.run({ args: ['status'], interactive: false });
  assert.equal(status.code, 0, status.stdout); assert.match(status.stdout, /Claude Code/); assert.match(status.stdout, /Codex 0\.160\.1/);
});
for (const client of ['claude', 'codex']) test(`only ${client} detected`, async t => {
  const f = await fixture(t, { claude: client === 'claude', codex: client === 'codex' });
  const result = await f.run(); assert.equal(result.code, 0, result.stdout);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
  if (client === 'codex') assert.equal((await readInstallation(f.installation)).usesClaude, false);
  else assert.equal((await f.claudeState()).configured, true);
  const status = await f.run({ args: ['status'] }); assert.equal(status.code, 0, status.stdout);
  assert.match(status.stdout, new RegExp(`${client === 'claude' ? 'Codex' : 'Claude Code'}: not installed`));
});
test('neither detected: clear message, no auth or writes', async t => {
  const f = await fixture(t, { claude: false, codex: false }); const result = await f.run();
  assert.equal(result.code, 0, result.stdout); assert.match(result.stdout, /Neither Claude Code nor Codex/);
  assert.equal(f.server.requests.length, 0); assert.deepEqual(await f.calls(), { claude: [], codex: [] });
});
for (const declined of ['claude', 'codex', 'both']) test(`decline ${declined}: only agreed tools configured`, async t => {
  const f = await fixture(t); const result = await f.run({ choices: { claude: declined !== 'codex' ? 'no' : 'yes', codex: declined !== 'claude' ? 'no' : 'yes' } });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(Boolean((await f.claudeState()).installed), declined === 'codex');
  if (declined === 'claude') assert.equal((await readInstallation(f.installation)).usesClaude, false);
  else await assert.rejects(readFile(f.installation), { code: 'ENOENT' });
  if (declined === 'both') assert.equal(f.server.requests.length, 0);
});
for (const options of [{}, { claude: true, codex: false }, { claude: false, codex: true }]) test('non-TTY never consents '+JSON.stringify(options), async t => {
  const f = await fixture(t, options); const result = await f.run({ interactive: false });
  assert.equal(result.code, 2, result.stdout); assert.equal(result.prompts.length, 0);
  assert.equal(f.server.requests.length, 0); assert.ok((await f.calls()).claude.every(c=>!c.args.includes('--values-stdin')));
  const dry = await f.run({ args: ['setup', '--dry-run'], interactive: false }); assert.equal(dry.code, 0, dry.stdout);
  assert.equal(dry.prompts.length, 0); assert.equal(f.server.requests.length, 0);
  await assert.rejects(readFile(f.installation), { code: 'ENOENT' });
});
for (const first of ['claude', 'codex']) test(`rerun adds other tool after ${first}, preserving key with ${first === 'claude' ? 'one new approval' : 'no new approval'}`, async t => {
  const f = await fixture(t, { claude: first === 'claude', codex: first === 'codex' });
  const initial = await f.run(); assert.equal(initial.code, 0, initial.stdout);
  let originalKey;
  if (first === 'codex') originalKey = await readFile(join((await readInstallation(f.installation)).root, 'project-key'));
  else {
    await mkdir(f.profileRoot, { recursive: true, mode: 0o700 });
    f.originalId = await opaqueProjectId(f.profileRoot, '/synthetic/project', { home: f.home });
    originalKey = await readFile(join(f.profileRoot, 'project-key'));
  }
  await (first === 'claude' ? f.addCodex() : f.addClaude());
  const result = await f.run(); assert.equal(result.code, 0, result.stdout);
  const installed = await assertPaired(f); assert.deepEqual(await readFile(join(installed.root, 'project-key')), originalKey);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, first === 'claude' ? 2 : 1);
});
test('unqualified Codex is skipped while Claude completes', async t => {
  const f = await fixture(t, { qualified: false }); const result = await f.run();
  assert.equal(result.code, 0, result.stdout); assert.match(result.stdout, /Only Claude Code is set[\s\S]*up/);
  assert.equal((await f.claudeState()).configured, true);
  await assert.rejects(readFile(f.installation), { code: 'ENOENT' });
  assert.equal(result.prompts.some(p => /Codex/.test(p.prompt)), false);
});
for (const client of ['claude', 'codex']) test(`explicit --client ${client} restricts writes`, async t => {
  const f = await fixture(t); const result = await f.run({ args: ['setup', '--client', client, '--endpoint', f.server.endpoint, '--no-browser'] });
  assert.equal(result.code, 0, result.stdout);
  if (client === 'claude') assert.equal((await f.calls()).codex.length, 0);
  else assert.equal((await f.claudeState()).installed, undefined);
});


test('rerun can reuse the pre-0.4 Codex hook credential without an installer cache', async t => {
  const f = await fixture(t, { claude: false });
  const initial = await f.run({ args: ['setup', '--client', 'codex', '--endpoint', f.server.endpoint, '--no-browser'] });
  assert.equal(initial.code, 0, initial.stdout);
  const before = await readInstallation(f.installation), key = await readFile(join(before.root, 'project-key'));
  await assert.rejects(readFile(join(f.home, '.cairn-memory-clients/setup-credential.json')), { code: 'ENOENT' });
  await f.addClaude();
  const result = await f.run(); assert.equal(result.code, 0, result.stdout);
  const paired = await assertPaired(f); assert.deepEqual(await readFile(join(paired.root, 'project-key')), key);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});

test('a stored credential API failure stops adding the other tool without a new grant', async t => {
  const auth = {}, f = await fixture(t, { auth, claude: false });
  const initial = await f.run(); assert.equal(initial.code, 0, initial.stdout);
  await f.addClaude();
  auth.credentialStatus = 503;
  const result = await f.run(); assert.equal(result.code, 1, result.stdout);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
  assert.match(result.stdout, /under maintenance/);
});

test('unqualified Codex alone keeps the MCP fallback without a device grant', async t => {
  const f = await fixture(t, { claude: false, qualified: false }); const result = await f.run();
  assert.equal(result.code, 0, result.stdout); assert.match(result.stdout, /only manual memory/);
  assert.equal(result.prompts.filter(p => p.prompt.includes('Add the Cairn tools')).length, 1);
  assert.equal(f.server.requests.length, 0);
  assert.match(await readFile(join(f.codexHome, 'config.toml'), 'utf8'), /Authorization = "Bearer /);
  await assert.rejects(readFile(f.installation), { code: 'ENOENT' });
});

test('Chinese default setup has one consent per tool and preserves its locale', async t => {
  const f = await fixture(t);
  // Declining all avoids relying on translated cap/endpoint answers in this fixture.
  const result = await f.run({ args: ['setup', '--lang', 'zh'], choices: { claude: 'no', codex: 'no' } });
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /Claude Code/); assert.match(result.stdout, /Codex/);
  assert.doesNotMatch(result.stdout, /Client:/);
});

// Review repros must stay unscoped: an explicit --client would hide the bug.
test('R1: Claude-only rerun keeps its credential and endpoint with no new grant', async t => {
  const f = await fixture(t, { codex: false });
  const first = await f.run({ args: ['setup', '--client', 'claude', '--endpoint', f.server.endpoint] });
  assert.equal(first.code, 0, first.stdout);
  const before = await f.claudeState(), callsBefore = (await f.calls()).claude.length;
  const again = await f.run();
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1, 'R1 must not start a second grant');
  assert.equal(again.code, 0, again.stdout);
  assert.match(again.stdout, /Reusing the existing sign-in/);
  assert.equal(again.prompts.some(p => /Confirm Cairn endpoint/.test(p.prompt)), false);
  assert.equal((await f.claudeState()).endpoint, before.endpoint);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
  assert.equal((await f.calls()).claude.slice(callsBefore).filter(c => c.keys.includes('api_token')).length, 0);
});
test('R3: conflicting kept endpoints refuse without replacing either credential', async t => {
  const f = await fixture(t, { claude: false });
  const first = await f.run({ args: ['setup', '--client', 'codex', '--endpoint', f.server.endpoint] });
  assert.equal(first.code, 0, first.stdout);
  const originalCredential = await readFile(join(f.codexHome, 'cairn/credential.json'));
  await f.addClaude();
  await f.setClaudeState({ installed: true, marketplace: true, configured: true, endpoint: 'https://old.example' });
  const before = (await f.calls()).claude.length;
  const again = await f.run(); assert.equal(again.code, 2, again.stdout);
  assert.match(again.stdout, /different Cairn/);
  assert.equal((await f.claudeState()).endpoint, 'https://old.example');
  assert.deepEqual(await readFile(join(f.codexHome, 'cairn/credential.json')), originalCredential);
  assert.equal((await f.calls()).claude.slice(before).filter(c => c.keys.includes('api_token')).length, 0);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});
test('kept endpoint: unscoped --endpoint requires --reauthorize with exit 2', async t => {
  const f = await fixture(t, { codex: false });
  assert.equal((await f.run({ args: ['setup', '--client', 'claude', '--endpoint', f.server.endpoint] })).code, 0);
  for (const endpoint of [f.server.endpoint, 'https://new.example']) {
    const again = await f.run({ args: ['setup', '--endpoint', endpoint] });
    assert.equal(again.code, 2, again.stdout);
    assert.match(again.stdout, /also pass --reauthorize/);
  }
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});

for (const key of ['codex_managed', 'codex_tmpdir', 'codex_state_error', 'command_failed', 'codex_endpoint_conflict']) {
  for (const lang of ['en', 'zh']) test(`Codex inspection ${key} (${lang}) skips independently and Claude completes`, async t => {
    const f = await fixture(t);
    const result = await f.run({ args: ['setup', '--lang', lang], choices: { inspectionError: key } });
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, lang === 'en' ? /Skipping Codex:/ : /略過 Codex：/);
    assert.match(result.stdout, /setup --client codex/);
    if (lang === 'zh') assert.match(result.stdout, /Claude Code 照常安裝，Codex 沒有改動/);
    assert.equal((await f.claudeState()).configured, true);
    await assert.rejects(readFile(f.installation), { code: 'ENOENT' });
  });
}
test('Windows has a specific localized Codex skip while Claude continues', async t => {
  const f = await fixture(t);
  const result = await f.run({ choices: { windows: true } });
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /Windows/);
  assert.match(result.stdout, /setup --client codex/);
  assert.doesNotMatch(result.stdout, /Resolve this issue/);
  assert.equal((await f.claudeState()).configured, true);
});
test('Codex-only rerun keeps native credential bytes and starts no new grant', async t => {
  const f = await fixture(t, { claude: false });
  assert.equal((await f.run()).code, 0);
  const file = join(f.codexHome, 'cairn/credential.json'), before = await readFile(file);
  const result = await f.run(); assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /Codex automatic memory updated/);
  assert.deepEqual(await readFile(file), before);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
  for (const scoped of [false, true]) for (const endpoint of [f.server.endpoint, 'https://new.example']) {
    const args = ['setup', '--endpoint', endpoint, ...(scoped ? ['--client', 'codex'] : [])];
    const refused = await f.run({ args });
    assert.equal(refused.code, 2, refused.stdout);
    assert.match(refused.stdout, /also pass --reauthorize/);
  }
});
test('both existing credentials are retained without native token writes on rerun', async t => {
  const f = await fixture(t); assert.equal((await f.run()).code, 0);
  const before = (await f.calls()).claude.length;
  const codexPath = join(f.codexHome, 'cairn/credential.json');
  const claude = await f.claudeState(), codex = await readFile(codexPath);
  const result = await f.run(); assert.equal(result.code, 0, result.stdout);
  assert.equal(result.stdout.split('Reusing the existing sign-in').length - 1, 1);
  assert.equal((await f.calls()).claude.slice(before).filter(c => c.keys.includes('api_token')).length, 0);
  const after = await f.claudeState();
  for (const key of ['endpoint', 'configured', 'tokenReceived', 'pairingRecord']) {
    assert.equal(after[key], claude[key], `Claude ${key} must be kept`);
  }
  assert.deepEqual(await readFile(codexPath), codex);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});
test('explicit Codex retains usesClaude:true refusal for compatible keyless Claude', async t => {
  const f = await fixture(t);
  await f.setClaudeState({ installed: true, configured: true, endpoint: f.server.endpoint, marketplace: true });
  const result = await f.run({ args: ['setup', '--client', 'codex', '--endpoint', f.server.endpoint] });
  assert.equal(result.code, 1, result.stdout);
  await assert.rejects(readFile(f.installation), { code: 'ENOENT' });
});
test('explicit --reauthorize across both tools issues exactly one replacement grant', async t => {
  const f = await fixture(t); assert.equal((await f.run()).code, 0);
  const result = await f.run({ args: ['setup', '--reauthorize', '--endpoint', f.server.endpoint] });
  assert.equal(result.code, 0, result.stdout); await assertPaired(f);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 2);
});

for (const failure of ['native command', 'native JSON', 'unsafe config', 'project TMPDIR', 'MCP endpoint conflict']) test(`actual Codex inspection failure (${failure}) still installs Claude`, async t => {
  const f = await fixture(t);
  let tmpdir, inspection, args = ['setup'];
  if (failure === 'native command') await f.setCodexState({ fail: '--version', token: secret });
  if (failure === 'native JSON') await f.setCodexState({ badJSON: true, token: secret });
  if (failure === 'unsafe config' || failure === 'MCP endpoint conflict') {
    await mkdir(f.codexHome, { mode: 0o700 });
    await writeFile(join(f.codexHome, 'config.toml'), '[mcp_servers.cairn]\nurl = "https://old.example/api/mcp"\n', { mode: failure === 'unsafe config' ? 0o666 : 0o600 });
    if (failure === 'unsafe config') await chmod(join(f.codexHome, 'config.toml'), 0o666);
    if (failure === 'MCP endpoint conflict') args = ['setup', '--endpoint', f.server.endpoint];
  }
  if (failure === 'project TMPDIR') {
    tmpdir = join(f.scratch, 'project-tmp'); await mkdir(join(tmpdir, '.codex'), { recursive: true });
    await writeFile(join(tmpdir, '.codex/config.toml'), 'model = "synthetic-project"\n');
    await mkdir(join(f.fallbackParent, '.codex'));
    await writeFile(join(f.fallbackParent, '.codex/config.toml'), '');
    inspection = f.inspection;
  }
  const result = await f.run({ args, tmpdir, inspection }); assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /Skipping Codex:/); assert.match(result.stdout, /setup --client codex/);
  assert.equal((await f.claudeState()).configured, true);
  await assert.rejects(readFile(f.installation), { code: 'ENOENT' });
});
test('no extra credential cache exists before or after Codex uninstall', async t => {
  const f = await fixture(t); assert.equal((await f.run()).code, 0);
  const cache = join(f.home, '.cairn-memory-clients/setup-credential.json');
  await assert.rejects(readFile(cache), { code: 'ENOENT' });
  const result = await f.run({ args: ['uninstall', '--client', 'codex'] });
  assert.equal(result.code, 0, result.stdout);
  await assert.rejects(readFile(cache), { code: 'ENOENT' });
  await assert.rejects(readFile(join(f.codexHome, 'cairn/credential.json')), { code: 'ENOENT' });
});

test('existing Codex MCP endpoint is shared without a prior hook credential', async t => {
  const f = await fixture(t);
  await mkdir(f.codexHome, { mode: 0o700 });
  await writeFile(join(f.codexHome, 'config.toml'), `[mcp_servers.cairn]\nurl = "${f.server.endpoint}/api/mcp"\n`, { mode: 0o600 });
  const result = await f.run(); assert.equal(result.code, 0, result.stdout); await assertPaired(f);
  assert.equal(result.prompts.some(p => /Confirm Cairn endpoint/.test(p.prompt)), false);
  assert.equal((await f.claudeState()).endpoint, f.server.endpoint);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});

test('declining kept Codex allows a new Claude endpoint without replacing Codex', async t => {
  const f = await fixture(t, { claude: false }); assert.equal((await f.run()).code, 0);
  const path = join(f.codexHome, 'cairn/credential.json'), before = await readFile(path);
  await f.addClaude();
  const result = await f.run({ args: ['setup', '--client', 'claude', '--endpoint', f.server.endpoint] });
  assert.equal(result.code, 0, result.stdout); assert.equal((await f.claudeState()).configured, true);
  assert.deepEqual(await readFile(path), before);
});

for (const omitEndpoint of [false, true]) test(`round 3: Claude first needs one approved new grant for Codex (endpoint omitted: ${omitEndpoint})`, async t => {
  const f = await fixture(t, { codex: false }); assert.equal((await f.run()).code, 0);
  const old = await f.claudeState(); await f.setClaudeState({ ...old, omitEndpoint });
  const before = (await f.calls()).claude.length;
  if(omitEndpoint){await mkdir(f.codexHome,{mode:0o700});await writeFile(join(f.codexHome,'config.toml'),`[mcp_servers.cairn]\nurl = "${f.server.endpoint}/api/mcp"\n`,{mode:0o600});}
  await f.addCodex();
  const result = await f.run(); assert.equal(result.code, 0, result.stdout);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 2);
  assert.equal(result.stdout.split('browser opened').length - 1, 1);
  assert.equal((await f.calls()).claude.slice(before).filter(c => c.keys.includes('api_token')).length, 0);
  assert.equal((await f.claudeState()).endpoint, old.endpoint);
  assert.match(result.stdout, /Codex needs its own sign-in/);
  await assertPaired(f);
});
test('round 3: missing Claude endpoint metadata alone never blocks Codex-first reuse', async t => {
  const f = await fixture(t, { claude: false }); assert.equal((await f.run()).code, 0);
  await f.addClaude(); await f.setClaudeState({ omitEndpoint: true });
  const result = await f.run(); assert.equal(result.code, 0, result.stdout); await assertPaired(f);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});
test('round 3: already configured tools rerun without Claude endpoint metadata or a new grant', async t => {
  const f = await fixture(t); assert.equal((await f.run()).code, 0);
  await f.setClaudeState({ ...await f.claudeState(), omitEndpoint: true });
  const result = await f.run(); assert.equal(result.code, 0, result.stdout); await assertPaired(f);
  assert.match(result.stdout, /Codex automatic memory updated/);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});
for (const lang of ['en', 'zh']) test(`round 3: --reauthorize reports replacement, never kept (${lang})`, async t => {
  const f = await fixture(t); assert.equal((await f.run()).code, 0);
  const result = await f.run({ args: ['setup', '--reauthorize', '--endpoint', f.server.endpoint, '--lang', lang] });
  assert.equal(result.code, 0, result.stdout); await assertPaired(f);
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 2);
  assert.match(result.stdout, lang === 'en' ? /Signed in again/ : /已重新登入/);
  assert.doesNotMatch(result.stdout, /Keeping existing credential|credentials and endpoints were kept|保留既有憑證|已保留憑證與 endpoint/);
});
test('round 3: reauthorization defaults to the known Codex endpoint before delivering Claude', async t => {
  const f = await fixture(t, { claude: false }); assert.equal((await f.run()).code, 0);
  await f.addClaude();
  const result = await f.run({ args: ['setup', '--reauthorize'] }); assert.equal(result.code, 0, result.stdout);
  assert.equal(result.prompts.some(p => /Confirm Cairn endpoint/.test(p.prompt)), false);
  assert.match(result.stdout, /Signed in again/);
  assert.doesNotMatch(result.stdout, /credentials and endpoints were kept|Keeping existing credential/);
  await assertPaired(f);
});
for (const scoped of [false, true]) test(`round 3: dry-run endpoint override previews kept Codex, scoped ${scoped}`, async t => {
  const f = await fixture(t, { claude: false }); assert.equal((await f.run()).code, 0);
  const config = await readFile(join(f.codexHome, 'config.toml'));
  const credential = await readFile(join(f.codexHome, 'cairn/credential.json'));
  for (const endpoint of [f.server.endpoint, 'https://preview.example']) {
    const result = await f.run({ args: ['setup', '--dry-run', '--endpoint', endpoint, ...(scoped ? ['--client', 'codex'] : [])], interactive: false });
    assert.equal(result.code, 0, result.stdout); assert.equal(result.prompts.length, 0);
    assert.match(result.stdout, /Dry run:/);
    assert.deepEqual(await readFile(join(f.codexHome, 'config.toml')), config);
    assert.deepEqual(await readFile(join(f.codexHome, 'cairn/credential.json')), credential);
  }
  assert.equal(f.server.requests.filter(r => r.route === 'device-authorizations').length, 1);
});
