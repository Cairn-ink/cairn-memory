import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { checkout, fixture, invoke } from './capture-decision-model.mjs';
import { linux, readJSON } from './local-cutover-fix-support.mjs';

function installation(t, client) {
  const { path } = createTestWorkspace(t, { prefix: 'earlier-choice-' }), parent = join(path, 'home');
  mkdirSync(parent, { mode: 0o700 });
  const f = fixture(parent, checkout, join(path, 'compile')), codex = client === 'codex', sessions = join(f.root, 'capture', client, 'state/sessions');
  const run = (command, legacy) => { const { status, stdout, stderr } = invoke(f, command, legacy); assert.equal(status, 0, stdout + stderr); };
  const folder = join(f.home, codex ? '.codex/sessions' : '.claude/projects/synthetic');
  const conversation = () => {
    const session = randomUUID(), transcript = join(folder, session + '.jsonl');
    const fire = event => {
      const { hooks = {} } = readJSON(f.native[client]), first = !existsSync(transcript);
      if (first && codex) begin();
      for (const { command } of (hooks[event] ?? []).flatMap(group => group.hooks)) {
        const input = JSON.stringify({ session_id: session, transcript_path: transcript, hook_event_name: event, ...(event === 'SessionStart' && { source: first ? 'startup' : 'resume' }) });
        const { status } = spawnSync(...(codex ? [join(f.bin, 'codex'), ['run-hook', command]] : ['/bin/sh', ['-c', command]]), { env: f.env, input, timeout: 45000 });
        assert.equal(status, 0);
      }
    };
    const begin = () => {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(transcript, codex ? JSON.stringify({ type: 'session_meta', payload: { id: session, cli_version: '0.162.0', history_mode: 'paginated',
        source: 'cli', originator: 'codex-tui' } }) + '\n' : '', { mode: 0o600 });
    };
    return { fire, say(name, open) {
      if (open) fire('SessionStart');
      if (!existsSync(transcript)) begin();
      fire('UserPromptSubmit');
      const id = randomUUID(), timestamp = new Date().toISOString(), content = [{ type: 'text', text: 'Synthetic ' + name }];
      appendFileSync(transcript, JSON.stringify(codex ? { type: 'event_msg', timestamp, payload: { type: 'item_completed', thread_id: session, turn_id: id,
        item: { type: 'UserMessage', id, content } } } : { type: 'user', timestamp, uuid: id, promptSource: 'typed', message: { role: 'user', content } }) + '\n');
      fire('Stop');
    } };
  };
  const positions = () => new Map(readdirSync(sessions).filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
    .map(name => [name, readFileSync(join(sessions, name), 'utf8')]));
  const saved = () => {
    const { migration: { cutover } } = readJSON(join(f.root, 'installation.json'));
    const db = new DatabaseSync(captureTargetFor(cutover.sourcePath, cutover.attemptId), { readOnly: true });
    try {
      return db.prepare('SELECT content FROM cairn_raw_messages').all().map(({ content }) => JSON.parse(content))
        .filter(text => text.startsWith('Synthetic ')).map(text => text.slice(10)).sort();
    } finally { db.close(); }
  };
  // The database is busy while a person types, so the message waits in the position of the conversation.
  const whileBusy = work => {
    const db = new DatabaseSync(readJSON(join(f.root, 'installation.json')).database.path);
    try { db.exec('BEGIN IMMEDIATE'); work(); }
    finally { db.close(); }
  };
  // Another engine is due when the program of the present one is gone.
  const breakEngine = () => {
    const capture = join(f.root, 'capture', client), generation = readdirSync(capture).find(name => name.startsWith('core-'));
    const { executable } = readJSON(join(capture, generation, 'binding.json'));
    renameSync(executable, executable + '.gone');
  };
  return { breakEngine, sessions, whileBusy, run, conversation, positions, saved, write: (name, text, mode = 0o600) => writeFileSync(join(sessions, name), text, { mode }) };
}

