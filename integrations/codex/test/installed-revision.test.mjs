import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, appendFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { binaryIdentity, qualifyBinary } from '../qualification.mjs';
import { writeCredential } from '../installed-state.mjs';
import { cursorPath, readCursor } from '../cursor.mjs';
import { hostedTargetId } from '../../client/transport-hosted.mjs';
import { privateWrite } from '../../client/private-state.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';
import { setPaused } from '../../client/control-state.mjs';
import { randomUUID } from 'node:crypto';

const fixtures = new URL('./fixtures/', import.meta.url);
const evidence = JSON.parse(await readFile(new URL('binary-0.178.0/format.json', fixtures)));
const lines = (await readFile(new URL('answer-0.179.0-sequence.jsonl', fixtures), 'utf8')).trimEnd().split('\n');
const session = JSON.parse(lines[0]).payload.id;
async function scan(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (/held|sealed|untouched|^a89/i.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await scan(path);
    if (entry.isFile()) assert.ok(!(await readFile(path)).includes('CANARY'));
  }
}

async function qualify(config, binaryPath, version) {
  await writeFile(binaryPath, version, { mode: 0o700 });
  const host = { binaryPath, kind: 'cli', identity: await binaryIdentity(binaryPath) };
  const verdict = await qualifyBinary(config, host, { collect: async () => ({
    version, evidence, binarySha256: createHash('sha256').update(version).digest('hex'),
  }) });
  assert.equal(verdict.status, 'qualified');
  return host;
}

// Use the installed entry and its worker with an in-memory account transport.
const child = `
  import { Readable } from 'node:stream';
  import { readFileSync, writeSync } from 'node:fs';
  import { registerHooks } from 'node:module';
  const { entry, config, host, input, remote, priorRules, kill } = JSON.parse(readFileSync(0));
  if (priorRules) registerHooks({ load(url, context, next) {
    const original = next(url, context);
    if (!url.endsWith('/codex/parser.mjs')) return original;
    return { ...original, source: original.source.toString().replace("words: [", "words: ['synthetic',")
      .replace("deliveries: [", "deliveries: ['earlier-delivery',") };
  } });
  const { mock } = await import('node:test');
  const { withLockClock } = await import(new URL('../client/testing/lock-contention.mjs', entry));
  const { withWriteObserver } = await import(new URL('../client/private-state.mjs', entry));
  let writes = 0;
  const { runInstalled } = await import(entry);
  const requests = [];
  globalThis.fetch = async (url, wire) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/capture')) writeSync(1, wire.body + '\\n');
    requests.push({ route, body: wire.body ? JSON.parse(wire.body) : null });
    if (route.endsWith('/pause-state')) return Response.json({ paused: remote.paused, generation: remote.generation, enforced: true });
    if (route.endsWith('/recall')) return Response.json({ memories: [] });
    if (route.endsWith('/capture') && remote.lost) throw Error('the reply was lost');
    if (route.endsWith('/capture')) return Response.json({ duplicate: false, memoryCount: 1 });
    throw Error('unexpected route');
  };
  let handoff;
  // A slow disk must not decide what these hooks do: their clock only moves with the locks.
  const invoke = (event, value) => withLockClock({ mock }, () => runInstalled(config, event, Readable.from([Buffer.from(JSON.stringify(value))]), {
    signal: AbortSignal.timeout(60000), detectHost: async () => host,
    launch: async (_path, _config, content) => { handoff = JSON.parse(content); },
  }));
  await withWriteObserver(() => {
    if (++writes === kill) process.kill(process.pid, 'SIGKILL');
  }, async () => {
    const output = await invoke(input.hook_event_name, input);
    const worker = handoff && await invoke('worker', handoff);
    console.log(JSON.stringify({ requests, output, handoff, worker, writes }));
  });
`;


const pick = type => lines.find(line => { const { payload } = JSON.parse(line); return payload.type === 'item_completed' && payload.item.type === type; });
const said = (type, text, at) => { const line = JSON.parse(pick(type)), { item } = line.payload; line.timestamp = new Date(at).toISOString();
  item.id = type === 'UserMessage' ? randomUUID() : 'response-' + randomUUID(); item.content = [{ ...item.content[0], text }]; return JSON.stringify(line) + '\n'; };
