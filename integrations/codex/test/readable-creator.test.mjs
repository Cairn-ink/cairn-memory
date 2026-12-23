import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { readableCreator as local } from '../../../packaging/core-local/capture-codex-qualification.mjs';
import { readableCreator, binaryIdentity, qualifyBinary } from '../qualification.mjs';
import { runInstalled } from '../installed.mjs';
import { writeCredential } from '../installed-state.mjs';
import { privateWrite } from '../../client/private-state.mjs';
import { policyPath } from '../../client/automatic-policy.mjs';
import { withLockClock } from '../../client/testing/lock-contention.mjs';
import { header, item, session } from './helpers.mjs';
import { formatFixture } from './format-fixtures.mjs';

test('both readers compare all three creator numbers', () => {
  for (const check of [local, readableCreator]) {
    for (const value of ['0.157.1', '0.157.1-alpha', '0.158.0+test', '0.1000.0', '1.0.0']) assert.equal(check(value), true);
    for (const value of ['0.157.0', '0.99.999', '0.157', 'invalid', '1.0.0!', null]) assert.equal(check(value), false);
  }
});

for (const [creator, accepted] of [['0.999.1-beta', true], ['0.157.0', false], ['invalid', false]]) {
  test('installed cloud capture checks creator ' + creator, async t => {
    const { path } = createTestWorkspace(t);
    const home = join(path, 'home'), root = join(home, '.cairn-memory');
    const config = join(home, 'installation.json'), transcript = join(path, 'session.jsonl');
    const codex = join(path, 'codex'), endpoint = 'https://example.invalid', version = '1.1.0';
    await mkdir(root, { recursive: true, mode: 0o700 });
    await privateWrite(config, JSON.stringify({ version: 1, enabled: true, hostVersion: version, codex,
      node: process.execPath, home, root, pairingRecord: null, usesClaude: false, endpoint, runtime: path,
      dailyCap: 200, captureExec: false }));
    await writeCredential(config, endpoint, 'synthetic');
    await privateWrite(policyPath(root, endpoint), JSON.stringify({ version: 1, dailyCap: 200, concurrency: 2 }));
    await writeFile(codex, version, { mode: 0o700 });
    const host = { binaryPath: codex, kind: 'cli', identity: await binaryIdentity(codex) };
    const evidence = await formatFixture('0.167.2');
    evidence.appServer.ThreadItem.description = 'extra';
    assert.equal((await qualifyBinary(config, host, { collect: async () => ({ version, evidence }) })).status, 'qualified');
    const saved = [];
    t.mock.method(globalThis, 'fetch', async (url, wire) => {
      const route = new URL(url).pathname;
      if (route.endsWith('/pause-state')) return Response.json({ paused: false, generation: 0, enforced: true });
      if (route.endsWith('/recall')) return Response.json({ memories: [] });
      if (route.endsWith('/capture')) {
        saved.push(...JSON.parse(wire.body).messages.map(m => m.content));
        return Response.json({ duplicate: false, memoryCount: 1 });
      }
      throw Error('unexpected route');
    });
    let handoff;
    const invoke = (event, data) => withLockClock(t, () => runInstalled(config, event, Readable.from([Buffer.from(JSON.stringify(data))]), {
      signal: AbortSignal.timeout(60000), detectHost: async () => host,
      launch: async (_path, _config, content) => { handoff = JSON.parse(content); },
    }));
    const input = { session_id: session, cwd: home, transcript_path: transcript };
    await writeFile(transcript, header({ cli_version: creator, source: 'cli' }), { mode: 0o600 });
    await invoke('UserPromptSubmit', { ...input, hook_event_name: 'UserPromptSubmit', prompt: 'question' });
    await appendFile(transcript, item('question'));
    await invoke('Stop', { ...input, hook_event_name: 'Stop' });
    if (handoff) await invoke('worker', handoff);
    assert.equal(!!handoff, accepted);
    assert.deepEqual(saved, accepted ? ['question'] : []);
  });
}
