import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { withLockClock } from '../../client/testing/lock-contention.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';
import { resolveClient } from '../../client/pairing.mjs';
import { privateWrite } from '../../client/private-state.mjs';
import { observeHostedPause } from '../hosted-lifecycle.mjs';
import { clientOptions, writeCredential, writePromptRecall } from '../installed-state.mjs';
import { runInstalled } from '../installed.mjs';
import { binaryIdentity, qualifyBinary } from '../qualification.mjs';
import { formatFixture } from './format-fixtures.mjs';
import { header, item, session } from './helpers.mjs';

// The installed hooks, one conversation, and two transcript files A and B with the same header.
async function conversation(t) {
  const { path } = createTestWorkspace(t, { prefix: 'codex-transcript-path-' });
  const home = join(path, 'home'), root = join(home, 'state');
  const installation = join(home, 'cairn', 'installation.json'), token = 'synthetic-token', hostVersion = '0.166.0';
  const host = { binaryPath: process.execPath, identity: await binaryIdentity(process.execPath), kind: 'cli' };
  const config = { version: 1, enabled: true, hostVersion, codex: host.binaryPath, node: process.execPath,
    home, root, pairingRecord: null, usesClaude: false, endpoint: 'http://127.0.0.1:1',
    runtime: path, dailyCap: 100, captureExec: false };
  await mkdir(root, { recursive: true, mode: 0o700 });
  await privateWrite(installation, JSON.stringify(config));
  await writeCredential(installation, config.endpoint, token);
  await writePromptRecall(installation, false);
  await qualifyBinary(installation, host, { collect: async () => ({
    version: hostVersion, evidence: await formatFixture(hostVersion), binarySha256: 'a'.repeat(64),
  }) });
  await resolveClient({ ...clientOptions(config), initialize: true });
  await privateWrite(policyPath(root, config.endpoint), JSON.stringify({ version: 1, concurrency: 2, dailyCap: 100 }));
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/pause-state')) return Response.json({ paused: false, generation: 0, enforced: true });
    sent.push(...JSON.parse(options.body).messages.map(message => message.content));
    return Response.json({ duplicate: false, memoryCount: 1 });
  });
  await observeHostedPause(config, token);
  const a = join(path, 'a.jsonl'), b = join(path, 'b.jsonl');
  await writeFile(a, header({ source: 'cli', cli_version: hostVersion }));
  // A slow disk must not decide what a hook does: its clock only moves with the locks.
  const run = (event, input, extra = {}) => withLockClock(t, () => runInstalled(installation, event,
    Readable.from([Buffer.from(JSON.stringify(input))]), { signal: AbortSignal.timeout(10_000), detectHost: async () => host, ...extra }));
  const hook = (event, transcript, extra) => run(event, { hook_event_name: event, session_id: session, cwd: path,
    transcript_path: transcript, prompt: 'Synthetic prompt' }, extra);
  let id = 0;
  return { a, b, sent, hook,
    say: (transcript, text) => appendFile(transcript, item(text, ++id)),
    // Returns the worker of this Stop, so that a test can run it late.
    async stop(transcript) {
      const handoffs = [];
      await hook('Stop', transcript, { launch: async (_installation, _config, content) => { handoffs.push(content); } });
      return async () => { for (const content of handoffs) await run('worker', JSON.parse(content)); };
    },
    async turn(transcript, text) {
      await hook('UserPromptSubmit', transcript);
      await this.say(transcript, text);
      await (await this.stop(transcript))();
    },
  };
}

test('the first turn on a new transcript path is saved', { timeout: 20_000 }, async t => {
  const s = await conversation(t);
  await s.turn(s.a, 'On A');
  await copyFile(s.a, s.b);
  await s.turn(s.b, 'First on B');
  await s.turn(s.b, 'Second on B');
  assert.deepEqual(s.sent, ['On A', 'First on B', 'Second on B']);
});

test('the next turn on the older path is saved, although the worker of that path ran late', { timeout: 20_000 }, async t => {
  const s = await conversation(t);
  await s.hook('UserPromptSubmit', s.a);
  await s.say(s.a, 'On A');
  const late = await s.stop(s.a);
  await copyFile(s.a, s.b);
  await (await s.stop(s.b))();
  await late();
  await s.turn(s.a, 'Back on A');
  await s.turn(s.a, 'Again on A');
  assert.deepEqual(s.sent.filter(text => text !== 'On A'), ['Back on A', 'Again on A']);
});

test('a prompt on a new path does not drop a turn of the old path that still waits', { timeout: 20_000 }, async t => {
  const s = await conversation(t);
  await s.hook('UserPromptSubmit', s.a);
  await s.say(s.a, 'On A');
  const late = await s.stop(s.a);
  await copyFile(s.a, s.b);
  await s.hook('UserPromptSubmit', s.b);
  await late();
  assert.deepEqual(s.sent, ['On A']);
});
