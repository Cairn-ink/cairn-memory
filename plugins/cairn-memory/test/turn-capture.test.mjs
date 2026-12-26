// One save holds one turn: where it ends, what it says about itself, and that a
// program's run is not saved.
import assert from 'node:assert/strict';
import { chmod, cp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { captureCursorPath } from '../lib/capture-cursor.mjs';
import { answerHash } from '../lib/turn-window.mjs';
import { setPaused } from '../lib/control-state.mjs';
import { conforms } from '../lib/hosted-contract.mjs';
import { captureEventId, legacyTranscriptMessages } from '../lib/transcript.mjs';
import { assistant, bytes, computer, jsonl, now, plugin, recorded, user } from './turn-capture-harness.mjs';

test('every batch is marked, and what the person said during the turn says how', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const talk = Array.from({ length: 24 }, (_, index) => assistant(`Synthetic step ${index}`, 'tool_use'));
  await f.write([...now(recorded['menu-several']), ...talk, ...now(recorded.between), ...now(recorded['plan-feedback'])]);
  await f.launch(); await f.settled();
  assert.equal(f.bodies.length, 2);
  for (const body of f.bodies) {
    assert.equal(body.window.marked, true);
    assert.equal(body.boundary, undefined);
    assert.equal(conforms('capture-request', body), true);
  }
  assert.deepEqual(f.bodies.flatMap(({ messages }) => messages).filter(({ during_turn }) => during_turn)
    .map(({ role, during_turn, content }) => [role, during_turn, content]), [
    ['user', 'choice', 'Blue, "Red, dark"'], ['user', 'choice', 'Friday'],
    ['user', 'interjection', 'typed in between: also the kettle'], ['user', 'plan', 'Approved.\ntyped remark: buy tape first'],
  ]);
  assert.deepEqual(f.bodies.map(({ window }) => window.final), [false, true]);
});

test('the launcher tells its worker where the turn ended and which hook it was', { timeout: 60000 }, async t => {
  const f = await computer(t);
  f.plugin = join(f.workspace.path, 'plugin');
  for (const directory of ['lib', 'scripts']) await cp(join(plugin, directory), join(f.plugin, directory), { recursive: true });
  const seen = join(f.workspace.path, 'payload.json');
  await writeFile(join(f.plugin, 'scripts/hook.mjs'), `import { renameSync, writeFileSync } from 'node:fs'; let text = '';
    for await (const chunk of process.stdin) text += chunk;
    writeFileSync(${JSON.stringify(seen)} + '.new', text); renameSync(${JSON.stringify(seen)} + '.new', ${JSON.stringify(seen)});`);
  const turn = [user('Synthetic question'), assistant('Synthetic answer')];
  await f.write(turn);
  await f.launch('PreCompact');
  let payload;
  for (let i = 0; !payload && i < 400; i++) payload = await readFile(seen, 'utf8').then(JSON.parse, () => new Promise(resolve => setTimeout(resolve, 25)));
  assert.deepEqual(payload, { session_id: f.session, transcript_path: f.transcript, cwd: '/synthetic/project',
    capture_generation: 'initial', turn_size: bytes(turn), hook_event_name: 'PreCompact' });
});

test('a save ends with its turn, also when the next one has begun', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const measured = [user('First question')], late = [assistant('First answer')];
  const next = [user('Second question'), assistant('Second, on the way', 'tool_use')], last = [assistant('Second answer')];
  await f.write([...measured, ...late, ...next]);
  await f.save(bytes(measured)); // The host wrote the last line after the launcher looked.
  await f.write(last);
  await f.save(bytes([...measured, ...late, ...next, ...last]));
  assert.deepEqual(f.texts(), [['First question', 'First answer'], ['Second question', 'Second, on the way', 'Second answer']]);
  const between = bytes([...measured, ...late]);
  assert.deepEqual(f.bodies.map(({ window: { start, end, final } }) => ({ start, end, final })), [
    { start: 0, end: between, final: true }, { start: between, end: between + bytes([...next, ...last]), final: true },
  ]);
  assert.deepEqual(await readdir(join(f.dataDir, 'capture-due')), []);
});

