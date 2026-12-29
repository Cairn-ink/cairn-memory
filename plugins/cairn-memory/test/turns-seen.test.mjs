// A turn is sent only if a hook saw it while it was to be saved. What the person types while saving
// is off, without a token or under another account never reaches Cairn, also not after that.
import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, readdir, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { dueAuthority, dueSession, markDue } from '../lib/capture-due.mjs';
import { setPaused } from '../lib/control-state.mjs';
import { nextTurn, turnWindow } from '../lib/turn-window.mjs';
import { anyTurnNoted, forgetOldTurns, forgetTurns, leaveTurnOut, leftOutTurns, noteLeftOut, noteTurn, noteWords, seenTurns, STARTED, turnAuthority, turnKey, wordsKey } from '../lib/turns-seen.mjs';
import { assistant, bytes, computer, jsonl, now, plugin, recorded, user } from './turn-capture-harness.mjs';

const id = name => `synthetic-turn-${name}`, hook = name => ({ prompt_id: id(name) });
const asks = (name, extra) => user(`${name} question`, { promptId: id(name), ...extra });
const answers = (name, ...more) => assistant(`${name} answer`, ...more);
const said = (...names) => names.flatMap(name => [`${name} question`, `${name} answer`]);
const words = f => f.texts().flat();
// The hook gets the words, too. When they wait, it has the id of the turn that is running.
const sending = (name, running = name) => ({ ...hook(running), prompt: `${name} question` });
const between = text => ({ type: 'attachment', uuid: `synthetic-${text}`, timestamp: new Date().toISOString(), entrypoint: 'cli',
  attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: text, source_uuid: `synthetic-source-${text}` } });
const notification = name => user('<task-notification>Synthetic</task-notification>', { promptId: id(name), promptSource: 'system', origin: { kind: 'task-notification' } });
const line = (text, extra) => ({ type: 'user', uuid: `synthetic-line-${text}`, timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text }] }, ...extra });
const escape = () => line('[Request interrupted by user]');
// What Claude Code does itself: it has an id, and the assistant does not answer. Some of these print something.
const local = name => line(`<command-name>/${name}</command-name>\n<command-message>${name}</command-message>`, { promptId: id(name) });
const prints = (name, extra) => line(`<local-command-stdout>${name}</local-command-stdout>`, { promptId: id(name), ...extra });
// It does answer /plan and /goal with words. The hooks run as for a prompt, and what is printed names the turn.
const planned = (name, extra = { turnPromptId: id(name) }) => [local(name), prints(name, extra), answers(name)];
// The person can type a command with ! instead of a question. Its lines have an id and nothing else.
const typed = name => [line(`<bash-input>cat ${name}</bash-input>`, { promptId: id(name) }),
  line(`<bash-stdout>${name} text</bash-stdout><bash-stderr></bash-stderr>`, { promptId: id(name) }), answers(name)];
