import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runForwarder } from '../local-forwarder.mjs';
import { workspace } from './local-daemon-support.mjs';

// Match the supervised daemon's Node configuration.
process.execArgv = [];

// The forwarder's maximum budget: the regression is the retry path, not runner speed.
const connectMs = 10000;

async function forwardWithConnectError(t, code) {
  const w = await workspace(t);
  const existing = w.forward();
  existing.release();
  const { incarnation, owner } = await w.connect(existing);
  const input = new PassThrough();
  const output = new PassThrough();
  const candidates = [];
  const createConnection = net.createConnection;
  let calls = 0;
  let attached;
  const mock = t.mock.method(net, 'createConnection', (...args) => {
    if (++calls !== 1) return createConnection(...args);
    // Fail while the forwarder is waiting for the connect event.
    const socket = new net.Socket();
    queueMicrotask(() => socket.destroy(Object.assign(new Error(code), { code })));
    return socket;
  });
  syncBuiltinESMExports();
  const start = performance.now();
  try {
    const result = await runForwarder(w.args, {
      root: join(w.root, 'run'), environment: {}, input, output, connectMs,
      onCandidate: child => candidates.push(once(child, 'exit')),
      onConnected({ ready }) {
        attached = { incarnation: ready.metadata.incarnation, owner: ready.metadata.owner, elapsedMs: performance.now() - start };
        input.end();
      },
    });
    return { result, attached, calls, incarnation, owner };
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    input.destroy();
    output.destroy();
    await Promise.all(candidates);
  }
}

test('one connect ECONNRESET retries and authenticates within the original budget', { timeout: 15000 }, async t => {
  const { result, attached, calls, incarnation, owner } = await forwardWithConnectError(t, 'ECONNRESET');
  assert.equal(result, null, 'forwarder must connect after one reset: ' + JSON.stringify(result));
  assert.equal(calls, 2);
  assert.equal(attached?.incarnation, incarnation);
  assert.deepEqual(attached.owner, owner);
  assert.ok(attached.elapsedMs < connectMs, `authenticated in ${attached.elapsedMs} ms with a ${connectMs} ms budget`);
  t.diagnostic(`authenticated in ${attached.elapsedMs.toFixed(1)} ms after ${calls} connect attempts (budget ${connectMs} ms)`);
});

test('a non-retryable connect error still refuses without another attempt', { timeout: 15000 }, async t => {
  const { result, attached, calls } = await forwardWithConnectError(t, 'EACCES');
  assert.deepEqual(result, { refused: 'daemon_transport', cause: { name: 'Error', code: 'EACCES' } });
  assert.equal(calls, 1);
  assert.equal(attached, undefined);
});