test('a save that comes after a later one loses and repeats nothing', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const first = [user('First question'), assistant('First answer')], second = [user('Second question'), assistant('Second answer')];
  const third = [user('Third question'), assistant('Third answer')];
  await f.write([...first, ...second, ...third.slice(0, 1)]);
  await f.save(bytes([...first, ...second]));
  await f.save(bytes(first)); // Slower, and for the turn before.
  await f.write(third.slice(1));
  await f.save(bytes([...first, ...second, ...third]));
  assert.deepEqual(f.texts(), [['First question', 'First answer', 'Second question', 'Second answer'], ['Third question', 'Third answer']]);
});

test('a transcript that became shorter starts again at its end', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  await f.write([user('First question'), assistant('First answer')]);
  await f.save(await f.size());
  await writeFile(f.transcript, jsonl([user('Rewritten')]));
  await f.save(await f.size());
  const kept = await f.size();
  assert.equal((await f.state()).offset, kept);
  await f.write([user('Later question'), assistant('Later answer')]);
  await f.save(await f.size());
  assert.deepEqual(f.texts().at(-1), ['Later question', 'Later answer']);
  assert.equal(f.bodies.length, 2);
});

test('a save before a compaction says so only in the middle of a turn', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const half = [user('Synthetic question'), ...Array.from({ length: 24 }, (_, index) => assistant(`Synthetic step ${index}`, 'tool_use'))];
  await f.write([...half, { type: 'system', subtype: 'compact_boundary' }, user('Synthetic summary', { isCompactSummary: true, promptSource: undefined, origin: undefined })]);
  await f.save(bytes(half), 'PreCompact');
  assert.deepEqual(f.bodies.map(({ boundary, window: { final } }) => [boundary, final]), [[undefined, false], ['PreCompact', true]]);
  assert.equal(f.bodies[1].window.end, bytes(half));
  await f.write([assistant('Synthetic answer')]);
  await f.save(await f.size());
  assert.equal(f.bodies[2].boundary, undefined);
  assert.deepEqual(f.texts()[2], ['Synthetic answer']);
  assert.equal(f.bodies[2].window.start, f.bodies[1].window.end);
  assert.ok(f.bodies.every(body => conforms('capture-request', body)));
  // Compacting after the answer: the turn is over.
  f.bodies.length = 0;
  await f.write([user('Another question'), assistant('Another answer')]);
  await f.save(await f.size(), 'PreCompact');
  assert.deepEqual(f.bodies.map(({ boundary, window: { final } }) => [boundary, final]), [[undefined, true]]);
});

test('a repeated save says the same, whichever hook repeats it', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const half = [user('Synthetic question'), assistant('Synthetic step', 'tool_use')];
  await f.write(half);
  f.up = false; await f.save(bytes(half), 'PreCompact');
  await f.write([assistant('Synthetic answer')]);
  f.up = true; await f.save(await f.size(), 'Stop');
  const [failed, repeated, rest] = f.bodies.map(({ sent_at, ...body }) => body);
  assert.deepEqual(repeated, failed);
  assert.equal(repeated.boundary, 'PreCompact');
  assert.equal(rest.boundary, undefined);
  assert.deepEqual(rest.messages.map(({ content }) => content), ['Synthetic answer']);
  assert.equal(f.bodies.length, 3);
  const { windowMarked, windowBoundary } = await f.state();
  assert.deepEqual({ windowMarked, windowBoundary }, { windowMarked: undefined, windowBoundary: undefined }, 'nothing left for the next window');
});

test('a save that an earlier version began is finished as it was', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const turn = now([...recorded.between, ...recorded['menu-one']]);
  await f.write(turn);
  f.up = false; await f.save(bytes(turn));
  // The state file of 0.3.14 knows nothing of marks.
  const { windowMarked, ...before } = await f.state();
  assert.equal(windowMarked, true);
  assert.equal(before.pendingEnd, bytes(turn));
  await writeFile(captureCursorPath(f.dataDir, f.session), JSON.stringify(before));
  f.bodies.length = 0; f.up = true;
  await f.save(bytes(turn));
  const [body] = f.bodies, messages = legacyTranscriptMessages(jsonl(turn), f.session);
  assert.equal(body.window.marked, undefined);
  assert.equal(body.event_id, captureEventId(f.session, messages));
  assert.deepEqual(body.messages.map(({ id, role, content }) => ({ id, role, content })), messages);
  assert.equal(JSON.stringify(body).includes('during_turn'), false);
});