const first = 'Synthetic opening line.', gapA = 'Synthetic amber gap one.', gapB = 'Synthetic copper gap two.', later = 'Synthetic violet later.', last = 'Synthetic silver last.';
// A previous reader stopped on a synthetic event. The next one skips it.
async function machine(t) {
  const { path } = createTestWorkspace(t), home = join(path, 'home'), root = join(home, '.cairn-memory');
  const config = join(home, 'installation.json'), transcript = join(path, 'session.jsonl'), codex = join(path, 'codex'), endpoint = 'https://example.invalid';
  const runtime = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(root, { recursive: true, mode: 0o700 });
  await privateWrite(config, JSON.stringify({ version: 1, enabled: true, hostVersion: '0.179.0', codex, node: process.execPath, home, root, pairingRecord: null, usesClaude: false, endpoint, runtime, dailyCap: 200, captureExec: false }));
  await writeCredential(config, endpoint, 'synthetic'); await privateWrite(policyPath(root, endpoint), JSON.stringify({ version: 1, dailyCap: 200, concurrency: 2 }));
  const host = await qualify(config, codex, '0.179.0'), requests = [];
  let priorRules = false, remote = { paused: false, generation: 0 };
  const cursor = () => readCursor(cursorPath(root, hostedTargetId({ endpoint }), session));
  const accepted = new Map();
  const hook = async (event, extra = {}, kill = 0) => {
    const input = { hook_event_name: event, session_id: session, cwd: home, transcript_path: transcript, ...(event === 'UserPromptSubmit' ? { prompt: 'Synthetic question.' } : {}), ...(event === 'SessionStart' ? { source: 'resume' } : {}), ...extra };
    const proc = spawnSync(process.execPath, ['--input-type=module','-e',child], { input: JSON.stringify({ entry: new URL('../installed.mjs', import.meta.url).href, config, host, input, remote, priorRules, kill }), encoding: 'utf8', timeout: 65000, env: { HOME: home, TMPDIR: process.env.TMPDIR } });
    assert.ifError(proc.error);
    assert.doesNotMatch(proc.stdout + proc.stderr, /CANARY/);
    const output = proc.stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
    for (const body of output) if (body.event_id) accepted.set(body.event_id, body.messages.map(m => m.content));
    if (kill) return assert.equal(proc.signal, 'SIGKILL');
    assert.equal(proc.status, 0, proc.stderr);
    const result = output.at(-1);
    requests.push(...result.requests);
    return result.writes;
  };
  const sent = () => requests.filter(r => r.route.endsWith('/capture')).flatMap(r => r.body.messages.map(m => m.content));
  const turn = async (text, at) => { await hook('UserPromptSubmit'); await appendFile(transcript, said('UserMessage', text, at) + said('AgentMessage', 'Answer to: ' + text, at + 1000)); await hook('Stop'); };
  const now = Date.now(); await writeFile(transcript, lines[0] + '\n', { mode: 0o600 });
  return { hook, turn, sent, accepted, cursor, root, requests, transcript, now,
    rules: value => { priorRules = value; }, website: value => { remote = value; } };
}

// What goes out in every order of a pause and a format stop, for a chat left open and a resumed one.
// After a pause on the website, a chat that stayed open learns of the end with its next turn.
const exact = {
  'no own pause': [first, gapA, gapB, later, last],
  'website pause and resume': { 'chat left open': [first, last], 'chat resumed': [first, later, last] },
  'website pause, still paused': [first],
  'terminal pause and resume': [first, later, last],
  'terminal pause, still paused': [first],
  'website pause and resume before the format stopped': [first, gapA, gapB, later, last],
};
for (const own of Object.keys(exact)) for (const start of ['chat left open', 'chat resumed'])
test(own + ', ' + start, async t => {
  const { hook, turn, accepted, sent, cursor, root, requests, transcript, now, rules, website } = await machine(t);
  await hook('SessionStart'); await turn(first, now - 30 * 86400000); assert.equal(sent().includes(first), true, 'control: saved before');
  if (own.endsWith('before the format stopped')) { website({ paused: true, generation: 1 }); await turn('Synthetic text during a normal pause.', now - 29 * 86400000); website({ paused: false, generation: 1 }); }
  if (own.endsWith('before the format stopped')) await hook('SessionStart');
  const before = (await cursor()).offset;
  rules(true);
  await appendFile(transcript, '{"type":"synthetic_format"}\n');
  await hook('Stop');
  assert.match((await cursor()).parserRevision, /^[a-f0-9]{64}$/);
  const at = requests.length;
  await turn(gapA, now - 5 * 86400000);
  assert.equal(requests.length, at);
  if (own.startsWith('website') && !own.endsWith('stopped')) website({ paused: true, generation: 1 });
  if (own.startsWith('terminal')) await setPaused(root, true);
  await turn(gapB, now - 4 * 86400000);
  if (own === 'website pause and resume') website({ paused: false, generation: 1 }); // the server raises the number only when a pause starts
  if (own === 'terminal pause and resume') await setPaused(root, false);
  assert.equal((await cursor()).offset, before);
  rules(false);
  if (start === 'chat resumed') await hook('SessionStart');
  await turn(later, now); await turn(last, now + 60000);
  const expected = (exact[own][start] ?? exact[own]).flatMap(text => [text, 'Answer to: ' + text]);
  assert.deepEqual(sent(), expected);
  assert.deepEqual([...accepted.values()].flat(), expected);
  await scan(root);
});

