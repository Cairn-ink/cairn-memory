// A recalled memory comes with the day it was saved. Its own words have no date.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

const hook = fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url));
const memory = (index, createdAt, content) => ({ id: `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`, content,
  kind: 'decision', scope: 'personal', projectId: null, origin: 'agent-inferred', confidence: 0.9, createdAt, updatedAt: '2026-12-01T00:00:00Z',
  receipts: [{ client: 'claude-code', sessionId: 'source', eventId: 'source-event', role: 'user', excerpt: 'Synthetic excerpt.', createdAt: '2026-12-01T00:00:00Z' }] });

async function recalled(t, memories, zone) {
  const workspace = createTestWorkspace(t, { prefix: 'recall-date-' }), dataDir = join(workspace.path, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/api/memory/recall' ? { memories } : { paused: false, generation: 0, enforced: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const child = spawn(process.execPath, [hook, 'recall'], { stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: workspace.path, TZ: zone, CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`, CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-token',
      CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'true', CLAUDE_PLUGIN_OPTION_TELEMETRY: 'false' } });
  let output = '';
  child.stdout.on('data', chunk => output += chunk);
  child.stdin.end(JSON.stringify({ session_id: 'synthetic-session', cwd: '/synthetic/project', prompt: 'When do we back up?' }));
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 0);
  return JSON.parse(output).hookSpecificOutput.additionalContext.split('\n').slice(1);
}

test('every recalled memory shows the day it was saved, on the calendar of this computer', async t => {
  const saved = [memory(1, '2026-12-01T20:00:00.000Z', 'Back up tomorrow.'), memory(2, '2026-01-01T03:00:00Z', 'Back up on Thursdays.')];
  const lines = days => [
    `- [${saved[0].id}] (agent-inferred, personal, ${days[0]}, confidence 0.90; receipt claude-code/user: Synthetic excerpt.) Back up tomorrow.`,
    `- [${saved[1].id}] (agent-inferred, personal, ${days[1]}, confidence 0.90; receipt claude-code/user: Synthetic excerpt.) Back up on Thursdays.`,
  ];
  assert.deepEqual(await recalled(t, saved, 'UTC'), lines(['2026-12-01', '2026-01-01']));
  assert.deepEqual(await recalled(t, saved, 'Asia/Taipei'), lines(['2026-12-02', '2026-01-01']));
  assert.deepEqual(await recalled(t, saved, 'America/Los_Angeles'), lines(['2026-12-01', '2025-12-31']));
});