test('a run that a program started is not saved, and its start is not recorded', { timeout: 60000 }, async t => {
  for (const [entrypoint, saved] of [['sdk-cli', 0], ['sdk-ts', 0], ['sdk-py', 0], ['cli', 1], ['claude-vscode', 1]]) {
    const f = await computer(t), env = { CLAUDE_CODE_ENTRYPOINT: entrypoint };
    await f.start('startup', env);
    await f.write([user('Synthetic question', { entrypoint, promptSource: 'sdk' }), assistant('Synthetic answer', 'end_turn', { entrypoint })]);
    await f.launch('Stop', env); await f.settled();
    await f.save(await f.size(), 'Stop', env);
    assert.equal(f.bodies.length, saved, entrypoint);
    if (!saved) assert.deepEqual([f.requests, await readdir(f.dataDir)], [0, []], `${entrypoint}: nothing asked, nothing written`);
  }
});

test('in a conversation that both used, only the turns of the person are saved', { timeout: 60000 }, async t => {
  const f = await computer(t), program = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
  const turn = (name, entrypoint) => [user(`${name} question`, { entrypoint }), assistant(`${name} answer`, 'end_turn', { entrypoint })];
  await f.start(); await f.ask();
  await f.write(turn('First', 'cli')); await f.save(await f.size());
  await f.start('resume', program); await f.ask(program);
  await f.write(turn('Program', 'sdk-cli')); await f.save(await f.size(), 'Stop', program);
  await f.start('resume'); await f.ask();
  await f.write(turn('Last', 'cli')); await f.save(await f.size());
  assert.deepEqual(f.texts(), [['First question', 'First answer'], ['Last question', 'Last answer']]);
  // And one that a program began.
  const g = await computer(t);
  await g.start('startup', program); await g.ask(program);
  await g.write(turn('Program', 'sdk-cli')); await g.save((await readFile(g.transcript)).length, 'Stop', program);
  await g.start('resume'); await g.ask();
  await g.write(turn('Last', 'cli')); await g.save((await readFile(g.transcript)).length);
  assert.deepEqual(g.texts(), [['Last question', 'Last answer']]);
});

for (const frozen of [true, false]) test(`a program that was cut off sends nothing and costs nothing, when the save before it failed ${
  frozen ? 'on the way' : 'before it began'}`, { timeout: 60000 }, async t => {
  const f = await computer(t), program = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
  await f.start(); await f.ask();
  await f.write([user('First question'), assistant('First answer')]);
  if (frozen) f.up = false; else f.offline = true;
  await f.save(await f.size());
  assert.equal(typeof (await f.state()).pendingEnd, frozen ? 'number' : 'undefined');
  f.up = true; f.offline = false; f.bodies.length = 0;
  await f.start('resume', program); await f.ask(program);
  await f.write([user('Program question', { entrypoint: 'sdk-cli' }), assistant('Program part', null, { entrypoint: 'sdk-cli' })]);
  await f.start('resume'); await f.ask();
  await f.write([user('Last question'), assistant('Last answer')]);
  await f.save(await f.size());
  assert.deepEqual(f.texts().flat(), ['First question', 'First answer', 'Last question', 'Last answer']);
});

