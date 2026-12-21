import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';
import { readControlState } from '../../client/control-state.mjs';
import { resolveClient } from '../../client/pairing.mjs';
import { privateWrite } from '../../client/private-state.mjs';
import { withLockClock } from '../../client/testing/lock-contention.mjs';
import { hostedTargetId } from '../../client/transport-hosted.mjs';
import { cursorPath, readCursor } from '../cursor.mjs';
import { observeHostedPause } from '../hosted-lifecycle.mjs';
import { clientOptions, writeCredential, writePromptRecall } from '../installed-state.mjs';
import { runInstalled } from '../installed.mjs';
import { binaryIdentity, qualifyBinary } from '../qualification.mjs';
import { formatFixture } from './format-fixtures.mjs';
import { header, item, session } from './helpers.mjs';

test('a Codex prompt boundary written during website pause cannot send the paused turn after resume', { timeout: 15000 }, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-resume-rotation-' });
  const home = join(path, 'home');
  const root = join(home, 'state');
  const installation = join(home, 'cairn', 'installation.json');
  const token = 'synthetic-token';
  const hostVersion = '0.166.0';
  const host = { binaryPath: process.execPath, identity: await binaryIdentity(process.execPath), kind: 'cli' };
  const config = { version: 1, enabled: true, hostVersion, codex: host.binaryPath, node: process.execPath,
    home, root, pairingRecord: null, usesClaude: false, endpoint: 'http://127.0.0.1:1',
    runtime: path, dailyCap: 100, captureExec: false };
  await mkdir(root, { recursive: true, mode: 0o700 });
  await privateWrite(installation, JSON.stringify(config));
  await writeCredential(installation, config.endpoint, token);
  await writePromptRecall(installation, false);
  const qualified = await qualifyBinary(installation, host, { collect: async () => ({
    version: hostVersion, evidence: await formatFixture(hostVersion), binarySha256: 'a'.repeat(64),
  }) });
  assert.equal(qualified.status, 'qualified');
  assert.equal((await resolveClient({ ...clientOptions(config), initialize: true })).enabled, true);
  await privateWrite(policyPath(root, config.endpoint), JSON.stringify({ version: 1, concurrency: 2, dailyCap: 100 }));

  let remote = { paused: false, generation: 0, enforced: true };
  const captureBodies = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/pause-state')) return Response.json(remote);
    assert.ok(url.endsWith('/capture'), 'unexpected request');
    captureBodies.push(options.body);
    return Response.json({ duplicate: false, memoryCount: 1 });
  });
  await observeHostedPause(config, token);

  const rollout = join(path, 'rollout.jsonl');
  const prefix = header({ source: 'cli', cli_version: hostVersion }) + item('SYNTHETIC_OLD_HISTORY');
  await writeFile(rollout, prefix);
  const cp = cursorPath(root, hostedTargetId(config), session);
  const run = (event, input, extra = {}) => runInstalled(installation, event, Readable.from([Buffer.from(JSON.stringify(input))]), {
    signal: AbortSignal.timeout(10000), detectHost: async () => host, ...extra,
  });
  const hook = (event, extra) => run(event, { hook_event_name: event, session_id: session, cwd: path,
    transcript_path: rollout, prompt: 'Synthetic prompt' }, extra);
  const appendTurn = async (marker, id) => appendFile(rollout, item(marker, id) + item(marker, id + 1, 'assistant'));
  // The Stop hook's 750 ms wall-clock budget is product behavior, pinned by the
  // A5/A9 deadline tests, and it includes launch(). Production launch() only
  // spawns the detached worker. Here launch() records the handoff, the hook runs
  // on the virtual lock clock, and the worker runs after the hook returns, so a
  // slow runner cannot expire the hook before it launches the capture.
  const handoffs = [], stops = [];
  const launch = async (_installation, _config, input) => { handoffs.push(input); };
  const stop = async () => {
    const began = performance.now();
    await withLockClock(t, () => hook('Stop', { launch }));
    const launched = handoffs.splice(0);
    for (const input of launched) await run('worker', JSON.parse(input));
    stops.push({ launches: launched.length, captures: captureBodies.length, ms: Math.round(performance.now() - began) });
  };

  remote = { ...remote, paused: true, generation: 1 };
  await hook('SessionStart');
  assert.equal(await readCursor(cp), null, 'paused SessionStart writes no boundary');
  const pausedGeneration = (await readControlState(root)).generation;
  assert.notEqual(pausedGeneration, 'initial', 'website pause observed');
  await hook('UserPromptSubmit');
  const boundary = await readCursor(cp);
  assert.equal(boundary.offset, Buffer.byteLength(prefix), 'prompt writes the EOF boundary during the pause');
  assert.equal(boundary.generation, pausedGeneration);
  const marker = 'SYNTHETIC_PAUSED_CODEX_MARKER';
  await appendTurn(marker, 1);
  await stop();
  assert.equal(captureBodies.length, 0, 'paused Stop sends no capture');

  remote = { ...remote, paused: false };
  await hook('UserPromptSubmit');
  await appendTurn('SYNTHETIC_FIRST_AFTER_RESUME', 3);
  await stop();
  await hook('UserPromptSubmit');
  await appendTurn('SYNTHETIC_SECOND_AFTER_RESUME', 5);
  await stop();

  t.diagnostic(JSON.stringify({ stops }));
  // Every Stop launches its worker; the worker of the paused one sends nothing.
  assert.deepEqual(stops.map(s => s.launches), [1, 1, 1], 'each Stop launches its worker');
  assert.equal(captureBodies.some(body => body.includes(marker)), false, 'paused marker must never appear in a capture body');
  assert.ok(captureBodies.some(body => body.includes('SYNTHETIC_SECOND_AFTER_RESUME')), 'capture recovers after the EOF boundary');
});
