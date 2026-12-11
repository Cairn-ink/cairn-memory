import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureCursorPath } from '../lib/capture-cursor.mjs';
import { harness, row } from './capture-window-harness.mjs';

const active = { paused: false, generation: 0, enforced: true };
const paused = { ...active, paused: true, generation: 1 };
const resumed = { ...active, generation: paused.generation };
const pausedMarker = 'SYNTHETIC_PAUSED_MARKER';

function turnRows(id) {
  const timestamp = new Date().toISOString();
  return row(`${id}-user`, timestamp) + row(`${id}-assistant`, timestamp, { type: 'assistant' });
}

async function fixture(t, options) {
  let remote = active;
  const f = await harness(t, { ...options, pauseState: () => remote });
  const conversation = (id, transcript = join(f.workspace.path, `${id}.jsonl`)) => {
    const input = { session_id: id, transcript_path: transcript };
    const run = (action, extra) => f.run(action, { ...input, ...extra });
    return {
      transcript, run,
      async start() {
        await run('start-boundary');
        await run('start');
      },
      async turn(marker) {
        await run('recall', { prompt: marker });
        await appendFile(transcript, turnRows(marker));
        await run('capture');
      },
      async cursor() {
        try { return JSON.parse(await readFile(captureCursorPath(f.dataDir, id), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      },
    };
  };
  const original = conversation(f.sessionId, f.transcript);
  await f.write('');
  await original.start();
  await original.turn('SYNTHETIC_BEFORE_PAUSE');
  const captureBodies = () => f.requests.filter(request => request.url.endsWith('/capture')).map(request => request.body);
  const sent = marker => captureBodies().some(body => body.includes(marker));
  assert.ok(sent('SYNTHETIC_BEFORE_PAUSE'), 'capture works before pause');
  return {
    ...f, original, conversation, sent,
    async pause() {
      remote = paused;
      const requests = f.requests.length;
      await original.run('capture');
      assert.ok(f.requests.slice(requests).some(request => request.url.endsWith('/pause-state')), 'hook observed website pause');
    },
    resume() { remote = resumed; },
    assertNoPausedCapture() {
      assert.equal(sent(pausedMarker), false, 'paused marker must never appear in a capture body');
    },
  };
}

for (const portable of [false, true]) {
  test(`R1 existing transcript opened during website pause${portable ? ' in portable mode' : ''}`, { timeout: 60000 }, async t => {
    const f = await fixture(t, { portable });
    await f.pause();
    const reopened = f.conversation('synthetic-reopened');
    const prefix = turnRows('SYNTHETIC_OLD_HISTORY');
    await writeFile(reopened.transcript, prefix);
    await reopened.start();
    assert.equal((await reopened.cursor()).offset, Buffer.byteLength(prefix), 'start writes an EOF cursor during the pause');
    await reopened.turn(pausedMarker);
    f.resume();
    await reopened.turn('SYNTHETIC_FIRST_AFTER_RESUME');
    await reopened.turn('SYNTHETIC_SECOND_AFTER_RESUME');
    f.assertNoPausedCapture();
    assert.ok(f.sent('SYNTHETIC_SECOND_AFTER_RESUME'), 'capture recovers after the EOF boundary');
  });
}

test('R2 session open before website pause', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  await f.pause();
  await f.original.turn(pausedMarker);
  f.resume();
  await f.original.turn('SYNTHETIC_FIRST_AFTER_RESUME');
  await f.original.turn('SYNTHETIC_SECOND_AFTER_RESUME');
  f.assertNoPausedCapture();
});

test('R3 new session with a missing transcript during website pause', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  await f.pause();
  const fresh = f.conversation('synthetic-fresh');
  await fresh.start();
  await fresh.turn(pausedMarker);
  f.resume();
  await fresh.turn('SYNTHETIC_FIRST_AFTER_RESUME');
  await fresh.turn('SYNTHETIC_SECOND_AFTER_RESUME');
  f.assertNoPausedCapture();
});

test('R4 existing transcript opened during local pause', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  await f.original.run('pause');
  const reopened = f.conversation('synthetic-reopened');
  await writeFile(reopened.transcript, turnRows('SYNTHETIC_OLD_HISTORY'));
  await reopened.start();
  assert.equal(await reopened.cursor(), undefined, 'local pause prevents a start cursor');
  await reopened.turn(pausedMarker);
  await f.original.run('resume');
  await reopened.turn('SYNTHETIC_FIRST_AFTER_RESUME');
  await reopened.turn('SYNTHETIC_SECOND_AFTER_RESUME');
  f.assertNoPausedCapture();
});

for (const exists of [false, true]) {
  test(`R5 new conversation immediately after website resume with ${exists ? 'an existing' : 'a missing'} transcript`, { timeout: 60000 }, async t => {
    const f = await fixture(t);
    await f.pause();
    await f.original.turn(pausedMarker);
    const fresh = f.conversation('synthetic-fresh');
    if (exists) await writeFile(fresh.transcript, turnRows(pausedMarker));
    f.resume();
    await fresh.start();
    await fresh.turn('SYNTHETIC_NEW_FIRST_TURN');
    await fresh.turn('SYNTHETIC_NEW_SECOND_TURN');
    await f.original.turn('SYNTHETIC_ORIGINAL_AFTER_RESUME');
    f.assertNoPausedCapture();
    t.diagnostic(`first turn captured=${f.sent('SYNTHETIC_NEW_FIRST_TURN')}; second turn captured=${f.sent('SYNTHETIC_NEW_SECOND_TURN')}`);
  });
}