test('what Claude Code adds to close the turn of a program that was cut off is not saved', { timeout: 60000 }, async t => {
  const f = await computer(t), program = { entrypoint: 'sdk-cli' };
  // Every record names the one before it.
  const chain = (records, parentUuid = null) => records.map(record => {
    const next = { ...record, parentUuid };
    parentUuid = record.uuid;
    return next;
  });
  await f.start();
  await f.write(chain([
    user('First question'), assistant('First answer'),
    user('Program question', program), assistant('Program part', 'tool_use', program),
    { type: 'attachment', uuid: 'synthetic-attachment', entrypoint: 'cli', attachment: { type: 'date' } },
    user([{ type: 'tool_result', tool_use_id: 'synthetic-tool', is_error: true, content: 'cut off' }], { promptSource: undefined, origin: undefined }),
    assistant('No response requested.', 'stop_sequence', { message: { role: 'assistant', model: '<synthetic>',
      content: [{ type: 'text', text: 'No response requested.' }], stop_reason: 'stop_sequence' } }),
    user('Second question'), assistant('Second answer'),
  ]));
  await f.save(await f.size());
  // While the person's turn runs in one window, a program writes into the same conversation.
  const [question, part, answer] = chain([user('Third question'), assistant('Third, on the way', 'tool_use'), assistant('Third answer')]);
  const script = chain([user('Another program question', program), assistant('Another program answer', 'end_turn', program)], part.uuid);
  await f.write([question, part, ...script, answer]);
  await f.save(await f.size());
  assert.deepEqual(f.texts(), [['First question', 'First answer', 'Second question', 'Second answer'],
    ['Third question', 'Third, on the way', 'Third answer']]);
});

const forgets = [assistant('Synthetic words with the call', 'tool_use', { message: { role: 'assistant', stop_reason: 'tool_use', content: [
  { type: 'text', text: 'Synthetic words with the call' }, { type: 'tool_use', id: 'synthetic-call', name: 'mcp__plugin_cairn-memory_cairn__forget_in_cairn', input: {} }] } }),
user([{ type: 'tool_result', tool_use_id: 'synthetic-call', content: 'synthetic' }], { promptSource: undefined, origin: undefined })];

test('the turn in which Claude forgets something is not saved', { timeout: 60000 }, async t => {
  const f = await computer(t), turn = name => [user(`${name} question`), assistant(`${name} answer`)];
  await f.start(); await f.ask();
  await f.write([...turn('First'), user('Forget the kettle'), ...now(forgets), assistant('About the kettle')]);
  f.up = false; await f.save(await f.size());
  f.up = true; await f.save(await f.size());
  assert.deepEqual(f.texts(), [['First question', 'First answer'], ['First question', 'First answer']], 'the same on a retry');
  await f.write([user('Forget the pot'), ...now(forgets), assistant('About the pot')]); await f.save(await f.size());
  assert.deepEqual([f.bodies.length, (await f.state()).offset], [2, await f.size()], 'a turn alone sends nothing and is done');
  await f.write(turn('Second')); await f.save(await f.size());
  assert.deepEqual(f.texts().slice(2), [['Second question', 'Second answer']]);
});

test('a compaction in the middle of a turn that forgets something: only what was said before both is saved', { timeout: 60000 }, async t => {
  const f = await computer(t), [call, result] = now(forgets);
  await f.start(); await f.ask();
  await f.write([user('Forget the kettle'), call]); await f.save(await f.size(), 'PreCompact');
  await f.write([result, assistant('About the kettle')]); await f.save(await f.size());
  assert.deepEqual(f.texts(), []);
  // The save before the compaction cannot know what comes. It is in docs/limitations.md.
  await f.write([user('Forget the pot'), assistant('Looking', 'tool_use')]); await f.save(await f.size(), 'PreCompact');
  await f.write([...now(forgets), assistant('About the pot')]); await f.save(await f.size());
  assert.deepEqual(f.texts(), [['Forget the pot', 'Looking']]);
  await f.write([user('Next question'), assistant('Next answer')]); await f.save(await f.size());
  assert.deepEqual(f.texts().slice(1), [['Next question', 'Next answer']]);
});