const notes = f => readdir(join(f.dataDir, 'turns-seen')).catch(() => []);
const status = f => f.run('hook.mjs', ['status'], {});
const OFF = { CAIRN_MEMORY_CAPTURE: 'off' }, OTHER = { CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-other-token' };

/** The hook at the end of a turn. Its launcher starts the save on its own, which would not run as on Windows. */
async function ends(f, name, env, event = 'Stop', more = {}) {
  const saves = env !== OFF && env?.CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY !== 'false' && env?.CLAUDE_PLUGIN_OPTION_API_TOKEN !== '';
  if (f.system === 'Windows' && saves) { await f.save(await f.size(), event, env, { ...hook(name), ...more }); return; }
  await f.launch(event, env, { ...hook(name), ...more });
  if (saves) await f.settled();
}
/** One turn. `ask` and `end` are its two hooks. */
async function say(f, name, env, { ask = true, end = true } = {}) {
  if (ask) await f.ask(env, sending(name));
  await f.write([asks(name), answers(name)]);
  if (end) await ends(f, name, env);
}
const systems = { 'macOS and Linux': {}, Windows: { portable: true } };
/** The same test for both. Windows keeps no record of a pause on the website. */
const both = (name, body) => { for (const [system, how] of Object.entries(systems))
  test(`${system}: ${name}`, { timeout: 90000 }, async t => body(Object.assign(await computer(t, how), { system }))); };

for (const [reason, env, hooks] of [
  ['automatic memory is off', { CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' }],
  ['CAIRN_MEMORY_CAPTURE is off', OFF],
  ['there is no token', { CLAUDE_PLUGIN_OPTION_API_TOKEN: '' }],
  ['the plugin is disabled', undefined, { ask: false, end: false }],
]) both(`what is typed while ${reason} is never sent`, async f => {
  await f.start();
  await say(f, 'First');
  await say(f, 'Private', env, hooks);
  await say(f, 'Secret', env, hooks);
  await say(f, 'Next');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('First', 'Next', 'Last'));
  assert.match(await status(f), /; turns left out in the last 7 days: 2 \(typed while saving was off, or the plugin could not see them\)/);
});

// Claude Code loads a plugin that is installed beside it into the conversation that is open.
for (const minutes of [0, 11]) both(`what was typed ${minutes ? `${minutes} minutes` : 'just'} before the plugin came into an open conversation is not sent`, async f => {
  const at = new Date(Date.now() - minutes * 60_000).toISOString();
  await f.write([asks('Early', { timestamp: at }), answers('Early', undefined, { timestamp: at })]);
  await say(f, 'First');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('First', 'Last'));
});

both('the same in a conversation that begins that way', async f => {
  await f.start('startup', OFF);
  await say(f, 'Private', OFF);
  await say(f, 'First');
  assert.deepEqual(words(f), said('First'));
});

// A fork begins with a copy of the conversation. Claude Code writes the id of the turn that runs on every line
// of the person there. Only `turnPromptId` still names the turn that a line is from. Older versions
// have no such name, and a command with ! never has one.
const copied = (running, records, { named = true, timestamp = new Date().toISOString() } = {}) => records.map(record => {
  const { promptId, turnPromptId = promptId, ...rest } = record, names = named && !/^<bash-/.test(record.message?.content?.[0]?.text ?? '');
  return { ...rest, timestamp, ...(promptId === undefined ? {} : { promptId: id(running), ...(names ? { turnPromptId } : {}) }) };
});
const saidBefore = () => [asks('Private'), answers('Private'), ...typed('Shell'), ...planned('Plan'), local('copy'), prints('copy'),
  asks('Between'), assistant('Comment', 'tool_use'), between('Typed in between'), answers('Between'),
  asks('Waited', { promptSource: 'queued' }), answers('Waited'), asks('Forget'), forget(), answers('Forget'), notification('Finished'), answers('Finished'), asks('Secret'), answers('Secret')];
for (const [version, named] of [['', true], [' by a version that does not name the turn of a line', false]])
  for (const [when, ago] of [['just now', 0], ['a minute ago', 60_000], ['an hour ago', 3_600_000]])
    for (const [how, source, env] of [['', 'fork'], [' under another account', 'fork', OTHER], [' without a start hook', undefined]])
      both(`a fork${version}${how} sends nothing of what was said ${when}`, async f => {
        const names = named ? { turnPromptId: id('Next') } : {};
        if (source) await f.start(source, env);
        await f.ask(env, sending('Next'));
        await f.write(copied('Next', saidBefore(), { named, timestamp: new Date(Date.now() - ago).toISOString() }));
        await f.write([asks('Next', names), answers('Next')]);
        await ends(f, 'Next', env);
        await say(f, 'Last', env);
        assert.deepEqual(words(f), said('Next', 'Last'));
        assert.doesNotMatch(await status(f), /left out/, 'what was copied is not missing');
      });
for (const [version, named] of [['', true], [' by a version that does not name the turn of a line', false]]) {
  // An answer takes some seconds, so the time can say that the question was copied and nothing about its answer.
  both(`the last answer that a fork${version} copied is not sent`, async f => {
    f.session = 'synthetic-other';
    await f.start();
    await f.ask(undefined, sending('Other'));
    f.session = 'synthetic-fork';
    await f.start('fork');
    await f.ask(undefined, sending('Next'));
    const lines = copied('Next', saidBefore(), { named, timestamp: new Date(Date.now() - 60_000).toISOString() });
    lines.at(-1).timestamp = new Date().toISOString();
    await f.write([...lines, asks('Next', named ? { turnPromptId: id('Next') } : {}), answers('Next')]);
    await ends(f, 'Next');
    await say(f, 'Last');
    assert.deepEqual(words(f), said('Next', 'Last'));
  });
  // /compact has an id of its own and only the hook that comes before it. Nothing in the file is from its turn yet.
  for (const [last, more] of [['a question', []], ['a command with !', typed('Shell again')]])
    both(`a fork${version} whose copy ends with ${last} can begin with /compact`, async f => {
      await f.start('fork');
      await f.write(copied('Compact', [...saidBefore(), ...more], { named }));
      await ends(f, 'Compact', undefined, 'PreCompact');
      assert.deepEqual(words(f), []);
      await say(f, 'Last');
      assert.deepEqual(words(f), said('Last'));
    });
  // The save before the compaction can fail, and be made up by the next turn or by the next conversation.
  for (const next of ['turn', 'conversation'])
    both(`a fork${version} that begins with /compact while the network is away sends no copy with the next ${next}`, async f => {
      await f.start();
      await say(f, 'Other');
      const { hostedAccount } = await f.state();
      f.session = 'transcript'; // Claude Code names the file after the conversation.
      await rm(f.transcript);
      await f.start('fork');
      await f.write(copied('Compact', saidBefore(), { named }));
      f.offline = true;
      await f.save(await f.size(), 'PreCompact', undefined, { prompt_id: id('Compact') });
      await markDue(f.dataDir, { session_id: f.session, transcript_path: f.transcript }, turnAuthority(await f.generation(), hostedAccount), await f.size());
      f.offline = false;
      if (next === 'conversation') {
        await f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup', session_id: 'synthetic-next', transcript_path: join(f.workspace.path, 'next.jsonl') });
        await f.settled();
      }
      await say(f, 'Last');
      assert.deepEqual(words(f), said('Other', 'Last'));
    });
}
// The hook of words that waited gave the id of the turn before. Only a compaction in its middle and its end give its own.
both('a turn whose words waited is whole after a compaction in its middle', async f => {
  await f.start();
  await f.ask(undefined, sending('First'));
  await f.ask(undefined, sending('Next', 'First'));
  await f.write([asks('First'), answers('First')]);
  await ends(f, 'First');
  await f.write([asks('Next'), assistant('Looking', 'tool_use'), assistant('Still looking', 'tool_use')]);
  await ends(f, 'Next', undefined, 'PreCompact', { trigger: 'auto' });
  await f.write([assistant('Nearly there', 'tool_use'), answers('Next')]);
  await ends(f, 'Next');
  assert.deepEqual(words(f), [...said('First'), 'Next question', 'Looking', 'Still looking', 'Nearly there', 'Next answer']);
});
// Should the ids tell nothing one day, the time still does: also where the start hook could not prove that
// nothing is paused, as for an account that is new here or right after an update from a version with other records.
for (const [who, prepare, env] of [
  ['an account that is new here', async () => {}, OTHER],
  ['the same account, right after an update', async f => { for (const name of await readdir(join(f.dataDir, 'hosted-pause')).catch(() => [])) await rm(join(f.dataDir, 'hosted-pause', name), { recursive: true }); }],
  ['an account that was used here before', async f => { f.session = 'synthetic-other'; await f.start('startup', OTHER); await f.ask(OTHER, sending('Other')); }, OTHER],
]) both(`what a fork copied is older than it, for ${who}`, async f => {
  await f.start();
  await f.ask(undefined, sending('First'));
  await prepare(f);
  f.session = 'synthetic-fork';
  await f.start('fork', env);
  await f.ask(env, sending('Next'));
  const lines = copied('Next', saidBefore(), { timestamp: new Date(Date.now() - 60_000).toISOString() });
  await f.write(lines.map(line => line.promptId ? { ...line, turnPromptId: line.promptId } : line));
  await f.write([asks('Next'), answers('Next')]);
  await ends(f, 'Next', env);
  await say(f, 'Last', env);
  assert.deepEqual(words(f), said('Next', 'Last'));
  assert.deepEqual((await notes(f)).filter(name => name.startsWith(dueSession('synthetic-fork')) && name.includes(STARTED)), [], 'the time is needed once');
});
both('a conversation that never went on keeps the time of its start for a month', async f => {
  await f.start('fork');
  const [name] = await notes(f);
  assert.match(name, new RegExp(`^${dueSession('synthetic-session')}\\.${STARTED}\\.${STARTED}\\.\\d{13}$`));
  assert.equal(await anyTurnNoted(f.dataDir), false);
  await forgetOldTurns(f.dataDir, Date.now() + 29 * 86_400_000);
  assert.equal((await notes(f)).length, 1);
  await forgetOldTurns(f.dataDir, Date.now() + 31 * 86_400_000);
  assert.deepEqual(await notes(f), []);
  // A name that holds no time says nothing.
  for (const more of ['', '.9999999999999999']) await mkdir(join(f.dataDir, 'turns-seen', `${dueSession('synthetic-session')}.${STARTED}.${STARTED}${more}`), { recursive: true });
  await say(f, 'First');
  assert.deepEqual(words(f), said('First'));
});
for (const [first, records, sent, ask = true] of [
  ['/plan with words', planned, ['Next answer']],
  ['a command of the person', name => own(name), ['Next answer']],
  ['a question while saving goes wrong', undefined, said('Next')],
  ['a question, and another one that waits', undefined, said('Next')],
]) both(`a fork that begins with ${first} is saved once`, async f => {
  await f.start('fork');
  f.offline = first.includes('wrong');
  if (ask) await f.ask(undefined, sending('Next'));
  await f.write(copied('Next', saidBefore()));
  await f.write(records?.('Next') ?? [asks('Next', { turnPromptId: id('Next') }), answers('Next')]);
  if (first.includes('waits')) await f.ask(undefined, sending('Last', 'Next'));
  if (f.offline) await f.save(await f.size(), 'Stop', undefined, hook('Next'));
  else await ends(f, 'Next');
  f.offline = false;
  if (first.includes('waits')) { await f.write([asks('Last', { turnPromptId: id('Last'), promptSource: 'queued' }), answers('Last')]); await ends(f, 'Last'); }
  else await say(f, 'Last');
  assert.deepEqual(words(f), [...sent, ...said('Last')]);
});

both('a conversation that another account copied sends nothing of the first one', async f => {
  await f.start();
  await say(f, 'First');
  // The copy is a new file with the same lines. Its own start hook did not run.
  f.session = 'synthetic-fork';
  const copy = { ...hook('Other'), transcript_path: join(f.workspace.path, 'fork.jsonl') }, timestamp = new Date(Date.now() - 60_000).toISOString();
  await writeFile(copy.transcript_path, jsonl(copied('Other', [asks('First'), answers('First')], { timestamp })));
  await f.ask(OTHER, copy);
  await appendFile(copy.transcript_path, jsonl([asks('Other'), answers('Other')]));
  await f.save(undefined, 'Stop', OTHER, copy);
  assert.deepEqual(f.texts(), [said('First'), said('Other')]);
  assert.deepEqual(f.tokens, ['synthetic-token', 'synthetic-other-token']);
  assert.doesNotMatch(await status(f), /left out/, 'what was copied is not missing');
});

// A computer can be too busy for a hook. One of the two is enough.
both('one of the two hooks is enough, and a turn without any is counted', async f => {
  await f.start();
  await say(f, 'First', undefined, { ask: false });
  await say(f, 'Second', undefined, { end: false });
  await say(f, 'Third');
  assert.deepEqual(words(f), said('First', 'Second', 'Third'));
  await say(f, 'Lost', undefined, { ask: false, end: false });
  await say(f, 'Last');
  assert.deepEqual(words(f).slice(6), said('Last'));
  assert.match(await status(f), /turns left out in the last 7 days: 1 \(/);
});

both('a turn is noted before the program starts that saves it', async f => {
  await f.start();
  // That program ends at once, as when the computer shuts down.
  f.plugin = join(f.workspace.path, 'plugin');
  for (const folder of ['lib', 'scripts']) await cp(join(plugin, folder), join(f.plugin, folder), { recursive: true });
  await writeFile(join(f.plugin, 'scripts/hook.mjs'), 'process.exit(0);\n');
  await f.write([asks('First'), answers('First')]);
  await f.launch('Stop', undefined, hook('First'));
  f.plugin = plugin;
  await say(f, 'Second');
  assert.deepEqual(words(f), said('First', 'Second'));
});

both('the rest of a turn that began during a pause is not sent', async f => {
  await f.start();
  await say(f, 'First');
  await setPaused(f.dataDir, true);
  await f.ask(undefined, hook('Secret'));
  await f.write([asks('Secret'), assistant('Looking', 'tool_use')]);
  await setPaused(f.dataDir, false);
  await ends(f, 'Secret', undefined, 'PreCompact');
  await f.write([answers('Secret')]);
  await ends(f, 'Secret');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('First', 'Last'));
});

// Claude Code takes a variable from its settings file at once, also while a turn is running.
both('a variable that was off for a part of the turn leaves all of it out', async f => {
  await f.start();
  await f.ask(undefined, hook('First'));
  await f.write([asks('First'), assistant('Looking', 'tool_use')]);
  await f.ask(OFF, hook('First'));
  await f.write([between('Secret in between'), answers('First')]);
  await ends(f, 'First');
  await say(f, 'Second');
  assert.deepEqual(words(f), said('Second'));
});

for (const [who, notices] of [
  ['what the person types in between', async f => { await f.ask(OFF, hook('Long')); await f.write([between('Secret in between'), answers('Long')]); await ends(f, 'Long'); }],
  ['the end of the turn', async f => { await f.write([between('Secret in between'), answers('Long')]); await ends(f, 'Long', OFF); }],
]) both(`a turn that was half saved before a compaction ends there when ${who} finds the variable off`, async f => {
  await f.start();
  await f.ask(undefined, hook('Long'));
  await f.write([asks('Long'), assistant('Looking', 'tool_use')]);
  await ends(f, 'Long', undefined, 'PreCompact');
  assert.deepEqual(words(f), ['Long question', 'Looking']);
  await notices(f);
  await say(f, 'Last');
  assert.deepEqual(words(f).slice(2), said('Last'));
});

both('what a notification brings back belongs to the turn before', async f => {
  await f.start();
  const woken = async (name, env) => { await f.ask(env, hook(name)); await f.write([notification(name), answers(name)]); await ends(f, name, env); };
  await say(f, 'First');
  await woken('Finished');
  await say(f, 'Private', OFF);
  await woken('Private result');
  await say(f, 'Last');
  assert.deepEqual(words(f), [...said('First'), 'Finished answer', ...said('Last')]);
});

for (const before of [true, false]) both(`what wakes the assistant first ${before ? 'after a restart under another account belongs to what was said before' : 'in a new conversation is saved'}`, async f => {
  const env = before ? OTHER : {};
  await f.start();
  if (before) { await say(f, 'First'); await f.start('resume', env); }
  const sent = words(f).length;
  await f.ask(env, hook('Finished'));
  await f.write([notification('Finished'), answers('Finished')]);
  f.up = false; // A repeated save says the same.
  await f.save(await f.size(), 'Stop', env, hook('Finished'));
  f.up = true;
  await say(f, 'Last', env);
  assert.deepEqual(words(f).slice(sent), before ? said('Last') : ['Finished answer', 'Finished answer', ...said('Last')]);
});

both('what wakes the assistant first after an update belongs to what was said before', async f => {
  await f.start();
  await say(f, 'First');
  // An earlier version did not say in which turn its position stands.
  const [file] = await readdir(join(f.dataDir, 'sessions')), { lastTurn, ...state } = await f.state();
  assert.ok(lastTurn && state.offset > 0 && !state.ownSkillTurn);
  await writeFile(join(f.dataDir, 'sessions', file), JSON.stringify(state));
  await f.ask(undefined, hook('Finished'));
  await f.write([notification('Finished'), answers('Finished')]);
  await ends(f, 'Finished');
  await say(f, 'Last');
  assert.deepEqual(words(f), [...said('First'), ...said('Last')]);
});

both('what was typed while a half saved turn had the variable off is left out, also when it waited', async f => {
  await f.start();
  await f.ask(undefined, hook('Long'));
  await f.write([asks('Long'), assistant('Looking', 'tool_use')]);
  await ends(f, 'Long', undefined, 'PreCompact');
  await f.ask(OFF, sending('Private', 'Long'));
  await f.write([answers('Long'), ...queued('Private'), answers('Private')]); // On again. The end of the turn before had no hook.
  await ends(f, 'Private');
  await say(f, 'Last');
  assert.deepEqual(words(f), ['Long question', 'Looking', ...said('Last')]);
});

// Typed while the assistant answers, several prompts begin the next turn together. Each has an id of
// its own, and a hook hears only of the last one, at the end. Their own hook had the id of the turn before,
// and their words.
const queued = (...names) => names.map(name => asks(name, { promptSource: 'queued', turnPromptId: id(name) }));
async function together(f, names, { env, records = [], before = {} } = {}) {
  await f.ask(before.env, sending('Before'));
  await f.write([asks('Before', { turnPromptId: id('Before') })]);
  for (const name of names) await f.ask({ ...before.env, ...env }, sending(name, 'Before'));
  await f.write([answers('Before')]);
  await ends(f, 'Before', before.env);
  await f.write([...queued(...names), ...records, assistant('Together')]);
  await ends(f, names.at(-1), before.env);
}
for (const names of [['One', 'Two'], ['One', 'Two', 'Three', 'Four']])
  both(`${names.length} prompts typed while it answers are one turn`, async f => {
    await f.start();
    await together(f, names);
    await say(f, 'Last');
    assert.deepEqual(words(f), [...said('Before'), ...names.map(name => `${name} question`), 'Together', ...said('Last')]);
    assert.doesNotMatch(await status(f), /left out/);
  });

for (const asking of [0, 1, 2]) both(`when prompt ${asking + 1} of three asks to forget something, none of them is sent`, async f => {
  await f.start();
  const names = ['One', 'Two', 'Three'];
  names[asking] = 'Forget the blue kettle';
  await together(f, names, { records: [assistant('Yes', 'tool_use', { message: { role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'text', text: 'About the kettle' }, { type: 'tool_use', id: 'synthetic-tool', name: 'mcp__cairn__forget_in_cairn', input: {} }] } })] });
  await say(f, 'Last');
  assert.deepEqual(words(f), [...said('Before'), ...said('Last')]);
});

