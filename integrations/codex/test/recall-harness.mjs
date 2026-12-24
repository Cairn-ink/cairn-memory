// A prompt on a computer with cloud memory. The website and the service are stand-ins.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { recallContext } from '../hosted-lifecycle.mjs';

export const active = { paused: false, generation: 0, enforced: true }, paused = { paused: true, generation: 1, enforced: true };
export const memories = [{ id: '12345678-1234-4234-8234-123456789abc', content: 'Synthetic memory.', kind: 'preference',
  scope: 'personal', projectId: null, origin: 'explicit', confidence: 1,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
  receipts: [{ client: 'codex', sessionId: 's', eventId: 'e', role: 'user', excerpt: 'Synthetic memory.', createdAt: '2026-10-01T00:00:00Z' }] }];

export async function computer(t) {
  const root = join(createTestWorkspace(t).path, 'state');
  await mkdir(root, { mode: 0o700 });
  const f = { config: { root, endpoint: 'http://127.0.0.1:1' }, website: active, asked: [], bodies: [], onPause() {}, onSearch() {},
    search: () => Response.json({ memories }) };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/pause-state')) {
      const reply = f.website;
      f.asked.push('pause'); await f.onPause();
      return Response.json(reply);
    }
    const body = JSON.parse(options.body);
    f.asked.push(url.endsWith('/context-read') ? 'short' : 'session_id' in body ? 'search' : 'search again');
    f.bodies.push(body);
    const reply = await f[f.asked.at(-1) === 'short' ? 'short' : 'search'](f.asked.at(-1), options.signal); await f.onSearch();
    return reply;
  });
  // More time than a hook has: these tests are about the order of questions, also on a busy computer.
  f.ask = ({ enabled = async () => true, afterRecall, deliver, deadlineMs = performance.now() + 20_000, signal = AbortSignal.timeout(25_000) } = {}) => recallContext(
    { prompt: 'Synthetic question', session_id: 's' }, f.config, 'synthetic-token', 'a'.repeat(64), signal, enabled, afterRecall, deliver, { deadlineMs });
  return f;
}