test('what was kept back before such a turn forgot something is not sent afterwards', { timeout: 60000 }, async t => {
  const f = await computer(t), turn = name => [user(`${name} question`), assistant(`${name} answer`)];
  await f.start(); await f.ask();
  // The save before the compaction does not get through, and then the turn goes on.
  f.up = false;
  await f.write([...turn('First'), user('Forget the kettle'), assistant('Looking', 'tool_use')]); await f.save(await f.size(), 'PreCompact');
  assert.equal((await f.state()).pendingEnd, await f.size());
  await f.write([...now(forgets), assistant('About the kettle')]); f.up = true; await f.save(await f.size());
  assert.deepEqual(f.texts().slice(1), [['First question', 'First answer']]);
  const which = ({ event_id, window: { id, start, end } }) => ({ event_id, id, start, end });
  assert.deepEqual(which(f.bodies[1]), which(f.bodies[0]), 'the server knows it again');
  // With nothing else in it the window is done, and the save goes on with what came after it.
  f.up = false; f.bodies.length = 0;
  await f.write([user('Forget the pot'), assistant('Looking', 'tool_use')]); await f.save(await f.size(), 'PreCompact');
  await f.write([...now(forgets), assistant('About the pot'), ...turn('Second')]); f.up = true; await f.save(await f.size());
  assert.deepEqual(f.texts().slice(1), [['Second question', 'Second answer']]);
  assert.equal((await f.state()).offset, await f.size());
});

test('what the server already has of a window keeps its id when the rest is not sent any more', { timeout: 60000 }, async t => {
  const f = await computer(t), said = Array.from({ length: 12 }, (_, index) => [user(`Question ${index}`), assistant(`Answer ${index}`)]).flat();
  await f.start(); await f.ask();
  await f.write([user('Synthetic beginning'), assistant('Synthetic answer')]); await f.save(await f.size());
  await f.write([...said, user('Forget the kettle'), assistant('Looking', 'tool_use')]);
  f.bodies.length = 0; f.before = request => { if (request.url === '/api/memory/capture' && f.bodies.length === 1) f.up = false; };
  await f.save(await f.size(), 'PreCompact');
  assert.deepEqual(f.texts().map(texts => texts.length), [24, 2]);
  f.before = undefined; f.up = true;
  await f.write([...now(forgets), assistant('About the kettle')]); await f.save(await f.size());
  assert.deepEqual([f.bodies.length, f.bodies[2].event_id, f.texts()[2]], [3, f.bodies[0].event_id, f.texts()[0]]);
  assert.equal((await f.state()).offset, await f.size());
});

test('a save that is late looks how the turn went on', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start(); await f.ask();
  await f.write([user('Forget the kettle'), assistant('Looking', 'tool_use')]);
  const compacted = await f.size();
  await f.write([{ type: 'system', subtype: 'compact_boundary' }, user('Synthetic summary', { isCompactSummary: true, promptSource: undefined, origin: undefined }),
    ...now(forgets), assistant('About the kettle')]);
  await f.save(compacted, 'PreCompact');
  assert.deepEqual([f.texts(), (await f.state()).offset], [[], compacted]);
});

test('a fork does not send the turn in which its original forgot something', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start('fork'); await f.ask();
  // What the original wrote in its last seconds looks new.
  await f.write([user('Forget the kettle'), ...now(forgets), assistant('About the kettle'), user('New question'), assistant('New answer')]);
  await f.save(await f.size());
  assert.deepEqual(f.texts(), [['New question', 'New answer']]);
});

for (const [turn, opening, sent] of [
  ['such a turn', () => [user('Forget the kettle'), ...now(forgets)], []],
  ['a turn of our own commands', () => [user('<command-message>cairn-memory:forget</command-message>\n<command-name>/cairn-memory:forget</command-name>',
    { promptSource: undefined, origin: undefined })], []],
  ['any other turn', () => [user('Where is the kettle?')], [['About the kettle']]],
]) for (const twice of [false, true]) {
  test(`a fork a moment after ${turn} takes its last words for ${sent.length ? 'new' : 'what they are'}${twice ? ', also when they are copied later' : ''}`, { timeout: 60000 }, async t => {
    const f = await computer(t), { session } = f;
    f.session = 'synthetic-original'; await f.ask(); // From then on a start is noted, too.
    f.session = session; await f.start('fork'); await f.ask();
    const started = Date.parse((await f.state()).startedAt);
    const at = (seconds, records) => records.map(record => ({ ...record, timestamp: new Date(started - seconds * 1000).toISOString() }));
    await f.write(at(8, opening()));
    if (twice) await f.save(await f.size());
    await f.write(at(2, [assistant('About the kettle')])); await f.save(await f.size());
    await f.write([user('New question'), assistant('New answer')]); await f.save(await f.size());
    assert.deepEqual(f.texts(), [...sent, ['New question', 'New answer']]);
  });
}