both('prompts that wait are not sent when they were typed while the variable was off', async f => {
  await f.start();
  await say(f, 'First');
  await together(f, ['One', 'Two'], { env: OFF });
  await say(f, 'Last');
  assert.deepEqual(words(f), [...said('First'), ...said('Last')]);
});

for (const on of [false, true]) both(`a prompt that waited is ${on ? '' : 'not '}sent when it was typed ${on ? 'after the variable was on again' : 'while the variable was off'}`, async f => {
  await f.start();
  await say(f, 'First');
  await f.ask(OFF, sending('Before'));
  await f.write([asks('Before')]);
  await f.ask(on ? undefined : OFF, sending('One', 'Before'));
  await f.write([answers('Before'), ...queued('One')]);
  await f.write([answers('One')]); // On again. The end of the turn before had no hook.
  await ends(f, 'One');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('First', ...on ? ['One'] : [], 'Last'));
});

const NO = { CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' };
/** A turn during which messages are typed. */
async function before(f, ...waiting) {
  await f.ask(undefined, sending('Before'));
  await f.write([asks('Before')]);
  for (const name of waiting) await f.ask(undefined, sending(name, 'Before'));
  await f.write([answers('Before')]);
  await ends(f, 'Before');
}

// While /resume still opens this conversation, what is typed waits, and begins a turn here. Its hook has the id
// of the conversation that was open before. With the plugin off there was none.
for (const plugin of [false, true]) both(`what is typed while /resume opens this conversation is not taken for something typed in it${plugin ? '' : ', with the plugin off'}`, async f => {
  await f.start();
  await say(f, 'First');
  if (plugin) await f.ask(undefined, { ...sending('Private', 'Elsewhere'), session_id: 'synthetic-elsewhere' });
  await f.write([...queued('Private'), answers('Private')]);
  if (plugin) await ends(f, 'Private');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('First', 'Last'));
  assert.match(await status(f), /turns left out in the last 7 days: 1 \(/);
});

for (const [version, extra] of [['', undefined], [' before 2.1.330', {}]]) {
  both(`the answer to /plan with words is not sent when the option was off, also after a turn that was stopped${version}`, async f => {
    await f.start();
    for (const ending of [[escape()], [answers('First')]]) {
      await f.ask(undefined, sending('First'));
      await f.write([asks('First'), ...ending]);
      await f.ask(NO, hook('Private'));
      await f.write(planned('Private', extra));
      await f.launch('Stop', NO, hook('Private'));
      await say(f, 'Last');
    }
    assert.ok(words(f).every(text => !text.includes('Private')), `${words(f)}`);
  });

  both(`the answer to /plan with words is saved, also after a message that waited and was stopped${version}`, async f => {
    await f.start();
    await before(f, 'One');
    for (const waited of [[...queued('One'), assistant('Half', 'tool_use'), escape()], []]) {
      await f.write(waited);
      await f.ask(undefined, hook('Plan'));
      await f.write(planned('Plan', extra));
      await ends(f, 'Plan');
      await say(f, 'Last');
    }
    assert.deepEqual(words(f), [...said('Before'), 'One question', 'Plan answer', ...said('Last'), 'Plan answer', ...said('Last')]);
  });
}

both('a message that waits behind a command with ! is saved, also when the answer to the command is stopped', async f => {
  await f.start();
  await before(f, 'One');
  await f.write([...typed('Shell').slice(0, 2), escape()]);
  await f.write([...queued('One'), answers('One')]);
  await ends(f, 'One');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('Before', 'One', 'Last'));
});

// A prompt goes back into the input when it is stopped before the assistant said anything. Its line stays.
both('two messages with a command between them are two turns', async f => {
  await f.start();
  await before(f, 'One');
  await f.write([...queued('One'), local('reload-plugins')]);
  await f.ask(undefined, sending('Two'));
  await f.write([...queued('Two'), answers('Two')]);
  await ends(f, 'Two');
  await say(f, 'Last');
  assert.deepEqual(words(f), [...said('Before'), 'One question', ...said('Two', 'Last')]);
});

both('a message behind a command that prints something is saved', async f => {
  await f.start();
  await before(f, 'One');
  await f.write([local('copy'), prints('copy'), ...queued('One'), answers('One')]);
  await ends(f, 'One');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('Before', 'One', 'Last'));
});

both('the same words typed again and again are found each time', async f => {
  await f.start();
  const again = () => asks('Again', { uuid: `synthetic-${Math.random()}`, promptId: id('Second') });
  await f.ask(undefined, sending('Again', 'First'));
  await f.write([asks('Again', { promptId: id('First') })]);
  await f.ask(undefined, sending('Again', 'First'));
  await f.write([answers('First')]);
  await ends(f, 'First');
  await f.write([{ ...again(), promptSource: 'queued' }, assistant('Half', 'tool_use'), escape()]);
  await f.ask(undefined, sending('Again', 'Third'));
  await f.write([{ ...again(), promptId: id('Third') }, answers('Third')]);
  await ends(f, 'Third');
  assert.deepEqual(words(f), ['Again question', 'First answer', 'Again question', 'Again question', 'Third answer']);
});

// The same words, once while saving was on and once while it was off. The conversation holds the second ones, too.
const own = (name, extra = { turnPromptId: id(name), origin: { kind: 'human' } }) =>
  [line(`<command-message>own</command-message>\n<command-name>/own</command-name>`, { promptId: id(name), ...extra }), answers(name)];
