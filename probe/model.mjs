// Offline stand-in for the model: every question gets one short answer.
import { createServer } from 'node:http';
export async function standIn() {
  let serial = 0; const seen = [];
  const server = createServer(async (request, response) => {
    const parts = []; for await (const part of request) parts.push(part);
    seen.push(`${request.method} ${request.url}`);
    if (request.method !== 'POST' || !/\/responses$/u.test(request.url)) { response.writeHead(404).end(); return; }
    const id = 'resp_' + ++serial, text = `Synthetic answer ${serial}.`;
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
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { port: server.address().port, seen, close: () => server.close() };
}