test('a fork sends nothing of what was said in the turns it copied', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start('fork'); await f.ask();
  const old = structuredClone([...recorded['menu-several'], ...recorded['plan-feedback'], ...recorded.between])
    .map(record => ({ ...record, timestamp: '2020-01-02T03:04:05.123Z' }));
  await f.write([...old, ...now(recorded['menu-one'])]);
  await f.save(await f.size());
  assert.deepEqual(f.texts(), [['Synthetic words CASE one', 'Synthetic comment 8.', 'Synthetic question 1: which shelf?', 'Upper shelf',
    'Synthetic answer 9: the blue kettle is on the second shelf.']]);
  assert.deepEqual(f.bodies[0].messages.map(({ during_turn }) => during_turn), [undefined, undefined, undefined, 'choice', undefined]);
});

test('a question asked before a pause and answered after it is not saved', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const [first, second] = [recorded['menu-one'], recorded['plan-yes']].map(now);
  await f.write(first.slice(0, 3));
  await setPaused(f.dataDir, true);
  await setPaused(f.dataDir, false);
  await f.write(first.slice(3));
  await f.save(await f.size());
  assert.deepEqual(f.texts(), []);
  await f.write(second);
  await f.save(await f.size());
  assert.equal(f.bodies.length, 1);
  assert.equal(JSON.stringify(f.bodies).includes('shelf?'), false);
});

// Claude Code calls its hooks first and writes the last lines of the turn a
// moment later: 0.1 to 0.2 seconds in 2.1.356.
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// How long, and until when, is in turn-end.test.mjs. Here a real save waits for real
// lines. `check` gets the time that this process took to write them. It can be held up
// for longer than the save waits, and then the case says nothing.
async function whileWaiting(t, begin, records, limit, check, before = async () => {}) {
  for (let tries = 0; tries < 5; tries++) {
    const f = await computer(t);
    await f.start(); await before(f);
    // The worker is up once it has written what it knows about the token. So did the hooks before it.
    for (const name of await readdir(f.dataDir)) if (name.startsWith('credential')) await rm(join(f.dataDir, name), { recursive: true });
    const saving = begin(f);
    for (let i = 0; i < 4000 && !(await readdir(f.dataDir)).some(name => name.startsWith('credential')); i++) await pause(5);
    const up = performance.now();
    await pause(60);
    await f.write(records);
    const took = performance.now() - up;
    await saving;
    if (took < limit) return check(f);
  }
  assert.fail('this process was held up every time');
}

test('a save waits for the answer that its turn ended with', { timeout: 120000 }, async t => {
  // One answer in two records, as with every block that Claude Code writes.
  const answer = ['Synthetic first half', 'and the rest\n'].map(text => {
    const record = assistant(text); record.message.id = 'synthetic-answer'; return record; });
  await whileWaiting(t, async f => {
    await f.write([user('Synthetic question', { promptId: 'synthetic-turn' })]);
    await f.launch('Stop', undefined, { prompt_id: 'synthetic-turn', last_assistant_message: 'Synthetic first half\nand the rest\n' });
    await f.settled();
  }, answer, 2500, f => {
    assert.deepEqual(f.texts(), [['Synthetic question', 'Synthetic first half', 'and the rest']]);
    assert.equal(f.bodies[0].window.final, true);
  });
});

test('an answer that never comes only makes the save late', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  await f.write([user('Synthetic question', { promptId: 'synthetic-turn' })]);
  await f.save(await f.size(), 'Stop', undefined, { prompt_id: 'synthetic-turn', answer: answerHash('Never written') });
  assert.deepEqual(f.texts(), [['Synthetic question']]);
  await f.write([assistant('Written much later'), user('Next question', { promptId: 'synthetic-next' }), assistant('Next answer')]);
  await f.save(await f.size(), 'Stop', undefined, { prompt_id: 'synthetic-next', answer: answerHash('Next answer') });
  assert.deepEqual(f.texts().slice(1), [['Written much later', 'Next question', 'Next answer']]);
});