test('a piece that the previous version began keeps its ids, although this version does not know a value in it', async t => {
  const m = await machine(t), answer = JSON.parse(said('AgentMessage', later, m.now)), row = () => JSON.stringify(answer) + '\n';
  await m.hook('SessionStart');
  answer.payload.item.delivery = 'earlier-delivery';
  await appendFile(m.transcript, said('UserMessage', first, m.now) + row());
  m.rules(true); m.website({ paused: false, generation: 0, lost: true });
  await m.hook('Stop');
  const { pending } = await m.cursor(), begun = [...m.accepted.keys()];
  assert.equal(pending.end, (await readFile(m.transcript)).length);
  assert.deepEqual([...m.accepted.values()].flat(), [first, later]);
  m.rules(false); m.website({ paused: false, generation: 0 });
  await m.hook('Stop');
  assert.deepEqual([...m.accepted.keys()], begun);
  assert.deepEqual([(await m.cursor()).pending, (await m.cursor()).offset], [null, pending.end]);
  // The same value in a new record is left out.
  answer.payload.item.id = 'response-later';
  await appendFile(m.transcript, said('UserMessage', gapA, m.now) + row());
  await m.hook('Stop');
  assert.deepEqual([...m.accepted.values()].flat(), [first, later, gapA]);
});

for (const existing of [false, true]) test('permanent hook refusal, existing cursor ' + existing, async t => {
  const m = await machine(t);
  if (existing) await m.hook('SessionStart');
  const before = m.requests.length;
  await m.hook('UserPromptSubmit', { prompt: 'PROMPT_CANARY', optOut: { value: 'KEY_CANARY' } });
  m.rules(true);
  await m.turn('TEXT_CANARY', m.now);
  assert.equal(m.requests.length, before);
  const cursor = await m.cursor();
  assert.equal(cursor.status, 'unsupported_format');
  assert.ok(!Object.hasOwn(cursor, 'parserRevision'));
  assert.equal(cursor.hookRefused, true);
  await scan(m.root);
});

test('cloud hooks recover after every publication without saving unread turns', async t => {
  let writes = 0;
  for (let kill = 0; kill <= writes; kill++) {
    const m = await machine(t);
    await m.hook('SessionStart');
    const row = JSON.parse(said('UserMessage', 'TEXT_CANARY', m.now));
    row.payload.item.extra = 'KEY_CANARY';
    await appendFile(m.transcript, JSON.stringify(row) + '\n' + said('AgentMessage', 'REPLY_CANARY', m.now) +
      said('UserMessage', first, m.now) + said('AgentMessage', later, m.now));
    if (!kill) {
      writes = await m.hook('Stop');
      assert.ok(writes >= 3);
    } else {
      await m.hook('Stop', {}, kill);
      await m.hook('Stop');
    }
    assert.deepEqual([...m.accepted.values()].flat(), [first, later], 'publication ' + kill);
    assert.equal((await m.cursor()).pending, null);
    await scan(m.root);
  }
  t.diagnostic('publications ' + writes);
});

test('a telling header stops without exposing its value', async t => {
  const m = await machine(t);
  const head = JSON.parse(lines[0]);
  head.payload.retention_days = 'HEADER_CANARY';
  await writeFile(m.transcript, JSON.stringify(head) + '\n');
  await m.hook('SessionStart');
  const cursor = await m.cursor();
  assert.match(cursor.parserRevision, /^[a-f0-9]{64}$/);
  assert.equal(cursor.status, 'unsupported_format');
  await m.hook('UserPromptSubmit', { prompt: 'PROMPT_CANARY' });
  assert.deepEqual(m.requests, []);
  await scan(m.root);
});

for (const named of [true, false]) test('a refusal holds for a transcript that comes later, named by the hook ' + named, async t => {
  const m = await machine(t);
  await unlink(m.transcript);
  await m.hook('UserPromptSubmit', { prompt: 'PROMPT_CANARY', opt_out: true, ...(named ? {} : { transcript_path: null }) });
  assert.equal((await m.cursor()).hookRefused, true);
  await writeFile(m.transcript, lines[0] + '\n', { mode: 0o600 });
  await m.turn('TEXT_CANARY', m.now);
  await m.hook('SessionStart');
  await m.turn('TEXT_CANARY', m.now);
  assert.equal((await m.cursor()).status, 'unsupported_format');
  assert.equal(m.requests.some(request => request.route.endsWith('/capture')), false);
  await scan(m.root);
});