const again = name => asks('Again', { uuid: `synthetic-again-${name}`, promptId: id(name), turnPromptId: id(name), promptSource: 'queued' });
for (const [how, first] of [
  ['did not wait', f => say(f, 'Again')],
  ['waited', async f => { await before(f, 'Again'); await f.write([...queued('Again'), answers('Again')]); await ends(f, 'Again'); }],
  ['were said in between', async f => {
    await f.ask(undefined, sending('Before')); await f.write([asks('Before')]);
    await f.ask(undefined, sending('Again', 'Before')); await f.write([between('Again question'), answers('Before')]); await ends(f, 'Before');
  }],
  ['were taken back', async f => { await f.ask(undefined, sending('Before')); await f.write([asks('Before')]);
    await f.ask(undefined, sending('Again', 'Before')); await f.write([answers('Before')]); await ends(f, 'Before'); }],
]) for (const running of how === 'were taken back' ? [own('Private')] : [own('Private'), []]) both(`words that ${how} do not speak for the same words, typed while saving was off${running.length ? '' : ' and the conversation was compacted'}`, async f => {
  await f.start();
  await say(f, 'First');
  await first(f);
  const sent = words(f);
  // The hooks of a turn that runs with the option off note nothing. /compact takes its time, too, and begins none.
  await f.write([local('reload-plugins'), ...running, ...(running.length ? [] : [local('compact')])]);
  await f.write([local('reload-plugins'), again('Second'), answers('Second')]);
  await ends(f, 'Second');
  await say(f, 'Last');
  assert.deepEqual(words(f), [...sent, ...said('Last')]);
  assert.match(await status(f), /left out in the last 7 days: [12] \(/);
});

both('a command of the person is saved after a turn that was left out', async f => {
  await f.start();
  await say(f, 'First');
  await say(f, 'Private', undefined, { ask: false, end: false });
  for (const [name, extra] of [['Unknown', {}], ['Own']]) { // Older versions do not say who sent it.
    await f.ask(undefined, { ...hook(name), prompt: '/own' });
    await f.write(own(name, extra));
    await ends(f, name);
  }
  assert.deepEqual(words(f), [...said('First'), 'Own answer']);
});

// After Claude forgot something, what it says stays out until the person types again, also where the
// plugin goes on from the end of the conversation: under another account, after a pause, and when the
// file is not the one that it knew.
const pauses = async f => { await f.run('hook.mjs', ['pause']); await f.run('hook.mjs', ['resume']); };
for (const [then, takesOver, before = async () => {}] of [
  ['another account takes over when Claude Code starts', async f => { await f.start('resume', OTHER); return [OTHER, true]; }],
  ['another account takes over when Claude Code starts anew', async f => { await f.start('startup', OTHER); return [OTHER, true]; }],
  ['another account takes over with a prompt', async () => [OTHER, true]],
  ['another account takes over at the end of a turn', async () => [OTHER, false]],
  ['saving was paused on the website', async f => {
    f.pause = { paused: true, generation: 1 };
    await f.ask(undefined, { ...hook('Paused'), prompt: '/own' }); await f.write(own('Paused')); await ends(f, 'Paused');
    f.pause = { generation: 2 };
    return [undefined, true];
  }],
  ['saving was paused after that', async f => { await pauses(f); return [undefined, true]; }],
  ['saving was paused before, and the forget comes first after that', async () => [undefined, true], pauses],
  ['the file of the conversation got shorter', async f => { await writeFile(f.transcript, ''); return [undefined, true]; }],
  ['the file of the conversation was replaced by a longer one', async f => {
    await writeFile(f.transcript, jsonl([...turn('First'), ...Array.from({ length: 40 }, (_, at) => prints(`Older ${at}`))]));
    return [undefined, true];
  }],
]) both(`what is said after a forget stays out until the person types, also when ${then}`, async f => {
  await f.start();
  await say(f, 'First');
  await before(f);
  await f.ask(undefined, sending('Forget'));
  await f.write([asks('Forget'), forget(), answers('Forget')]);
  await ends(f, 'Forget');
  const [env, ask] = await takesOver(f);
  for (const [name, wakes] of [['Own', own('Own')], ['Finished', [notification('Finished'), answers('Finished')]], ['Again', own('Again')]]) {
    if (ask) await f.ask(env, { ...hook(name), prompt: '/own' });
    await f.write(wakes);
    await ends(f, name, env);
  }
  await say(f, 'Last', env);
  await say(f, 'End', env);
  assert.deepEqual(words(f), said('First', 'Last', 'End'));
});

// The rest is what the real Claude Code 2.1.357 does in these cases: which hooks it runs, and what it writes.
for (const [how, env, ending] of [
  ['is stopped with Escape', undefined, [escape()]],
  ['fails', undefined, [assistant('API Error: overloaded', 'stop_sequence', { isApiErrorMessage: true })]],
  ['loses its window', undefined, []],
  ['runs with the option off, and is stopped', NO, [assistant('Looking', 'tool_use'), between('In between'), assistant('Private work', 'tool_use'), escape()]],
]) both(`a message typed while it answers is sent when its turn ${how}, and nothing more of that turn`, async f => {
  await f.start();
  await say(f, 'First');
  await before(f, 'One');
  await f.write(queued('One'));
  // No hook has the id of its turn.
  if (env) await f.ask(env, hook('One'));
  await f.write(ending);
  await say(f, 'Last');
  assert.deepEqual(words(f), [...said('First', 'Before'), 'One question', ...said('Last')]);
  assert.equal(/left out/.test(await status(f)), env !== undefined);
});

// The save of the turn before ends behind the command, so the next one has to know of it.
both('a command of Claude Code itself between two messages loses neither, and the second one only with a hook of its own', async f => {
  await f.start();
  const next = async (name, noted) => {
    await f.ask(undefined, sending(`${name} before`));
    await f.write([asks(`${name} before`)]);
    await f.ask(undefined, sending(name, `${name} before`));
    await f.write([answers(`${name} before`), local('reload-plugins')]);
    await ends(f, `${name} before`);
    await f.write([...queued(name), answers(name)]);
    if (noted) await ends(f, name);
  };
  await next('One', true);
  await next('Two', false); // The command had turned saving off.
  await say(f, 'Last');
  assert.deepEqual(words(f), said('One before', 'One', 'Two before', 'Last'));
});

for (const [reason, env] of [['with the variable', OFF], ['with the option', { CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' }], ['with the plugin']])
  both(`the answer to a command with ! is not sent when saving was off ${reason}, however the turn before it ended`, async f => {
    await f.start();
    for (const [index, half] of [[assistant('Half', 'tool_use'), escape()], [assistant('Half', 'tool_use')], [answers('Half')]].entries()) {
      await f.ask(undefined, hook(`First ${index}`));
      await f.write([asks(`First ${index}`), ...half ? [half].flat() : []]);
      if (index === 2) await ends(f, `First ${index}`);
      await f.write(typed(`Private ${index}`));
      if (env) await f.launch('Stop', env, hook(`Private ${index}`));
      await say(f, `Next ${index}`);
      await f.write(typed(`Mine ${index}`));
      await ends(f, `Mine ${index}`);
    }
    const sent = words(f);
    assert.ok(sent.every(text => !text.includes('Private')), `${sent}`);
    assert.deepEqual(sent.filter(text => /^(?:First|Next|Mine)/.test(text)),
      [0, 1, 2].flatMap(index => [`First ${index} question`, ...said(`Next ${index}`), `Mine ${index} answer`]));
    assert.match(await status(f), /turns left out in the last 7 days: 3 \(/);
  });

// The first turn after a pause can be skipped. What was typed during it is noted, and not when that was
// during a pause. (On Windows the first one is left out here because no hook ran before it.)
for (const paused of [false, true]) both(`prompts that wait again and again are left out only once${paused ? ', and not when it was paused' : ''}`, async f => {
  await f.start();
  await say(f, 'First');
  await f.run('hook.mjs', ['pause']); await f.run('hook.mjs', ['resume']);
  const next = async (...names) => {
    for (const [index, name] of names.entries()) {
      const waits = sending(names[index + 1] ?? 'Nothing', name);
      await f.write(index === 0 ? [asks(name)] : queued(name));
      if (paused && name === 'Two') { await f.run('hook.mjs', ['pause']); await f.ask(undefined, waits); await f.run('hook.mjs', ['resume']); }
      else await f.ask(undefined, waits);
      await f.write([answers(name)]);
      await ends(f, name);
    }
  };
  await next('One', 'Two', 'Three', 'Four');
  await say(f, 'Last');
  const sent = words(f);
  assert.deepEqual(sent, [...said('First'), ...(paused ? [] : said('Two', 'Three')), ...said('Four', 'Last')]);
});

both('a save that failed is repeated as it was', async f => {
  await f.start();
  await say(f, 'Hidden', OFF);
  f.up = false;
  await f.ask(undefined, hook('First'));
  await f.write([asks('First'), answers('First')]);
  await f.save(await f.size(), 'Stop', undefined, hook('First'));
  f.up = true;
  await say(f, 'Private', OFF);
  await say(f, 'Last');
  assert.deepEqual(f.texts(), [said('First'), said('First'), said('Last')]);
  assert.equal(f.bodies[1].event_id, f.bodies[0].event_id);
  assert.deepEqual(f.bodies[1].window, f.bodies[0].window);
});

both('a save that an earlier version could not finish is repeated by its own rule', async f => {
  await f.start();
  f.up = false;
  await f.ask(undefined, hook('First'));
  await f.write([asks('First'), answers('First')]);
  await f.save(await f.size(), 'Stop', undefined, hook('First'));
  f.up = true;
  // That version noted no turns, and did not say so.
  const [file] = await readdir(join(f.dataDir, 'sessions')), { windowByTurn, ...state } = await f.state();
  assert.equal(windowByTurn, true);
  await writeFile(join(f.dataDir, 'sessions', file), JSON.stringify(state));
  for (const name of await notes(f)) await rmdir(join(f.dataDir, 'turns-seen', name));
  await say(f, 'Last');
  assert.deepEqual(f.texts(), [said('First'), said('First'), said('Last')]);
  assert.equal(f.bodies[1].event_id, f.bodies[0].event_id);
});

both('a repeated save still leaves out the rest of the turn before', async f => {
  await f.start();
  await say(f, 'First');
  await f.ask(OFF, hook('Private'));
  await f.write([asks('Private'), assistant('Looking', 'tool_use')]);
  await ends(f, 'Private', undefined, 'PreCompact'); // On again.
  await f.write([answers('Private')]);
  f.up = false;
  await f.ask(undefined, hook('Second'));
  await f.write([asks('Second'), answers('Second')]);
  await f.save(await f.size(), 'Stop', undefined, hook('Second'));
  f.up = true;
  await say(f, 'Last');
  assert.deepEqual(f.texts(), [said('First'), said('Second'), said('Second'), said('Last')]);
});

both('what stands in a new conversation before its first turn is not sent', async f => {
  await f.start();
  await f.write([assistant('Copied')]);
  await say(f, 'First');
  assert.deepEqual(words(f), said('First'));
});

both('what a notification brings back in a fork belongs to what was copied', async f => {
  const timestamp = new Date(Date.now() - 3_600_000).toISOString(), old = { timestamp };
  await f.start('fork');
  await f.write([asks('Private', old), answers('Private', 'end_turn', old)]);
  await f.ask(undefined, hook('Finished'));
  await f.write([notification('Finished'), answers('Finished')]);
  await ends(f, 'Finished');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('Last'));
});

// In the first window of a conversation the server keeps only the last turn, because the ones before
// it can be copied from another conversation. What a hook saw is not.
both('a first turn that could not be sent goes with the second one, and none of it is taken for a copy', async f => {
  await f.start();
  f.offline = true;
  await f.ask(undefined, hook('First'));
  await f.write([asks('First'), answers('First')]);
  await f.save(await f.size(), 'Stop', undefined, hook('First'));
  f.offline = false;
  await say(f, 'Second');
  assert.deepEqual(f.texts(), [said('First', 'Second')]);
  assert.equal(f.bodies[0].window.initial, false);
});

// An earlier version of the plugin noted no turns. What it could not send yet is made up once.
const owedBefore = async (f, end) => markDue(f.dataDir, { session_id: f.session, transcript_path: f.transcript },
  dueAuthority(await f.generation(), (await f.state()).hostedAccount), end);
for (const [when, makesUp] of [
  ['its next turn', f => say(f, 'Last')],
  ['the next conversation', async f => {
    await f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup', session_id: 'synthetic-next', transcript_path: join(f.workspace.path, 'next.jsonl') });
    await f.settled();
    assert.deepEqual(words(f), said('First', 'Owed'));
    await say(f, 'Last');
  }],
]) both(`what an earlier version still owes is made up by ${when}`, async f => {
  f.session = 'transcript'; // Claude Code names the file after the conversation.
  await f.start();
  await say(f, 'First');
  await say(f, 'Owed', undefined, { ask: false, end: false });
  await owedBefore(f, await f.size());
  await say(f, 'Private', undefined, { ask: false, end: false });
  await makesUp(f);
  assert.deepEqual(words(f), said('First', 'Owed', 'Last'));
});

both('the next conversation makes up what an earlier version owes, then what this one does', async f => {
  f.session = 'transcript';
  await f.start();
  await say(f, 'First');
  await say(f, 'Owed', undefined, { ask: false, end: false });
  await owedBefore(f, await f.size());
  await delay(20); // The newer one is found first.
  await say(f, 'Private', undefined, { ask: false, end: false });
  await say(f, 'Failed', undefined, { end: false });
  await markDue(f.dataDir, { session_id: f.session, transcript_path: f.transcript },
    turnAuthority(await f.generation(), (await f.state()).hostedAccount), await f.size());
  await f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup', session_id: 'synthetic-next', transcript_path: join(f.workspace.path, 'next.jsonl') });
  assert.deepEqual(words(f), said('First', 'Owed', 'Failed'));
});

both('without ids from Claude Code everything stays as it was', async f => {
  await f.start();
  for (const name of ['First', 'Second']) {
    await f.ask();
    await f.write([user(`${name} question`), answers(name)]);
    await f.launch();
    await f.settled();
  }
  assert.deepEqual(words(f), said('First', 'Second'));
  // On macOS and Linux the time of the start is noted there, and no turn.
  assert.deepEqual((await notes(f)).filter(name => name.split('.')[1] !== dueSession('started')), []);
});

both('the notes hold no text, path or id, and only those of the last turn stay', async f => {
  await f.start();
  await say(f, 'First');
  await before(f, 'One', 'Two');
  await say(f, 'Second');
  await say(f, 'Third');
  const names = (await notes(f)).map(name => { assert.match(name, /^[a-f0-9]{32}\.w?[a-f0-9]{32}\.[a-f0-9]{32}(\.\d+)?$/); return name.split('.')[1]; });
  assert.deepEqual([...new Set(names)].sort(), [turnKey(id('Third'))]);
  await f.ask(undefined, sending('Fourth'));
  assert.ok((await notes(f)).some(name => name.includes(`.${wordsKey(f.session, 'Fourth question')}.`)));
  assert.notEqual(wordsKey('synthetic-other', 'Third question'), wordsKey(f.session, 'Third question'), 'they do not tell who typed the same');
});

both('who never wants anything saved keeps one note for a conversation', async f => {
  await f.start('startup', OFF);
  for (const name of ['First', 'Second', 'Third']) await say(f, name, OFF);
  const names = await notes(f);
  assert.equal(names.length, 1);
  assert.match(names[0], /\.off$/);
});

test('a program notes nothing', { timeout: 60000 }, async t => {
  const f = await computer(t);
  for (const env of [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', ...OFF }]) await say(f, 'Program', env);
  assert.deepEqual(await notes(f), []);
  assert.deepEqual(words(f), []);
});

test('notes go after a month, and with automatic memory', { timeout: 60000 }, async t => {
  const f = await computer(t), start = env => f.run('hook.mjs', ['start'], { hook_event_name: 'SessionStart', source: 'startup' }, env);
  await say(f, 'First');
  const folder = join(f.dataDir, 'turns-seen'), old = new Date(Date.now() - 31 * 86_400_000);
  await mkdir(join(folder, 'something else'));
  // Also for a person who keeps saving off with the variable, or has no token now: they have notes, too.
  for (const env of [undefined, OFF, { CLAUDE_PLUGIN_OPTION_API_TOKEN: '' }]) {
    await f.ask(OFF, hook('Private'));
    const names = await notes(f);
    assert.ok(names.length > 1);
    for (const one of names) await utimes(join(folder, one), old, old);
    await start(env);
    assert.deepEqual(await notes(f), ['something else']);
  }
  await start({ CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' });
  await assert.rejects(stat(folder), { code: 'ENOENT' });
});

// Windows keeps no record of a pause on the website. The notes tell what was typed after it.
const windows = (name, body) => test(`Windows: ${name}`, { timeout: 90000 }, async t => body(Object.assign(await computer(t, systems.Windows), { system: 'Windows' })));

windows('the first turn is saved although the start hook had no time for the website', async f => {
  // Claude Code waits one second for that hook. The website takes longer.
  f.before = async request => { if (request.url === '/api/memory/pause-state') await delay(1200); };
  await f.start();
  await assert.rejects(f.state(), { code: 'ENOENT' });
  await say(f, 'First');
  assert.deepEqual(words(f), said('First'));
});

for (const [where, pause, resume] of [
  ['here', f => setPaused(f.dataDir, true), f => setPaused(f.dataDir, false)],
  ['on the website', f => { f.pause = { paused: true, generation: 1 }; }, f => { f.pause = { generation: 1 }; }],
]) {
  windows(`what is typed during a pause ${where} is never sent, and the next turn is`, async f => {
    await f.start();
    await say(f, 'First');
    await pause(f);
    await say(f, 'Private');
    // Resumed while the assistant answers: the hook at the end of the turn finds saving on.
    await f.ask(undefined, hook('Secret'));
    await f.write([asks('Secret')]);
    await resume(f);
    await f.write([answers('Secret')]);
    await ends(f, 'Secret');
    await say(f, 'Last');
    assert.deepEqual(words(f), said('First', 'Last'));
  });

  windows(`a late save does not take what was typed during a pause ${where} for the next turn`, async f => {
    await f.start();
    await say(f, 'First', undefined, { end: false });
    const end = await f.size();
    await pause(f);
    await f.ask(undefined, hook('Secret'));
    await f.write([asks('Secret')]);
    await resume(f);
    await f.save(end, 'Stop', undefined, hook('First'));
    await f.write([answers('Secret')]);
    await ends(f, 'Secret');
    await say(f, 'Last');
    assert.deepEqual(words(f), said('Last'));
  });

  windows(`a hook without an id does not send what was typed during a pause ${where}, either`, async f => {
    await f.start();
    await say(f, 'First', undefined, { end: false });
    const end = await f.size();
    await pause(f);
    await f.write([asks('Secret'), answers('Secret')]);
    await resume(f);
    await f.save(end, 'Stop', undefined, hook('First'));
    await f.save(await f.size());
    await say(f, 'Last');
    assert.deepEqual(words(f), said('Last'));
  });

  windows(`what could not be sent before a pause ${where} is not sent after it`, async f => {
    await f.start();
    f.up = false;
    await f.ask(undefined, hook('First'));
    await f.write([asks('First'), answers('First')]);
    await f.save(await f.size(), 'Stop', undefined, hook('First'));
    f.up = true;
    await pause(f);
    await resume(f);
    await say(f, 'Last');
    assert.deepEqual(f.texts(), [said('First'), said('Last')]);
  });
}

windows('a copied conversation begins with its own first turn', async f => {
  await f.start();
  await say(f, 'First');
  f.session = 'synthetic-fork';
  await f.start('fork');
  await say(f, 'Second');
  assert.deepEqual(f.texts(), [said('First'), said('Second')]);
});

for (const [how, waits, extra] of [
  ['typed in an editor', false, { promptSource: 'sdk' }],
  ['that waited', true, { promptSource: 'queued', turnPromptId: id('Last') }],
]) both(`after a forget and a pause, a message ${how} is saved again with its answer`, async f => {
  await f.start();
  await say(f, 'First');
  await pauses(f);
  await f.ask(undefined, sending('Forget'));
  await f.write([asks('Forget'), forget(), answers('Forget')]);
  await ends(f, 'Forget');
  await f.ask(undefined, { ...hook('Own'), prompt: '/own' });
  if (waits) await f.ask(undefined, sending('Last', 'Own'));
  await f.write(own('Own'));
  await ends(f, 'Own');
  if (!waits) await f.ask(undefined, sending('Last'));
  await f.write([asks('Last', extra), answers('Last')]);
  await ends(f, 'Last');
  assert.deepEqual(words(f), said('First', 'Last'));
});
both('without ids from Claude Code, too, what is said after a forget and a pause stays out until the person types', async f => {
  const none = { promptId: undefined }, end = async () => {
    if (f.system === 'Windows') await f.save(await f.size(), 'Stop'); else { await f.launch('Stop'); await f.settled(); }
  };
  await f.start();
  await f.ask(); await f.write([asks('First', none), answers('First')]); await end();
  await pauses(f);
  await f.ask(); await f.write([asks('Forget', none), forget(), answers('Forget')]); await end();
  for (const name of ['Own', 'Again']) { await f.ask(); await f.write(own(name, none)); await end(); }
  for (const name of ['Last', 'End']) { await f.ask(); await f.write([asks(name, none), answers(name)]); await end(); }
  assert.deepEqual(words(f), said('First', 'Last', 'End'));
});

// The same where Cairn did not know the conversation. A new one has nothing before it.
for (const [when, starts] of [
  ['', f => f.start('resume')],
  [', also without a start hook', async () => {}],
  [', also after a pause and without a start hook', pauses],
]) both(`in a conversation that Cairn did not know, what is said stays out until the person types${when}`, async f => {
  await f.write([...turn('First'), asks('Forget'), forget(), answers('Forget')]);
  await starts(f);
  await f.ask(undefined, { ...hook('Own'), prompt: '/own' });
  await f.write(own('Own'));
  await ends(f, 'Own');
  await say(f, 'Last');
  await say(f, 'End');
  assert.deepEqual(words(f), said('Last', 'End'));
});
// What the person types in between or chooses in a menu is part of the turn that runs. The next message ends it.
for (const [where, begins] of [
  ['a turn that forgets something', f => f.start()],
  ['the turn of a command in a conversation that Cairn did not know', async f => { await f.write(turn('First')); await f.start('resume'); }],
]) both(`what the person types or chooses during ${where} stays out, too`, async f => {
  await begins(f);
  await f.ask(undefined, hook('Long'));
  const menu = now(recorded['menu-one']).slice(1, -1).map(record => record.type === 'user' ? { ...record, promptId: id('Long') } : record);
  assert.ok(menu.some(record => record.toolUseResult?.answers));
  await f.write([...(where.startsWith('a turn') ? [asks('Long'), forget()] : own('Long').slice(0, -1)), ...menu, between('Typed in between'), answers('Long')]);
  await ends(f, 'Long');
  await say(f, 'Last');
  assert.deepEqual(words(f), said('Last'));
});
for (const [where, starts] of [
  ['after /clear', async f => { await f.write([local('clear')]); await f.start('clear'); }],
  ['in a new conversation, also without a start hook', async () => {}],
  ['in a new conversation whose file is still empty, also without a start hook', f => writeFile(f.transcript, '')],
]) both(`a command is saved when it comes first ${where}`, async f => {
  await starts(f);
  await f.ask(undefined, { ...hook('Own'), prompt: '/own' });
  await f.write(own('Own'));
  await ends(f, 'Own');
  await say(f, 'Last');
  assert.deepEqual(words(f), ['Own answer', ...said('Last')]);
});

// The reader by itself: lines of a transcript, and what the hooks noted about their turns. `noted` holds the
// size that the prompt's hook saw, or Infinity when only the end of the turn had a hook. `waited` are the
// messages whose hook ran while another turn was running, with the size at that time.
const starts = records => records.map((_, index) => bytes(records.slice(0, index)));
function read(records, noted, { later = [], waited = {}, offset = 0, ...more } = {}) {
  const typed = Object.entries(waited).map(([name, sizes]) => [wordsKey('synthetic-session', name.startsWith('<') ? name : `${name} question`), [sizes].flat()]);
  const turns = { notes: { turns: new Map(Object.entries(noted).map(([name, size]) => [turnKey(id(name)), size])), words: new Map(typed) },
    judged: new Set(), last: undefined, leftOut: 0, unseen: undefined, provenFrom: 0, wordsFrom: 0, used: [], since: -Infinity, ...more };
  const window = turnWindow(jsonl(records), 'synthetic-session', { turns, offset, later: jsonl(later) });
  return { sent: window.filter(({ withheld }) => !withheld).map(({ content }) => content), turns };
}
const forget = () => assistant('Yes', 'tool_use', { message: { role: 'assistant', stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'synthetic-tool', name: 'mcp__cairn__forget_in_cairn', input: {} }] } });
const turn = name => [asks(name), answers(name)];

test('a note tells when the prompt was typed, or only that its turn was to be saved at its end', () => {
  const records = [...turn('One'), ...turn('Two'), ...turn('Three')], [, , two, , three] = starts(records), end = bytes(records);
  // Where nothing else proves that there was no pause, a turn needs a note from before its first line.
  const unproven = noted => read(records, noted, { provenFrom: end }).sent;
  assert.deepEqual(unproven({ One: 0, Two: two, Three: three }), said('One', 'Two', 'Three'));
  assert.deepEqual(unproven({ One: Infinity, Two: Infinity, Three: Infinity }), []);
  assert.deepEqual(unproven({ One: 1, Two: two + 1, Three: end }), []);
  // One turn with such a note proves it for all that follow. The numbers of a pause never come back.
  assert.deepEqual(unproven({ One: Infinity, Two: two, Three: Infinity }), said('Two', 'Three'));
  assert.equal(read(records, { Two: two, Three: Infinity }, { provenFrom: end }).turns.provenFrom, two);
  // Where the position proves it, any note will do.
  assert.deepEqual(read(records, { One: Infinity, Three: 9e9 }).sent, said('One', 'Three'));
  assert.deepEqual(read(records, { One: 0, Two: 'off', Three: 0 }).sent, said('One', 'Three'));
  assert.deepEqual(read(records, {}).sent, []);
  // Only from there on.
  assert.deepEqual(read(records, { One: Infinity, Two: Infinity, Three: Infinity }, { provenFrom: two }).sent, said('Two', 'Three'));
});

test('what stands before the first turn goes on with the turn that was running', () => {
  const records = [assistant('The rest'), ...turn('One')], noted = { One: 0 };
  assert.deepEqual(read(records, noted, { unseen: false }).sent, ['The rest', ...said('One')]);
  assert.deepEqual(read(records, noted, { unseen: true }).sent, said('One'));
  assert.deepEqual(read(records, noted).sent, said('One'), 'nobody knows whose it is');
});

test('prompts that waited are one turn, and each of them was typed while it was to be saved', () => {
  const records = [...turn('Before'), ...queued('One', 'Two', 'Three'), assistant('Together'), ...turn('Last')], [, during] = starts(records);
  const waited = { One: during, Two: during, Three: during };
  const all = [...said('Before'), 'One question', 'Two question', 'Three question', 'Together', ...said('Last')];
  assert.deepEqual(read(records, { Before: 0, Three: Infinity, Last: 0 }, { waited }).sent, all);
  assert.deepEqual(read(records, { Three: Infinity, Last: 0 }, { waited }).sent, all.slice(2), 'whatever is known about the turn before');
  assert.deepEqual(read(records, { Before: 0, Three: 'off', Last: 0 }, { waited }).sent, [...said('Before'), ...said('Last')]);
  // One that was typed while saving was off takes the answer along, for it can repeat its words.
  for (const [missing, ...sent] of [['One', 'Two', 'Three'], ['Two', 'One', 'Three'], ['Three', 'One', 'Two']]) {
    const { sent: found, turns } = read(records, { Before: 0, Three: Infinity, Last: 0 }, { waited: { ...waited, [missing]: [] } });
    assert.deepEqual(found, [...said('Before'), ...sent.map(name => `${name} question`), ...said('Last')]);
    assert.equal(turns.leftOut, 1, 'a turn counts once');
  }
  const { sent, turns } = read(records, { Last: 0 });
  assert.deepEqual([sent, turns.leftOut], [said('Last'), 2]);
  assert.deepEqual([...turns.judged].sort(), ['Before', 'One', 'Two', 'Three', 'Last'].map(name => turnKey(id(name))).sort());
  assert.equal(turns.last, turnKey(id('Last')));
});

test('a line that was copied belongs to the turn that it is from', () => {
  const first = [asks('One', { turnPromptId: id('One') }), answers('One')], old = turn('One'), noted = { One: 0 };
  assert.deepEqual(read(first, noted).sent, said('One'));
  assert.deepEqual(read([asks('One', { turnPromptId: id('Other') }), answers('One')], noted).sent, []);
  assert.deepEqual(read([asks('Other', { turnPromptId: id('One') }), answers('One')], noted).sent, ['Other question', 'One answer']);
  // The copy of a copy. The name stays the first one.
  assert.deepEqual(read([...copied('One', copied('Other', saidBefore())), ...first], noted).sent, said('One'));
  for (const named of [true, false]) {
    const copy = copied('One', saidBefore(), { named }), end = named ? first : old;
    assert.deepEqual(read([...copy, ...end], noted).sent, said('One'));
    // The turn itself can be behind the end of what is sent now.
    assert.deepEqual(read(copy, noted, { later: end }).sent, []);
    assert.deepEqual(read([...copy, ...typed('One')], noted).sent, ['One answer']);
    assert.deepEqual(read([...copy, ...planned('One', named ? undefined : {})], noted).sent, ['One answer']);
  }
  // Lines that belong to the same turn begin no other one.
  const stops = { ...escape(), promptId: id('One') };
  assert.deepEqual(read([old[0], stops, ...turn('Two')], { ...noted, Two: 0 }).sent.slice(0, 1), ['One question']);
  assert.deepEqual(read([old[0], old[0], old[1]], noted).sent, said('One'));
});

test('the words of a prompt that waited must have been noted while it could wait', () => {
  const records = [...turn('First'), ...turn('Before'), ...queued('One'), answers('One'), ...turn('Last')], [, , from, during, line, after] = starts(records);
  const noted = { First: 0, Before: from, One: Infinity, Last: 0 }, sends = (sizes, more) => read(records, noted, { waited: { One: sizes }, ...more }).sent.includes('One question');
  for (const size of [from, during, line]) assert.equal(sends(size), true, `${size}`);
  for (const size of [0, from - 1, after, 9e9]) assert.equal(sends(size), false, `${size}`);
  assert.equal(sends([0, during, 9e9]), true, 'the same words, typed before and after');
  assert.equal(sends([]), false);
  // The person can go on typing while the hooks of the first prompt still run.
  assert.equal(read(records, { ...noted, Before: from - 9 }, { waited: { One: from - 9 } }).turns.leftOut, 0);
  // Each note is for one prompt. The one that comes later has the later note.
  const twice = [...turn('First'), ...turn('Before'), again('One'), answers('One'), again('Two'), answers('Two')], both = [starts(twice)[4], starts(twice)[6]];
  for (const [sizes, kept] of [[[during], ['One']], [[during, both[0] + 1], ['One', 'Two']], [[both[0] + 1], ['Two']]]) {
    const { turns } = read(twice, { First: 0, Before: from, One: Infinity, Two: Infinity }, { waited: { Again: sizes } });
    assert.deepEqual([turns.used.map(([, size]) => size), turns.leftOut], [sizes, 2 - kept.length]);
  }
  // The first one of these was taken back. When both are sent at the same moment, they have one note.
  const uses = (records, sizes, more) => { const { turns } = read(records, { First: 0, Before: from, One: Infinity }, { waited: { Again: sizes }, ...more });
    return [turns.used.map(([, size]) => size), turns.leftOut]; };
  assert.deepEqual(uses(twice.slice(0, 6), [from, during]), [[during], 0]);
  assert.deepEqual(uses([...twice.slice(0, 4), { ...again('One'), uuid: 'synthetic-other' }, ...twice.slice(4, 6)], [during]), [[during], 0]);
  // One that came behind the end of this save still needs its note there.
  assert.deepEqual(uses(twice.slice(0, 4).concat(queued('One')), [during], { later: [again('One'), answers('One')], waited: { One: [from], Again: [during] } }), [[from], 0]);
  // The note is from after the last pause, or it would not be here. So nothing else has to prove that.
  assert.deepEqual(read(records, { One: Infinity, Last: Infinity }, { waited: { One: during }, provenFrom: bytes(records) }).sent, said('One', 'Last'));
  // The next save says which notes nobody needs any more.
  const last = starts(records)[6];
  assert.deepEqual([0, last - 3, last + 3, Infinity].map(Last => read(records, { ...noted, Last }).turns.wordsFrom), [0, last - 3, last, last]);
  // Nothing waits in an editor either, nor is it said in older versions. A command says nothing about it.
  const until = (one, more) => read([...turn('First'), ...one], { First: 0, ...more }).turns.wordsFrom, end = bytes(turn('First'));
  for (const promptSource of ['sdk', undefined]) assert.equal(until([asks('Last', { promptSource, origin: undefined })], { Last: Infinity }), end, `${promptSource}`);
  for (const one of [queued('Last'), [local('model')]]) assert.equal(until(one), 0, JSON.stringify(one[0].message.content));
  // Unless no hook saw such a turn. Saving may have been off, and what was noted before is over.
  for (const one of [own('Last').slice(0, 1), [notification('Last')]])
    assert.deepEqual([undefined, end, Infinity, 'off'].map(Last => until(one, { Last })), [end, 0, 0, end], JSON.stringify(one[0].message.content));
  // A command with ! has no hook when it is typed, and none at all when its answer is stopped.
  assert.deepEqual([undefined, Infinity].map(Last => until(typed('Last').slice(0, 1), { Last })), [0, 0]);
});

test('a prompt that waited after Escape begins a turn of its own', () => {
  const { sent } = read([asks('One'), { ...escape(), promptId: id('Two') }, ...queued('Two'), forget(), answers('Two'), ...turn('Last')], { One: 0, Two: Infinity, Last: 0 }, { waited: { Two: 1 } });
  assert.deepEqual(sent, ['One question', '[Request interrupted by user]', ...said('Last')]);
});

test('prompts that waited belong together only until something else comes', () => {
  const one = [...turn('Before'), ...queued('One')], first = [...said('Before'), 'One question'], waited = { One: 1, Two: 1 };
  assert.deepEqual(read([...one, answers('One'), ...queued('Two'), answers('Two')], { Before: 0, Two: Infinity }, { waited }).sent, [...first, ...said('Two')]);
  assert.deepEqual(read([...one, ...turn('Two')], { Before: 0, Two: 0 }, { waited }).sent, [...first, ...said('Two')]);
  // The one that the assistant does not get to is no part of what was typed after a command.
  assert.deepEqual(read([...one, local('reload-plugins'), ...queued('Two'), answers('Two')], { Before: 0, Two: Infinity }, { waited: { Two: 1 } }).sent, [...said('Before'), ...said('Two')]);
  // A notification can come with them. The hooks know only its id.
  assert.deepEqual(read([...one, notification('Woken'), answers('Woken')], { Before: 0, Woken: Infinity }, { waited }).sent, [...first, 'Woken answer']);
  assert.deepEqual(read([...turn('Before'), notification('Woken'), ...queued('One'), answers('One')], { Before: 0, One: Infinity }, { waited }).sent, [...first, 'One answer']);
  assert.deepEqual(read([...turn('Before'), notification('Woken'), ...queued('One'), answers('One')], { Before: 0, One: Infinity }).sent, said('Before'));
});

test('Escape begins no turn, whether or not its line names one', () => {
  assert.deepEqual(read([asks('One'), escape(), ...turn('Last')], { One: 0, Last: 0 }).sent, ['One question', '[Request interrupted by user]', ...said('Last')]);
});

// No hook tells the id of a prompt that waited when its turn is stopped, fails, or loses its window. The note
// of its words says that these were to be saved. Nothing says that of what came after them.
for (const [how, ...ending] of [['was stopped with Escape', escape()], ['failed', assistant('API Error: overloaded', 'stop_sequence', { isApiErrorMessage: true })], ['lost its window']])
  test(`the words of a prompt that waited are kept when its turn ${how}`, () => {
    const during = [assistant('Half', 'tool_use'), between('In between'), assistant('More', 'tool_use')], queue = [...queued('One', 'Two')];
    const words = [...said('Before'), 'One question', 'Two question', ...said('Last')], rest = [...ending, ...turn('Last')], waited = { One: 9, Two: 9 };
    for (const records of [[...queue, ...rest], [...queue, ...during, ...rest]]) {
      const all = [...turn('Before'), ...records], { sent, turns } = read(all, { Before: 0, Last: 0 }, { waited });
      assert.deepEqual(sent, words);
      assert.equal(turns.leftOut, records.includes(during[0]) ? 1 : 0, 'an answer that is not sent counts');
      // Its turn was noted as off, or one of them was typed while saving was off.
      assert.deepEqual(read(all, { Before: 0, Two: 'off', Last: 0 }, { waited }).sent, [...said('Before'), ...said('Last')]);
      assert.deepEqual(read(all, { Before: 0, Last: 0 }).sent, [...said('Before'), ...said('Last')]);
      assert.deepEqual(read(all, { Before: 0, Last: 0 }, { waited: { Two: 9 } }).sent, [...said('Before'), 'Two question', ...said('Last')]);
      // A command in between can have turned saving off: Claude Code does what it says before the prompt that waited.
      for (const commands of [[local('reload-plugins')], [escape(), local('reload-plugins')], [local('model'), local('reload-plugins')], [local('reload-plugins'), ...typed('Shell')], [local('reload-plugins'), ...planned('Plan')]])
        assert.deepEqual(read([...turn('Before'), ...commands, ...records], { Before: 0, Last: 0 }, { waited }).sent.filter(text => !text.startsWith('[')), [...said('Before'), ...said('Last')]);
      // One from before it was typed is over.
      const typedAfter = bytes([local('model')]) + 1;
      assert.deepEqual(read([local('model'), ...all], { Before: 0, Last: 0 }, { waited: { One: typedAfter, Two: typedAfter } }).sent, words);
      // The save before this one can have ended behind the command.
      assert.deepEqual(read(records, { Last: 0 }, { waited, offset: 9, commandAt: 9 }).sent, said('Last'));
      assert.deepEqual(read(records, { Last: 0 }, { waited, offset: 9, commandAt: 8 }).sent, words.slice(2));
      // With a note of its own it is saved all the same.
      assert.deepEqual(read([...turn('Before'), local('model'), ...queue, answers('Two')], { Before: 0, Two: Infinity }, { waited }).sent,
        [...said('Before'), 'One question', 'Two question', 'Two answer']);
    }
    // Only a prompt that waited: another one had a hook when it was sent.
    assert.deepEqual(read([...turn('Before'), asks('One'), ...rest], { Before: 0, Last: 0 }, { waited }).sent, [...said('Before'), ...said('Last')]);
    // What waited during such a turn is known by its own words. What that turn left running is not.
    const half = [...turn('Before'), ...queued('One'), assistant('Half'), ...ending];
    assert.deepEqual(read([...half, ...queued('Two'), answers('Two')], { Before: 0, Two: Infinity }, { waited }).sent, [...said('Before'), 'One question', ...said('Two')]);
    assert.deepEqual(read([...half, ...queued('Two'), answers('Two')], { Before: 0, Two: Infinity }, { waited: { One: 9 } }).sent, [...said('Before'), 'One question']);
    assert.deepEqual(read([...half, notification('Woken'), answers('Woken')], { Before: 0, Woken: 0 }, { waited }).sent, [...said('Before'), 'One question']);
    // A forget keeps the words out, too.
    assert.deepEqual(read([...turn('Before'), ...queued('One'), forget(), ...rest], { Before: 0, Last: 0 }, { waited }).sent, [...said('Before'), ...said('Last')]);
  });

test('a command with ! begins a turn, however the one before it ended', () => {
  for (const before of [[...turn('One')], [asks('One'), assistant('Half', 'tool_use'), escape()], [asks('One'), assistant('Half', 'tool_use')], [asks('One')]]) {
    const first = read(before, { One: 0 }).sent, with_ = (noted, more = []) => read([...before, ...typed('Two'), ...more], noted);
    assert.deepEqual(with_({ One: 0 }).sent, first);
    assert.deepEqual(with_({ One: 0, Two: 'off' }).sent, first);
    assert.equal(with_({ One: 0 }).turns.leftOut, 1);
    assert.deepEqual(with_({ One: 0, Two: Infinity }).sent, [...first, 'Two answer']);
    assert.deepEqual(with_({ Two: Infinity }).sent, ['Two answer'], 'the other way round');
    // What comes in it, and what it leaves running, belong to it.
    assert.deepEqual(with_({ One: 0, Woken: 0 }, [between('In between'), notification('Woken'), answers('Woken')]).sent, first);
    // Behind this save it says nothing about the turn that is running.
    assert.deepEqual(read(before, { One: 0 }, { later: [...typed('Two'), forget()] }).sent, first);
  }
  // The save of the turn before ends in front of it, and the next one goes on there.
  assert.equal(nextTurn(Buffer.from(jsonl([answers('One'), ...typed('Two')])), id('One')), bytes([answers('One')]));
  assert.equal(nextTurn(Buffer.from(jsonl([answers('One'), ...typed('One'), local('model')])), id('One')), undefined, 'its own, and one that nobody answers');
  const { turns } = read([asks('One')], { One: 0 });
  assert.deepEqual(read(typed('Two'), {}, { last: turns.last, unseen: false }).sent, []);
});

test('a command of Claude Code that the assistant answers begins a turn, too', () => {
  const said_ = ['Plan answer'], old = { Plan: 'off' };
  for (const before of [turn('One'), [asks('One'), assistant('Half', 'tool_use'), escape()], [asks('One')], []]) {
    const first = read(before, { One: 0 }).sent, sends = (noted, extra) => read([...before, ...planned('Plan', extra)], { One: 0, ...noted });
    assert.deepEqual(sends({ Plan: 0 }).sent, [...first, ...said_]);
    assert.deepEqual(sends({ Plan: Infinity }).sent, [...first, ...said_]);
    assert.deepEqual([sends({}).sent, sends({}).turns.leftOut, sends(old).sent], [first, 1, first]);
    // Versions before 2.1.330 say only through the hooks that it is answered.
    assert.deepEqual(sends({ Plan: 0 }, {}).sent, [...first, ...said_]);
    assert.deepEqual([sends({}, {}).sent, sends(old, {}).sent], [first, first]);
  }
  // One that only prints something ends nothing.
  const copy = [local('copy'), prints('copy')];
  assert.deepEqual(read([...turn('One'), ...copy, ...queued('Two'), answers('Two')], { One: 0, Two: Infinity }, { waited: { Two: 1 } }).sent, said('One', 'Two'));
  assert.equal(read([...turn('One'), ...copy, ...turn('Two')], { One: 0, Two: 0 }).turns.leftOut, 0);
  const lines = [answers('One'), ...planned('Plan')];
  assert.equal(nextTurn(Buffer.from(jsonl(lines)), id('One')), bytes(lines.slice(0, 2)));
  assert.equal(nextTurn(Buffer.from(jsonl([answers('One'), ...copy])), id('One')), undefined);
});

test('what Claude Code does itself during a turn does not end it, and nobody answers it afterwards', () => {
  assert.deepEqual(read([asks('One'), assistant('Half', 'tool_use'), local('model'), answers('One')], { One: 0 }).sent, ['One question', 'Half', 'One answer']);
  const { sent, turns } = read([...turn('One'), local('model')], { One: 0 }, { later: [local('model'), answers('Nobody')] });
  assert.deepEqual([sent, turns.unseen, turns.commandAt], [said('One'), false, bytes(turn('One'))]);
  assert.equal(read([...turn('One'), local('model')], { One: 0 }, { later: [answers('Nobody')] }).turns.unseen, true, 'for the save after this one');
  assert.equal(read(turn('One'), { One: 0 }, { later: [local('model')] }).turns.commandAt, undefined, 'that is for the save after this one, too');
  // Before the assistant has said anything, only the versions that name every turn tell whose the answer is.
  const early = extra => read([asks('One', extra), local('model'), answers('One')], { One: 0 }).sent;
  assert.deepEqual([early({ turnPromptId: id('One') }), early()], [said('One'), ['One question']]);
  const [plan, printed, reply] = planned('Two');
  assert.deepEqual(read([...turn('One'), plan, printed, local('model'), reply], { One: 0, Two: 0 }).sent, [...said('One'), 'Two answer']);
  assert.deepEqual(read([...turn('One'), local('model'), answers('Nobody'), notification('Woken'), answers('Woken'), ...turn('Last')], { One: 0, Woken: 0, Last: 0 }).sent, said('One', 'Last'));
  // A notification after it is one after the turn before.
  assert.deepEqual(read([...turn('One'), local('model'), notification('Woken'), answers('Woken')], { One: 0, Woken: 0 }).sent, [...said('One'), 'Woken answer']);
});

test('a forget keeps out all prompts of its turn, also when it comes after this save', () => {
  const both = [...turn('Before'), ...queued('One', 'Two')], noted = { Before: 0, Two: Infinity, Last: 0 }, waited = { One: 1, Two: 1 };
  assert.deepEqual(read([...both, forget(), answers('Two'), ...turn('Last')], noted, { waited }).sent, [...said('Before'), ...said('Last')]);
  // A message before a command is not one of them.
  assert.deepEqual(read([...turn('Before'), ...queued('One'), local('reload-plugins'), ...queued('Two'), forget()], noted, { waited }).sent, [...said('Before'), 'One question']);
  assert.deepEqual(read([...both, assistant('Looking', 'tool_use')], noted, { waited, later: [forget(), answers('Two'), ...turn('Last')] }).sent, said('Before'));
  assert.deepEqual(read([...both, assistant('Looking', 'tool_use')], noted, { waited, later: [answers('Two'), ...turn('Last'), forget()] }).sent,
    [...said('Before'), 'One question', 'Two question', 'Looking']);
});

// Claude Code can hand the assistant a notification and a message of another conversation at once.
const peer = (name, extra) => user('Synthetic words of another conversation', { promptId: id(name), promptSource: 'system', isMeta: true, origin: { kind: 'peer' }, ...extra });
test('what came together with a notification has one id, too', () => {
  const woken = [notification('Woken'), peer('Peer'), answers('Peer')], noted = { One: 0, Peer: 0, Last: 0 };
  assert.deepEqual(read([...turn('One'), ...woken, ...turn('Last')], noted).sent, [...said('One'), 'Peer answer', ...said('Last')]);
  assert.deepEqual(read([...turn('One'), ...woken, ...turn('Last')], { Peer: 0, Last: 0 }).sent, said('Last'), 'it goes on with a turn that was left out');
  // Some conversations in the background name only the turn, and only in the last of these lines.
  const nameless = [{ ...notification('Woken'), promptId: undefined }, peer('Peer', { promptId: undefined, turnPromptId: id('Peer') }), answers('Peer')];
  assert.deepEqual(read([...turn('One'), ...nameless], noted).sent, [...said('One'), 'Peer answer']);
  // Only the person's own turns are counted.
  assert.equal(read([...turn('One'), ...woken], { One: 0 }).turns.leftOut, 0);
  assert.deepEqual(read([...turn('One'), ...woken], { One: 0 }).sent, said('One'));
});

test('what another agent of a team wrote is not the words of the person', () => {
  const from = extra => user('<teammate-message teammate_id="synthetic">Words</teammate-message>', { promptId: id('Team'), promptSource: undefined, origin: undefined, ...extra });
  const noted = { One: 0, Team: 0, Last: 0 };
  for (const extra of [{}, { promptSource: 'system' }, { promptSource: 'queued' }])
    assert.deepEqual(read([...turn('One'), from(extra), answers('Team'), ...turn('Last')], noted).sent, [...said('One'), 'Team answer', ...said('Last')]);
  assert.deepEqual(read([...turn('One'), from(), answers('Team')], { Team: 0 }).sent, [], 'it goes on with a turn that was left out');
  assert.equal(read([...turn('One'), from(), answers('Team')], { One: 0 }).turns.leftOut, 0);
  for (const extra of [{ promptSource: 'typed' }, { promptSource: 'queued', origin: { kind: 'human' } }])
    assert.equal(read([from(extra), answers('Team')], noted, { waited: { [from().message.content]: 0 } }).sent.length, 2, 'the person can write that, too');
});

test('a command at the beginning of a save begins a turn', () => {
  // Its line does not always say who sent it.
  const command = (name, extra) => user('<command-message>own</command-message>\n<command-name>/own</command-name>', { promptId: id(name), promptSource: undefined, origin: undefined, ...extra });
  const own = [command('Own'), answers('Own')], typed = [command('Own', { origin: { kind: 'human' } }), answers('Own')];
  assert.deepEqual(read(own, { Own: 0 }, { unseen: false }).sent, ['Own answer']);
  assert.deepEqual(read(own, {}, { unseen: false }).sent, [], 'sent while saving was off');
  const nameless = [command('Own', { promptId: undefined }), answers('Own')]; // Claude Code before 2.1.273.
  assert.deepEqual(read(nameless, { Own: 0 }, { unseen: false }).sent, [], 'nobody knows whose it is');
  assert.deepEqual(read(own, { Own: 0 }, { unseen: true }).sent, [], 'it can go on with what was left out');
  assert.deepEqual(read(typed, { Own: 0 }, { unseen: true }).sent, ['Own answer']);
  // Behind this save it says nothing about the turn that is running, unless it has the id of that turn: a skill.
  assert.deepEqual(read([asks('One')], { One: 0 }, { later: [command('Own'), forget()] }).sent, ['One question']);
  assert.deepEqual(read([asks('One')], { One: 0 }, { later: [command('One'), forget()] }).sent, []);
  for (const inside of [command('One'), nameless[0]]) assert.deepEqual(read([between('Added')], {}, { last: turnKey(id('One')), unseen: false, later: [inside, forget()] }).sent, []);
});

test('what a copy brought along is not counted as left out', () => {
  const old = new Date(Date.now() - 60_000).toISOString(), records = [asks('Old', { timestamp: old }), ...turn('One')];
  assert.equal(read(records, {}, { since: Date.now() - 30_000 }).turns.leftOut, 1);
  assert.equal(read(records, {}).turns.leftOut, 2);
  assert.equal(read(records, {}, { since: NaN }).turns.leftOut, 0, 'nobody knows when it began');
});

test('the notes of a turn are read together', { timeout: 60000 }, async t => {
  const f = await computer(t), root = f.dataDir, event = name => ({ session_id: 'synthetic-session', ...hook(name) });
  const [mine, other, exact] = ['a', 'b', 'c'].map(letter => letter.repeat(32)), session = dueSession('synthetic-session');
  await noteTurn(root, event('One'), exact, 700);
  await noteTurn(root, event('One'), exact, 300);
  await noteTurn(root, event('One'), mine);
  await noteTurn(root, event('Two'), mine, 300); // A size counts only with the exact authority.
  await noteTurn(root, event('Three'), other, 0);
  await noteTurn(root, event('Four'), exact, 0);
  await noteTurn(root, { ...event('Six'), session_id: 'synthetic-other' }, mine);
  assert.deepEqual(await seenTurns(root, session, mine, exact), { started: undefined, words: new Map(), turns: new Map([['One', 300], ['Two', Infinity], ['Four', 0]].map(([name, size]) => [turnKey(id(name)), size])) });
  // Off counts more. It takes along earlier turns that have nothing else.
  await leaveTurnOut(root, event('Four'));
  await leaveTurnOut(root, event('Five'));
  assert.equal((await seenTurns(root, session, mine, exact)).turns.get(turnKey(id('Four'))), 'off');
  await leaveTurnOut(root, event('Seven'));
  const off = (await notes(f)).filter(name => name.endsWith('.off')).map(name => name.split('.')[1]);
  assert.deepEqual(off.sort(), [turnKey(id('Four')), turnKey(id('Seven'))].sort());
  // The folder lists them in any order.
  const many = Array.from({ length: 12 }, (_, index) => `Many ${index}`);
  for (const [index, name] of many.entries()) for (const authority of index % 2 ? ['off', exact] : [exact, 'off']) await noteTurn(root, event(name), authority);
  const { turns: all } = await seenTurns(root, session, mine, exact);
  assert.deepEqual(many.map(name => all.get(turnKey(id(name)))), many.map(() => 'off'));
  await forgetTurns(root, session, many.map(name => turnKey(id(name))));
  // Nothing is ever made in the folder of the person's project.
  await noteTurn('relative', event('One'), mine);
  await assert.rejects(stat('relative'), { code: 'ENOENT' });
  await forgetTurns(root, session, [turnKey(id('One')), turnKey(id('Six'))]);
  assert.equal((await notes(f)).length, 6);
});

test('the notes of words that waited are read together', { timeout: 60000 }, async t => {
  const f = await computer(t), root = f.dataDir, [mine, other, exact] = ['a', 'b', 'c'].map(letter => letter.repeat(32)), session = dueSession('synthetic-session');
  const type = (prompt, authority, size, session_id = 'synthetic-session') => noteWords(root, { session_id, prompt }, authority, size);
  const key = words => wordsKey('synthetic-session', words), found = async () => [...(await seenTurns(root, session, mine, exact)).words].map(([one, sizes]) => [one, sizes.sort()]).sort();
  for (const size of [300, 700, undefined]) await type('  One\n', exact, size); // Without a size it says nothing.
  await type('Two', exact, 0);
  for (const [authority, size, from] of [[mine, 300], [other, 0], [exact, 5, 'synthetic-other']]) await type('Three', authority, size, from);
  for (const nothing of [undefined, '', ' \n', 7]) await type(nothing, exact, 1);
  assert.deepEqual(await found(), [[key('One'), [300, 700]], [key('Two'), [0]]].sort());
  // They say nothing about a turn, and a turn that is left out does not take them along.
  await leaveTurnOut(root, { session_id: 'synthetic-session', ...hook('Off') });
  assert.equal((await found()).length, 2);
  // The same words, typed while the variable is off: nobody could tell them apart later.
  await type('Again', exact, 1);
  assert.equal((await found()).length, 3);
  await leaveTurnOut(root, { session_id: 'synthetic-session', prompt: 'Again ', ...hook('Off') });
  assert.equal((await found()).length, 2);
  await forgetTurns(root, session, []);
  assert.equal((await notes(f)).length, 7);
  // One note goes with its message, also when the same words were typed once more.
  await type('Two', exact, 9);
  await forgetTurns(root, session, [], { used: [[key('Two'), 0]] });
  assert.deepEqual(await found(), [[key('One'), [300, 700]], [key('Two'), [9]]].sort());
  await forgetTurns(root, session, [turnKey(id('Off'))], { before: 700 });
  assert.deepEqual(await found(), [[key('One'), [700]]]);
  assert.equal((await notes(f)).length, 2, 'those of another conversation stay');
});

test('turns that were left out are counted for a week', { timeout: 60000 }, async t => {
  const { dataDir: root } = await computer(t), day = 86_400_000;
  await noteLeftOut(root, 0);
  await assert.rejects(stat(join(root, 'turns-left-out')), { code: 'ENOENT' });
  await noteLeftOut(root, 2, Date.now() - 8 * day);
  await noteLeftOut(root, 3, Date.now() - 6 * day);
  await noteLeftOut(root, 1);
  assert.equal(await leftOutTurns(root), 4);
  assert.equal((await readdir(join(root, 'turns-left-out'))).length, 2);
});