test('the same words at the end of the turn before are not its answer', { timeout: 120000 }, async t => {
  const own = [assistant('Synthetic answer'), user('Next question', { promptId: 'synthetic-next' })];
  await whileWaiting(t, async f => {
    await f.write([user('First question', { promptId: 'synthetic-first' }), assistant('Synthetic answer'), user('Same again?', { promptId: 'synthetic-turn' })]);
    await f.save(await f.size(), 'Stop', undefined, { prompt_id: 'synthetic-turn', answer: answerHash('Synthetic answer') });
  }, own, 2500, f => assert.deepEqual(f.texts(), [['First question', 'Synthetic answer', 'Same again?', 'Synthetic answer']]),
  f => f.ask(undefined, { prompt_id: 'synthetic-first' }));
});

test('a save before a compaction waits until the file is quiet', { timeout: 120000 }, async t => {
  const records = now(recorded['menu-one']), before = records.slice(0, 3);
  await whileWaiting(t, async f => { await f.write(before); await f.save(bytes(before), 'PreCompact'); }, records.slice(3, 4), 400, f =>
    assert.deepEqual(f.texts(), [['Synthetic words CASE one', 'Synthetic comment 8.', 'Synthetic question 1: which shelf?', 'Upper shelf']]));
});

test('the first line of the ending turn does not begin the next one', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  await f.write([user('Quick question', { promptId: 'synthetic-turn' }), assistant('Quick answer'), user('Next question', { promptId: 'synthetic-next' })]);
  await f.save(0, 'Stop', undefined, { prompt_id: 'synthetic-turn' }); // Everything came after the launcher looked.
  assert.deepEqual(f.texts(), [['Quick question', 'Quick answer']]);
});

test('a position that cannot be read just now is not a new conversation', { timeout: 60000, skip: process.getuid?.() === 0 || process.platform === 'win32' }, async t => {
  const f = await computer(t), path = captureCursorPath(f.dataDir, f.session);
  await f.start();
  await f.write([user('First question'), assistant('First answer')]);
  await f.save(await f.size());
  const before = await readFile(path, 'utf8');
  await f.write([user('Second question'), assistant('Second answer')]);
  await chmod(path, 0);
  await f.save(await f.size());
  await chmod(path, 0o600);
  assert.equal(await readFile(path, 'utf8'), before);
  assert.equal(f.bodies.length, 1);
  assert.equal((await readdir(join(f.dataDir, 'capture-due'))).length, 1, 'still owed');
  await f.save(await f.size());
  assert.deepEqual(f.texts(), [['First question', 'First answer'], ['Second question', 'Second answer']]);
});

test('a save goes on until its own turn is saved, also when another save fails in between', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await f.start();
  const ends = [];
  for (const name of ['First', 'Second', 'Third']) { await f.write([user(`${name} question`), assistant(`${name} answer`)]); ends.push(await f.size()); }
  f.up = false; await f.save(ends[0]); f.up = true; // Its window waits to be repeated.
  f.bodies.length = 0;
  // The save of the third turn repeats it. Before it can go on, the save of the
  // second turn begins its own window, and fails.
  const mine = new Set();
  let other, waiting = true;
  f.before = async (request, text) => {
    const { remotePort } = request.socket;
    if (!other) mine.add(remotePort);
    if (request.url === '/api/memory/capture' && !other) {
      const asked = new Promise(resolve => { f.asked = resolve; });
      other = f.save(ends[1]);
      await asked; // It waits for the conversation's lock now.
    } else if (other && waiting) {
      if (!mine.has(remotePort)) { f.asked(); if (request.url === '/api/memory/capture') f.up = false; }
      else { await other; waiting = false; f.up = true; }
    }
  };
  await f.save(ends[2]);
  await other;
  assert.equal(waiting, false, 'the other save came in between');
  assert.deepEqual(f.texts(), [['First question', 'First answer'], ['Second question', 'Second answer'],
    ['Second question', 'Second answer'], ['Third question', 'Third answer']]);
  assert.deepEqual(await readdir(join(f.dataDir, 'capture-due')), []);
});
