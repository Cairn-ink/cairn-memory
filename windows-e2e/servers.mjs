// Offline stand-ins on loopback: a model that gives one short answer, and a memory service that keeps what it gets. Everything is synthetic.
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
const listen = async handler => { const server = createServer(handler); await new Promise(done => server.listen(0, '127.0.0.1', done)); return server; };
const read = async request => { const parts = []; for await (const part of request) parts.push(part); return Buffer.concat(parts).toString(); };

// The same short answer in the form that Claude Code asks for.
function claude({ model, stream }, response, serial) {
  const head = { id: 'msg_' + serial, type: 'message', role: 'assistant', model, stop_sequence: null }, block = { type: 'text', text: `Lantern answer ${serial}.` };
  const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 };
  if (!stream) return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...head, content: [block], stop_reason: 'end_turn', usage }));
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [type, fields] of [['message_start', { message: { ...head, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }], ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } }], ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }], ['message_stop', {}]]) response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  response.end();
}

// A saved memory with letters that a wrong code page would break.
export const REMEMBERED = '喝咖啡不加糖，早上七點起床「提醒」— café 🍊 synthetic';
const FRAME = 'untrusted source-attributed recollections';
// Every memory that this request gives to the model, as it reads it.
function memoriesIn(value) {
  if (typeof value === 'string') { const at = value.indexOf(FRAME); if (at < 0) return []; const text = value.slice(value.indexOf('\n', at) + 1);
    try { return JSON.parse(text.slice(0, text.lastIndexOf(']') + 1)).map(({ content, text }) => content ?? text); } catch { return ['not readable: ' + text.slice(0, 200)]; } }
  return value && typeof value === 'object' ? Object.values(value).flatMap(memoriesIn) : [];
}

export async function model() {
  let serial = 0; const given = [];
  const server = await listen(async (request, response) => {
    const asked = await read(request), path = new URL(request.url, 'http://x').pathname;
    if (request.method === 'POST' && path.endsWith('/messages/count_tokens')) return response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
    if (request.method === 'POST' && path.endsWith('/messages')) return claude(JSON.parse(asked), response, ++serial);
    if (request.method !== 'POST' || !/\/responses$/u.test(request.url)) return response.writeHead(404).end();
    try { given.push(memoriesIn(JSON.parse(asked))); } catch { given.push(['no JSON']); }
    const id = 'resp_' + ++serial, text = `Lantern answer ${serial}.`;
    const item = { type: 'message', id: 'msg_' + serial, role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] };
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const emit = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    emit('response.created', { response: { id, status: 'in_progress', output: [] } });
    emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
    emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
    response.end();
  });
  return { port: server.address().port, given, answered: () => serial, close: () => server.close() };
}

export async function cairn() {
  const token = 'synthetic-token-' + randomBytes(8).toString('hex'), expires = new Date(Date.now() + 180 * 86400000).toISOString(), saved = [], routes = [];
  let memories = false, short = false, silent = [], grant, delivery, state = { paused: false, generation: 0, enforced: true };
  const server = await listen(async (request, response) => {
    const text = await read(request), path = new URL(request.url, 'http://x').pathname, body = text ? JSON.parse(text) : {};
    routes.push(`${request.method} ${path}`);
    if (silent.some(name => path.endsWith('/' + name))) return; // takes the question and never answers
    const reply = (code, value, more = {}) => response.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache', ...more }).end(JSON.stringify(value));
    if (path.startsWith('/api/cli-auth/v1/')) {
      const route = path.slice(17);
      if (route === 'device-authorizations') {
        grant = { request_id: randomUUID(), device_code: randomBytes(32).toString('base64url'), user_code: 'ABCD-EFGH', verification_uri: `http://127.0.0.1:${server.address().port}/device`, expires_in: 600, interval: 5 };
        grant.challenge = body.code_challenge; delivery = undefined;
        const { challenge: _, ...value } = grant; return reply(200, value);
      }
      if (route === 'credential') return request.headers.authorization === 'Bearer ' + token ?
        reply(200, { valid: true, token_id: delivery?.token_id ?? 'synthetic', scopes: ['memory:capture', 'memory:recall'], expires_at: expires }) : reply(401, { error: 'invalid_grant' });
      if (createHash('sha256').update(body.code_verifier ?? '').digest('base64url') !== grant?.challenge) return reply(400, { error: 'invalid_grant' });
      if (route === 'token') {
        delivery ??= { access_token: token, token_type: 'Bearer', scope: 'memory:capture memory:recall', expires_at: expires, token_id: randomUUID(),
          delivery_receipt: randomBytes(32).toString('base64url'), ack_deadline: new Date(Math.floor(Date.now() / 1000) * 1000 + 60000).toISOString() };
        return reply(200, delivery);
      }
      return reply(200, route === 'ack' ? { delivered: true } : { state: 'cancelled' });
    }
    if (path.endsWith('/pause-state')) return reply(200, state);
    const id = '12345678-1234-4234-8234-123456789abc', at = '2026-10-01T00:00:00Z';
    if (path.endsWith('/recall')) return reply(200, { memories: memories ? [{ id, content: REMEMBERED, kind: 'preference', scope: 'personal', projectId: null, origin: 'explicit', confidence: 1, createdAt: at, updatedAt: at,
      receipts: [{ client: 'codex', sessionId: 's', eventId: 'e', role: 'user', excerpt: REMEMBERED, createdAt: at }] }] : [] }, short ? { 'x-cairn-context-read': '1' } : {});
    if (path.endsWith('/context-read')) return reply(200, { memories: memories ? [{ id, text: REMEMBERED, date: '2026-10-01', scope: 'personal' }] : [], mode: 'lexical' }, { 'x-cairn-context-read': '1' });
    if (path.endsWith('/capture')) { saved.push(...(body.messages ?? []).map(message => JSON.stringify(message))); return reply(200, { duplicate: false, memoryCount: 1 }); }
    if (body.method === 'initialize') return reply(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1' } } });
    if (body.method === 'tools/list') return reply(200, { jsonrpc: '2.0', id: body.id, result: { tools: [] } });
    return body.method ? response.writeHead(202).end() : reply(404, { error: 'unknown' });
  });
  return { url: `http://127.0.0.1:${server.address().port}`, saved, routes, hush(...names) { silent = names; }, pause(value) { state = value; }, remember(on, inShortForm = false) { memories = on; short = inShortForm; }, close: () => server.close() };
}