// The previous engine gives saving a new authority each time it is turned on, and moves the position of a
// conversation when it meets that conversation again. The upgrade can come before that.
for (const client of ['claude', 'codex']) {
  test('a conversation from before saving was turned off and on is saved again after the upgrade, ' + client, linux, t => {
    const { run, conversation, positions, saved, write } = installation(t, client);
    run('setup --local', true);
    const blocked = conversation(), left = conversation(), once = conversation(), visited = conversation();
    for (const [name, talk] of Object.entries({ blocked, left, once, visited })) {
      talk.say(name + ' first', true);
      talk.say(name + ' second');
      if (talk !== blocked) continue;
      const [[file, text]] = positions();
      write(file, JSON.stringify({ ...JSON.parse(text), blockedReason: 'capture_refused' }));
    }
    const before = positions(), [refused] = [...before.keys()].filter(name => JSON.parse(before.get(name)).blockedReason);
    assert.equal(before.size, 4);
    let last = before;
    for (const round of ['one', 'two']) {
      run('config --local-capture off');
      for (const [name, talk] of Object.entries({ left, once, visited })) talk.say(name + ' while off');
      run('config --local-capture on');
      if (round === 'one') once.say('once again', true);
      last = positions();
      visited.say('visited ' + round, true);
    }
    const [moved, ...others] = [...positions()].filter(([name, text]) => last.get(name) !== text);
    assert.equal(others.length, 0);
    run('setup --local');
    visited.say('visited while waiting');
    run('local-cutover --confirm');

    assert.deepEqual([...positions()].sort(), [moved, [refused, before.get(refused)]].sort());
    for (const [name, talk] of Object.entries({ blocked, left, once, visited })) {
      talk.say(name + ' after', true);
      talk.say(name + ' later');
    }
    assert.deepEqual(saved(), ['blocked first', 'blocked second', 'left after', 'left first', 'left later', 'left second',
      'once after', 'once again', 'once first', 'once later', 'once second',
      'visited after', 'visited first', 'visited later', 'visited one', 'visited second', 'visited two', 'visited while waiting']);
  });

  test('the upgrade keeps every position when saving was never turned off, and passes a damaged one, ' + client, linux, t => {
    const { run, conversation, positions, saved, write } = installation(t, client);
    run('setup --local', true);
    const talk = conversation();
    talk.say('first', true);
    const whole = JSON.parse([...positions().values()][0]), earlier = { ...whole, authorityCommitment: 'e'.repeat(64) };
    for (const [letter, position] of Object.entries({ a: '{', b: 'null', c: JSON.stringify({ ...whole, authorityCommitment: undefined }), d: JSON.stringify(earlier) }))
      write(letter.repeat(64) + '.json', position);
    // The files of one conversation go together.
    write('d'.repeat(64) + '.claim.json', '{}', 0o400);
    const before = positions();
    assert.equal(before.size, 5);
    run('setup --local');
    talk.say('while waiting');
    run('local-cutover --confirm');
    assert.deepEqual(positions(), before);
    talk.say('after', true);
    assert.deepEqual(saved(), ['after', 'first', 'while waiting']);
  });

  test('the next engine helps a conversation that an earlier installer left behind in the same way, ' + client, linux, t => {
    const { breakEngine, sessions, run, conversation, positions, saved } = installation(t, client);
    run('setup --local', true);
    const left = conversation(), visited = conversation();
    for (const [name, talk] of Object.entries({ left, visited })) talk.say(name + ' first', true);
    run('config --local-capture off');
    left.say('left while off');
    run('config --local-capture on');
    visited.say('visited again', true);
    run('setup --local');
    const before = positions();
    cpSync(sessions, sessions + '.earlier', { recursive: true });
    run('local-cutover --confirm');
    const kept = positions();
    assert.deepEqual([before.size, kept.size], [2, 1]);
    // An earlier installer kept both positions.
    cpSync(sessions + '.earlier', sessions, { recursive: true });
    left.say('left refused', true);
    visited.say('visited more', true);
    // Nothing changes while the engine stays the same.
    const last = positions();
    run('setup --local');
    assert.deepEqual(positions(), last);
    breakEngine();
    run('setup --local');
    assert.deepEqual([...positions()], [...last].filter(([name]) => kept.has(name)));
    left.say('left after', true);
    visited.say('visited after', true);
    assert.deepEqual(saved(), ['left after', 'left first', 'visited after', 'visited again', 'visited first', 'visited more']);
  });

  test('a message that was on its way is saved once after the upgrade, ' + client, linux, t => {
    const { whileBusy, run, conversation, positions, saved, write } = installation(t, client), talks = [];
    run('setup --local', true);
    // Not sent yet, and sent without an answer.
    for (const name of ['prepared', 'sent']) {
      const talk = conversation();
      talk.say(name + ' first', true);
      const [file] = [...positions().keys()].filter(file => !talks.some(([, , other]) => other === file));
      whileBusy(() => talk.say(name + ' held'));
      const position = JSON.parse(positions().get(file)), { pending } = position;
      assert.equal(pending?.state, 'prepared');
      if (name === 'sent') {
        Object.assign(pending, { state: 'dispatched', attempts: 1, lastAttemptAt: Date.now() - 300000, nextEligibleAt: Date.now() - 20000 });
        write(file, JSON.stringify(position));
      }
      talks.push([name, talk, file]);
    }
    const before = positions();
    run('setup --local');
    run('local-cutover --confirm');
    assert.deepEqual(positions(), before);
    for (const [name, talk] of talks) {
      talk.say(name + ' after', true);
      talk.say(name + ' later');
    }
    assert.deepEqual(saved(), talks.flatMap(([name]) => ['after', 'first', 'held', 'later'].map(text => name + ' ' + text)));
  });
}
