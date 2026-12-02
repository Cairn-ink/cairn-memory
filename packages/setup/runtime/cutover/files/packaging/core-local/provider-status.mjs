import { randomBytes } from 'node:crypto';
import { chmod, readdir } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { physicalStore } from '../../adapters/mcp/local-daemon-identity.mjs';
import { daemonStoreKey } from '../../adapters/mcp/local-daemon-liveness.mjs';
import { checkedEntry, runtimeDirectory } from '../../adapters/mcp/local-daemon-state.mjs';

const sources = ['sweep', 'find_memory_candidates', 'read_memory_context', 'save', 'correct', 'import', 'recall', 'other'];
const outcomes = ['sent', 'refused', 'failed'];
const executions = ['daemon', 'in_process'];
const maximum = 4096;

export function providerCallStatus(execution) {
  const started_at = new Date(performance.timeOrigin).toISOString();
  const embeddings = Object.fromEntries(sources.map(source => [source, { sent: 0, refused: 0, failed: 0 }]));
  return {
    record(source, outcome) {
      embeddings[sources.includes(source) ? source : 'other'][outcome]++;
    },
    snapshot: () => ({ execution, started_at, counts: { embeddings } }),
  };
}

const prefix = store => 'c-' + store + '-';

export async function listenProviderStatus(directory, store, snapshot) {
  const path = join(directory.path, prefix(store) + randomBytes(8).toString('hex') + '.sock');
  if (Buffer.byteLength(path) > 100) return;
  await directory.validate();
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.setTimeout(500, () => socket.destroy());
    socket.end(JSON.stringify(snapshot()));
  });
  server.maxConnections = 16;
  server.on('error', () => {});
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.off('error', reject); resolve(); });
    });
    await chmod(path, 0o600);
    await checkedEntry(directory, path, { socket: true });
    server.unref();
    return () => new Promise(resolve => server.close(resolve));
  } catch (error) {
    if (server.listening) server.close();
    throw error;
  }
}

// Validate and rebuild the bounded reply before including it in operator output.
function readSnapshot(text) {
  const { execution, started_at, counts } = JSON.parse(text);
  if (!executions.includes(execution) || typeof started_at !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(started_at)) return;
  const entries = [];
  for (const source of sources) {
    const row = counts?.embeddings?.[source];
    if (outcomes.some(outcome => !Number.isSafeInteger(row?.[outcome]) || row[outcome] < 0) ||
        row.failed > row.sent) return;
    entries.push([source, { sent: row.sent, refused: row.refused, failed: row.failed }]);
  }
  return { execution, started_at, counts: { embeddings: Object.fromEntries(entries) } };
}

async function readSocket(directory, path, signal) {
  try {
    const before = await checkedEntry(directory, path, { socket: true });
    const text = await new Promise((resolve, reject) => {
      const socket = createConnection({ path, signal });
      let bytes = 0, chunks = [];
      socket.on('error', reject);
      socket.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maximum) socket.destroy();
        else chunks.push(chunk);
      });
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('close', () => resolve(''));
    });
    if (!text) return;
    const after = await checkedEntry(directory, path, { socket: true });
    if (before.dev === after.dev && before.ino === after.ino) return readSnapshot(text);
  } catch { /* A private endpoint can disappear when a process exits. */ }
}

export async function readProviderStatus(database) {
  const [directory, identity] = await Promise.all([runtimeDirectory(), physicalStore(database)]);
  const store = daemonStoreKey(identity);
  const names = (await readdir(directory.path)).filter(name =>
    name.startsWith(prefix(store)) && /^c-[a-f0-9]{12}-[a-f0-9]{16}\.sock$/u.test(name)).sort();
  const signal = AbortSignal.timeout(750);
  const rows = await Promise.all(names.map(name => readSocket(directory, join(directory.path, name), signal)));
  return rows.filter(row => row !== undefined).sort((a, b) => a.started_at.localeCompare(b.started_at));
}
