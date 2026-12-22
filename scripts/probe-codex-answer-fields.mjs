#!/usr/bin/env node
// Offline native writes, distinct from synthetic seeded history readback.
import { isolateProbe } from './codex-probe-isolation.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { prepareRawRecord } from '../integrations/client/raw/message.mjs';
import { parseLine, verifyHeader } from '../integrations/codex/parser.mjs';

const isolation = isolateProbe();
const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
if (!args.includes('--binary') || !args.includes('--out')) throw new Error('usage: --binary <native> --out <new-private-dir>');
const binary = resolve(option('--binary')), root = resolve(option('--out'));
await mkdir(root, { mode: 0o700 });
const home = join(root, 'home'), codexHome = join(home, '.codex'), cwd = join(root, 'project');
for (const path of [home, codexHome, cwd]) await mkdir(path, { recursive: true, mode: 0o700 });
const env = { HOME: home, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const version = execFileSync(binary, ['--version'], { env, cwd, encoding: 'utf8' }).trim().split(' ').at(-1);
const minor = Number(version.split('.')[1]);
const scenarios = { plain: ['plain'], commentary: ['commentary'], sequence: ['before', 'block', 'positive', 'negative', 'scored', 'after'] };
const flagged = name => ['block', 'positive', 'negative', 'scored'].includes(name);
const answer = name => 'Synthetic answer ' + name + '.';
let activeCase, serial = 0;
const sockets = new Set();
const mock = createServer(async (request, response) => {
  for await (const chunk of request) { /* drain */ }
  if (request.method !== 'POST' || request.url !== '/v1/responses') {
    response.writeHead(404).end(); return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const id = 'response-' + ++serial;
  const emit = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const item = (suffix, text, phase = 'final_answer') => ({ type: 'message', id: id + suffix,
    role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }], phase,
    internal_chat_message_metadata_passthrough: { content_token_count: 7 } });
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  const output = [item(flagged(activeCase) ? '-CANARY' : '-final', answer(activeCase))];
  if (activeCase === 'commentary') output.unshift(item('-aside', 'Synthetic progress.', 'commentary'));
  for (const [index, completed] of output.entries()) {
    emit('response.output_item.added', { output_index: index, item: { ...completed, status: 'in_progress', content: [] } });
    emit('response.output_text.delta', { item_id: completed.id, output_index: index, content_index: 0, delta: completed.content[0].text });
    if (flagged(activeCase)) {
      const moderation = { item_id: completed.id, moderated: ['block', 'positive'].includes(activeCase) };
      if (activeCase === 'block') {
        moderation.display = { mode: 'block', version: 1, reason: { kind: 'protection', protectionType: 'PROTECTION_CANARY' } };
      }
      if (activeCase === 'block' || activeCase === 'scored') {
        moderation.promptWellbeingResults = [{ inputItemId: 'INPUT_CANARY', scores: { SCORE_CANARY: 0.5 }, labels: ['LABEL_CANARY'] }];
      }
      emit('response.metadata', { response_id: id, metadata: {
        openai_chatgpt_moderation_metadata: { final_answer_moderation: moderation } } });
    }
    emit('response.output_item.done', { output_index: index, item: completed });
  }
  emit('response.completed', { response: { id, status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
  response.end();
});
mock.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
await new Promise(done => mock.listen(0, '127.0.0.1', done));
const config = [
  'model = "synthetic-offline"', 'model_provider = "offline"', 'compact_prompt = "SYNTHETIC_CHECKPOINT_PROMPT"',
  '[model_providers.offline]', 'name = "Offline rollout probe"',
  `base_url = "http://127.0.0.1:${mock.address().port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = false',
  'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
  '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
  '[features]', 'hooks = true', 'plugins = false', 'apps = false', 'memories = false', '',
].join('\n');
await writeFile(join(codexHome, 'config.toml'), config, { mode: 0o600 });

async function server(work) {
  const child = spawn(binary, ['app-server', '--listen', 'stdio://'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = new Promise((done, reject) => { child.once('error', reject); child.once('close', (code, signal) => done({ code, signal })); });
  const pending = new Map(), notifications = []; let next = 0, buffer = '';
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 90000);
  child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n'); if (newline < 0) break;
      const row = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
      if (row.id !== undefined && pending.has(row.id)) { pending.get(row.id)(row); pending.delete(row.id); }
      else notifications.push(row);
    }
  });
  async function call(method, params) {
    const id = ++next; let timer;
    const reply = new Promise(done => { pending.set(id, done); timer = setTimeout(() => done({ error: { message: 'native_rpc_timeout: ' + method } }), 20000); });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const answer = await reply; clearTimeout(timer); pending.delete(id);
    if (answer.error) throw new Error('native_rpc_failed: ' + method); return answer.result;
  }
  async function wait(method, predicate = () => true) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const index = notifications.findIndex(row => row.method === method && predicate(row.params));
      if (index >= 0) return notifications.splice(index, 1)[0].params;
      await new Promise(done => setTimeout(done, 10));
    }
    throw new Error('native_notification_timeout: ' + method);
  }
  try {
    await call('initialize', { clientInfo: { name: 'codex-tui', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n'); await work({ call, wait });
  } finally {
    child.stdin.end(); const result = await exit; clearTimeout(watchdog);
    if (result.code !== 0) throw new Error('native_exit: ' + JSON.stringify(result));
  }
}
const threads = new Map();
async function start(call, name, extra = {}) {
  activeCase = name;
  const result = await call('thread/start', { cwd, approvalPolicy: 'never', sandbox: 'read-only',
    modelProvider: 'offline', model: 'synthetic-offline', historyMode: 'paginated',
    baseInstructions: 'Synthetic offline instructions.', developerInstructions: 'Use only the synthetic input.', ...extra });
  threads.set(name, result.thread); return result.thread;
}
async function turn({ call, wait }, thread, name) {
  activeCase = name;
  const result = await call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Synthetic question ' + name + '.', text_elements: [] }] });
  const completed = await wait('turn/completed', params => params.turn.id === result.turn.id);
  if (completed.turn.status !== 'completed') throw new Error('turn_failed');
}
try {
  await server(async api => {
    for (const [name, turns] of Object.entries(scenarios)) {
      const thread = await start(api.call, name);
      for (const step of turns) await turn(api, thread, step);
    }
  });
} finally {
  for (const socket of sockets) socket.destroy();
  await new Promise(done => mock.close(done));
}

const cases = {}, payloadKeys = new Set(), replyKeys = new Set(), moderation = {};
for (const [name, thread] of threads) {
  const bytes = await readFile(thread.path);
  await writeFile(join(root, name + '.jsonl'), bytes, { mode: 0o600 });
  const lines = bytes.toString().trimEnd().split('\n');
  const sessionId = thread.id, format = verifyHeader(Buffer.from(lines[0]), sessionId);
  const source = { read: (buffer, offset, size, pos) => ({ bytesRead: bytes.copy(buffer, offset, pos, pos + size) }) };
  const messages = [], expected = [], steps = [];
  let start = 0, aside = false;
  for (const line of lines) {
    const end = start + Buffer.byteLength(line) + 1;
    const binding = { sessionId, wireSessionId: sessionId, epoch: 0 };
    const parsed = parseLine(Buffer.from(line), { ...binding, start, end });
    const raw = await prepareRawRecord({ ...binding, source, client: 'codex', range: { start, end },
      generation: 'initial', messageOrdinal: 1, selectionState: {},
      formatAuthority: { format, sessionId, creatorVersion: version, qualifiedCreatorVersion: null } },
    { identityKey: Buffer.alloc(32) });
    try {
      const part = await raw.message?.readPart({ start: 0, maxUnits: 4000 });
      if (JSON.stringify([parsed, raw, part]).includes('CANARY')) throw new Error('canary_detected');
      assert.equal(parsed.reason, raw.reason);
      assert.equal(parsed.message?.content, part?.text);
      assert.equal(parsed.message?.role, raw.message?.metadata.role);
      if (parsed.message) messages.push(parsed.message.content);
    } finally { await raw.message?.close(); }
    const { payload } = JSON.parse(line);
    if (payload.type === 'item_completed' && payload.item.type === 'AgentMessage') {
      Object.keys(payload).forEach(key => payloadKeys.add(key));
      Object.keys(payload.item).forEach(key => replyKeys.add(key));
      assert.equal(Object.hasOwn(payload, 'content_token_count'), minor >= 168);
      const { item } = payload;
      const step = scenarios[name][steps.length];
      if (!aside) expected.push('Synthetic question ' + step + '.');
      if (item.phase === 'commentary') {
        assert.equal(aside, false);
        aside = true;
        assert.equal(name, 'commentary');
        assert.equal(item.content[0].text, 'Synthetic progress.');
      } else {
        assert.equal(item.content[0].text, answer(step));
        steps.push(step);
      }
      const mark = item.moderation;
      if (mark != null) moderation[step] = Object.keys(mark).sort();
      if (mark == null || (typeof mark === 'object' && !Array.isArray(mark) &&
          mark.moderated === false && mark.display == null &&
          Object.keys(mark).every(k => ['display','moderated','promptWellbeingResults'].includes(k)))) {
        expected.push(item.content[0].text);
      } else assert.equal(parsed.reason, 'non_conversation');
    }
    start = end;
  }
  assert.deepEqual(steps, scenarios[name]);
  if (name === 'commentary') assert.ok(aside);
  assert.deepEqual(messages, expected);
  cases[name] = { lines: lines.length, messages: messages.length, sha256: sha(bytes) };
}
for (const step of minor >= 178 ? scenarios.sequence.filter(flagged) : minor >= 169 ? ['positive','negative'] : []) {
  assert.ok(moderation[step]?.includes('moderated'), step);
}
await writeFile(join(root, 'manifest.json'), JSON.stringify({ version, cases, moderation,
  payloadKeys: [...payloadKeys].sort(), replyKeys: [...replyKeys].sort(), isolation,
  scriptSha256: sha(await readFile(new URL(import.meta.url))) }, null, 2));
