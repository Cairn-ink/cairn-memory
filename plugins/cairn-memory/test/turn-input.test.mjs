// What a person says while a turn is running, read from records of a real Claude Code.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { transcriptWindow } from '../lib/transcript.mjs';
import { answerHash, endsWithAnswer, nextTurn, turnWindow } from '../lib/turn-window.mjs';

const read = name => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const recorded = {};
for (const line of read('claude-2.1.356-during-turn.jsonl').trimEnd().split('\n')) {
  const record = JSON.parse(line);
  (recorded[record.sessionId.replace('synthetic-', '')] ??= []).push(record);
}
const copy = name => structuredClone(recorded[name]);
const jsonl = records => records.map(record => JSON.stringify(record) + '\n').join('');
const window = (records, options) => turnWindow(jsonl(records), 'synthetic-session', options);
const sent = (records, options) => window(records, options).filter(message => !message.withheld);
const said = records => sent(records).filter(message => message.during_turn || /:(?:\d+\.)?(?:\d+|plan)$/.test(message.id))
  .map(({ role, content, during_turn }) => [role, during_turn, content]);
const answerOf = records => records.find(record => record.toolUseResult?.answers);
const user = (content, extra = {}) => ({ type: 'user', uuid: `synthetic-${Math.random()}`, promptSource: 'typed',
  origin: { kind: 'human' }, message: { role: 'user', content }, ...extra });

const shelf = 'Synthetic question 1: which shelf?';
const plan = 'Synthetic plan 7: paint the blue shelf.\n\n1. Sand it.\n2. Paint it twice.';
const expected = {
  'menu-one': [['assistant', undefined, shelf], ['user', 'choice', 'Upper shelf']],
  'menu-other': [['assistant', undefined, shelf], ['user', 'choice', 'typed answer: the middle one']],
  'menu-several': [['assistant', undefined, 'Synthetic question 2: which colours?'], ['user', 'choice', 'Blue, "Red, dark"'],
    ['assistant', undefined, 'Synthetic question 3: when?'], ['user', 'choice', 'Friday']],
  'menu-esc': [], 'plan-esc': [], 'hook-menu': [], 'hook-plan': [], 'program-menu': [],
  'plan-yes': [['assistant', undefined, plan], ['user', 'plan', 'Approved.']],
  'plan-edit': [['assistant', undefined, `${plan}\n3. Edited by the person.`], ['user', 'plan', 'Approved.']],
  'plan-feedback': [['assistant', undefined, plan], ['user', 'plan', 'Approved.\ntyped remark: buy tape first']],
  'plan-change': [['assistant', undefined, plan], ['user', 'plan', 'Not approved.\ntyped reason: use green paint']],
  between: [['user', 'interjection', 'typed in between: also the kettle']],
  'vscode-menu': [['assistant', undefined, shelf], ['user', 'choice', 'Upper shelf']],
  'vscode-plan': [['assistant', undefined, plan], ['user', 'plan', 'Approved.']],
  'vscode-between': [['user', 'interjection', 'typed in between: also the kettle']],
};

test('every recorded case has an expectation', () =>
  assert.deepEqual(Object.keys(recorded).sort(), Object.keys(expected).sort()));

for (const [name, messages] of Object.entries(expected)) test(`recorded ${name}: ${messages.length} messages during the turn`, () => {
  assert.deepEqual(said(recorded[name]), messages);
  const all = sent(recorded[name]);
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length, 'every id once');
  assert.ok(all.every(({ occurred_at }) => occurred_at), 'with the time of its record');
  // The descriptions, and what was not chosen, stay on the computer.
  assert.doesNotMatch(JSON.stringify(all), /description-of|d-blue|d-green|Lower shelf|Green|Monday|planFilePath|\.claude/);
  assert.deepEqual(window(recorded[name]), window(recorded[name]), 'the same again on a retry');
});

test('what is said during a turn stands where it was said', () => {
  assert.deepEqual(sent(recorded['menu-one']).map(({ content }) => content), ['Synthetic words CASE one',
    'Synthetic comment 8.', shelf, 'Upper shelf', 'Synthetic answer 9: the blue kettle is on the second shelf.']);
});

test('an answer counts only when the record says that the person gave it', () => {
  for (const decision of [undefined, null, {}, { decision: 'accept' }, { decision: 'accept', source: 'user_permanent' },
    { decision: 'accept', source: 'config' }, { decision: 'accept', source: 'hook' }, { decision: 'accept', source: 'classifier' },
    { decision: 'reject', source: 'user_temporary' }]) {
    for (const name of ['menu-one', 'plan-yes']) {
      const records = copy(name).map(record => record.permissionDecision ? { ...record, permissionDecision: decision } : record);
      assert.deepEqual(said(records), [], `${name} ${JSON.stringify(decision)}`);
    }
  }
});

test('a menu that is written in another way is left out', () => {
  const change = edit => { const records = copy('menu-one'); edit(answerOf(records), records); return said(records); };
  assert.equal(change(() => {}).length, 2, 'control');
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.somethingNew = true; }), []);
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.questions[0].somethingNew = true; }), []);
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.questions[0].options[0].somethingNew = true; }), []);
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.answers = [shelf, 'Upper shelf']; }), []);
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.answers['Another question?'] = 'Upper shelf'; }), []);
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.answers[shelf] = ['Upper shelf']; }), []);
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.annotations = { [shelf]: { somethingNew: 'x' } }; }), []);
  // The answer of any other tool, whatever it looks like.
  assert.deepEqual(change((_answer, records) => { for (const { message } of records)
    for (const block of Array.isArray(message.content) ? message.content : []) if (block.name) block.name = 'Bash'; }), []);
  // The question was asked before this save began.
  assert.deepEqual(said(copy('menu-one').slice(3)), []);
  // A question nobody answered has no answer of its own.
  assert.deepEqual(change(({ toolUseResult }) => { toolUseResult.answers = {}; }), []);
  // One answer that cannot be read makes the others doubtful too.
  const several = copy('menu-several'), { answers } = answerOf(several).toolUseResult;
  answers['Synthetic question 3: when?'] = { label: 'Friday' };
  assert.deepEqual(said(several), []);
  // Another tool whose result looks like an approved plan.
  const other = copy('plan-yes');
  for (const { message } of other) for (const block of Array.isArray(message.content) ? message.content : []) if (block.name) block.name = 'Bash';
  assert.deepEqual(said(other), []);
});

test('question and answer must belong together', () => {
  const answers = { 'menu-one': record => record.toolUseResult?.answers, 'plan-feedback': record => record.toolUseResult?.plan, 'plan-change': record => record.userFeedback };
  for (const [name, is] of Object.entries(answers)) {
    const altered = edit => { const records = copy(name); edit(records.find(is), records); return said(records); };
    assert.equal(altered(() => {}).length, 2, `${name}: control`);
    assert.deepEqual(altered(record => { record.sourceToolAssistantUUID = 'synthetic-other'; }), [], `${name}: another record asked`);
    assert.deepEqual(altered(record => { delete record.sourceToolAssistantUUID; }), [], `${name}: nobody asked`);
    assert.deepEqual(altered(record => { record.isMeta = true; }), [], `${name}: written by Claude Code itself`);
    // A program asked, and the person took the conversation over.
    assert.deepEqual(altered((record, records) => { records.find(({ uuid }) => uuid === record.sourceToolAssistantUUID).entrypoint = 'sdk-cli'; }), [], `${name}: a program asked`);
    // The same answer twice is one answer.
    const twice = copy(name), at = twice.findIndex(is);
    twice.splice(at + 1, 0, { ...twice[at], uuid: 'synthetic-again' });
    assert.deepEqual(said(twice), expected[name], `${name}: once`);
  }
});

test('two menus in one record have ids of their own', () => {
  const records = copy('menu-one'), answer = answerOf(records), asked = records.find(({ uuid }) => uuid === answer.sourceToolAssistantUUID);
  const [call] = asked.message.content.filter(({ type }) => type === 'tool_use');
  asked.message.content.push({ ...call, id: 'synthetic-second-call' });
  const second = structuredClone(answer);
  second.uuid = 'synthetic-second-answer';
  second.message.content[0].tool_use_id = 'synthetic-second-call';
  records.splice(records.indexOf(answer) + 1, 0, second);
  assert.equal(said(records).length, 4);
  assert.equal(new Set(sent(records).map(({ id }) => id)).size, sent(records).length);
});

test('what a hook puts beside the words of the person is not theirs', () => {
  const plan = copy('plan-feedback');
  plan.find(({ toolUseResult }) => toolUseResult?.plan).message.content.at(-1).text = '<user-prompt-submit-hook>synthetic context';
  assert.deepEqual(said(plan)[1], ['user', 'plan', 'Approved.']);
  const typed = copy('between');
  typed.find(({ type }) => type === 'attachment').attachment.prompt = [{ type: 'text', text: 'my words' }, { type: 'text', text: '<system-reminder>synthetic</system-reminder>' }];
  assert.deepEqual(said(typed), [['user', 'interjection', 'my words']]);
});

test('what a subagent wrote is left out and changes nothing', () => {
  const records = copy('menu-one');
  const inside = [user('Synthetic task', { isSidechain: true }), { type: 'assistant', uuid: 'synthetic-inside', isSidechain: true, message: { content: 'Synthetic side answer' } }];
  assert.deepEqual(sent([...records, ...inside]), sent(records));
  // It does not end one of our own skills either.
  const skill = user('<command-name>/cairn-memory:forget</command-name>', { promptSource: undefined });
  assert.deepEqual(sent([skill, ...inside, { type: 'assistant', uuid: 'synthetic-forgotten', message: { content: 'Forgotten.' } }]), []);
});

test('a question goes with its answer, or not at all', () => {
  const records = copy('menu-one');
  answerOf(records).toolUseResult.answers[shelf] = '<system-reminder>synthetic</system-reminder>';
  assert.deepEqual(said(records), []);
});

test('a note typed with a choice belongs to the answer; the preview does not', () => {
  const records = copy('menu-one');
  answerOf(records).toolUseResult.annotations = { [shelf]: { preview: 'synthetic preview', notes: 'typed note' } };
  assert.deepEqual(said(records)[1], ['user', 'choice', 'Upper shelf\ntyped note']);
});

test('the words for a pressed button follow the language of the plan', () => {
  const words = text => { const records = copy('plan-yes'); records.find(record => record.toolUseResult?.plan).toolUseResult.plan = text; return said(records)[1][2]; };
  assert.equal(words('把藍色架子漆成綠色'), '核准。');
  assert.equal(words('棚を緑に塗る'), 'Approved.');
  const back = copy('plan-change');
  back.find(record => record.message.content?.[0]?.name === 'ExitPlanMode').message.content[0].input.plan = '把藍色架子漆成綠色';
  assert.equal(said(back)[1][2], '退回。\ntyped reason: use green paint');
});

test('only what a person types is text typed in between', () => {
  const change = edit => { const records = copy('between'); edit(records.find(({ type }) => type === 'attachment')); return said(records); };
  assert.equal(change(() => {}).length, 1, 'control');
  for (const edit of [
    ({ attachment }) => { attachment.origin = { kind: 'task-notification' }; },
    ({ attachment }) => { attachment.origin = { kind: 'peer' }; },
    ({ attachment }) => { attachment.origin = { kind: 'somebody-new' }; },
    ({ attachment }) => { attachment.origin = null; },
    ({ attachment }) => { delete attachment.origin; },
    ({ attachment }) => { attachment.commandMode = 'task-notification'; },
    ({ attachment }) => { attachment.isMeta = true; },
    record => { record.isSidechain = true; },
    ({ attachment }) => { attachment.type = 'something-new'; },
    ({ attachment }) => { attachment.prompt = [{ type: 'image', source: {} }]; },
    ({ attachment }) => { attachment.prompt = '<command-name>/model</command-name>'; },
    ({ attachment }) => { attachment.prompt = '<task-notification>synthetic</task-notification>'; },
    ({ attachment }) => { attachment.prompt = { text: 'synthetic' }; },
  ]) assert.deepEqual(change(edit), []);
  assert.deepEqual(change(({ attachment }) => { attachment.prompt = [{ type: 'image', source: {} }, { type: 'text', text: 'see this' }]; }),
    [['user', 'interjection', 'see this']]);
});

test('text typed in between is sent once, also when it is written again as a message', () => {
  const records = copy('between'), typed = records.find(({ type }) => type === 'attachment');
  const again = user(typed.attachment.prompt, { uuid: typed.attachment.source_uuid });
  for (const list of [[...records, again], [again, ...records]])
    assert.equal(sent(list).filter(({ content }) => content === typed.attachment.prompt).length, 1);
  // Left out with a program's turn, the words still count when they open one of the person's own.
  const program = records.map(record => ({ ...record, entrypoint: 'sdk-cli' }));
  assert.deepEqual(sent([...program, again]).map(({ content }) => content), [typed.attachment.prompt]);
});

test('secrets are masked in every part, and once more in the whole', () => {
  const key = `sk-${'a1'.repeat(12)}`;
  const menu = copy('menu-one'), answer = answerOf(menu), question = `Use ${key}?`;
  answer.toolUseResult.questions[0].question = question;
  answer.toolUseResult.answers = { [question]: `No, use ${key}` };
  answer.toolUseResult.annotations = { [question]: { notes: `or ${key}` } };
  const approved = copy('plan-feedback');
  for (const record of approved) if (record.toolUseResult?.plan) {
    record.toolUseResult.plan = `Deploy with ${key}`;
    record.message.content.at(-1).text = `not ${key}`;
  }
  const back = copy('plan-change');
  for (const record of back) {
    if (record.userFeedback) record.userFeedback = `not ${key}`;
    if (record.message.content?.[0]?.name === 'ExitPlanMode') record.message.content[0].input.plan = `Deploy with ${key}`;
  }
  const between = copy('between');
  between.find(({ type }) => type === 'attachment').attachment.prompt = `try ${key}`;
  for (const records of [menu, approved, back, between]) {
    const found = said(records);
    assert.ok(found.length && found.every(([, , content]) => content.includes('[REDACTED]')), JSON.stringify(found));
    assert.doesNotMatch(JSON.stringify(window(records)), /sk-a1/);
  }
  // Neither part is a secret alone.
  answer.toolUseResult.answers = { [question]: 'password:' };
  answer.toolUseResult.annotations = { [question]: { notes: 'synthetic-hunter22' } };
  assert.equal(said(menu)[1][2].includes('hunter22'), false);
  // Nor is the beginning of one left where a long answer is cut.
  answer.toolUseResult.answers = { [question]: `${'x'.repeat(19_980)} password:` };
  const [, , cut] = said(menu)[1];
  assert.ok(cut.length <= 20_000);
  assert.doesNotMatch(cut, /synth/);
});

test('a long plan is cut like every message', () => {
  const records = copy('plan-yes');
  records.find(record => record.toolUseResult?.plan).toolUseResult.plan = 'x'.repeat(30_000);
  assert.equal(said(records)[0][2].length, 20_000);
});

test('nothing said during one of our own skills is sent', () => {
  const skill = user('<command-message>cairn-memory:forget</command-message>\n<command-name>/cairn-memory:forget</command-name>');
  delete skill.promptSource;
  for (const name of ['between', 'menu-one', 'plan-yes']) {
    const [prompt, ...rest] = copy(name);
    assert.deepEqual(sent([skill, ...rest]), [], name);
    assert.ok(sent([skill, prompt, ...rest]).length > 2, 'the next message of the person ends it');
  }
  // One that is typed in between holds back what follows it, until the next message.
  const records = copy('between');
  records.find(({ type }) => type === 'attachment').attachment.prompt = skill.message.content;
  assert.deepEqual(sent([...records, user('Synthetic next message')]).map(({ content }) => content),
    ['Synthetic words CASE slow', 'Synthetic comment 9.', 'Synthetic next message']);
  // What was typed in between then stays out, also when it is written again as a message,
  // and when it was a program that used the skill, or an assistant that worked for one.
  const during = copy('between').slice(1), { prompt, source_uuid: uuid } = during.find(({ type }) => type === 'attachment').attachment;
  const used = { type: 'assistant', uuid: 'synthetic-use', message: { role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'synthetic-skill', name: 'Skill', input: { skill: 'cairn-memory:forget' } }] } };
  for (const entrypoint of ['cli', 'sdk-cli']) for (const opener of [skill, used])
    assert.deepEqual(sent([...[opener, ...during].map(record => ({ ...record, entrypoint })), user(prompt, { uuid })]), [],
      `${entrypoint} ${opener.type}`);
});

const reply = (text, stop_reason = 'end_turn') => ({ type: 'assistant', uuid: `synthetic-${Math.random()}`,
  message: { role: 'assistant', stop_reason, content: [{ type: 'text', text }] } });
const calls = (name = 'mcp__plugin_cairn-memory_cairn__forget_in_cairn') => ({ type: 'assistant', uuid: `synthetic-${Math.random()}`,
  message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'text', text: 'Synthetic words with the call' },
    { type: 'tool_use', id: 'synthetic-call', name, input: { id: 'synthetic-item' } }] } });
// Claude Code writes every block as a record of its own.
const apart = record => record.message.content.map(block => ({ ...record, uuid: `synthetic-${Math.random()}`, message: { ...record.message, content: [block] } }));
const escaped = { ...recorded['menu-esc'].at(-1), uuid: 'synthetic-escape' };
const result = extra => ({ type: 'user', uuid: `synthetic-${Math.random()}`,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'synthetic-call', content: 'synthetic', ...extra }] } });
const contents = (records, options) => sent(records, options).map(({ content }) => content);
const before = [user('Synthetic turn before'), reply('Synthetic answer before')];
const after = [user('Synthetic turn after'), reply('Synthetic answer after')];
const around = [...before, ...after].map(({ message: { content } }) => content[0].text ?? content);

test('a turn in which the assistant forgets something is withheld from its first word to its last', () => {
  // With a menu, a plan and words typed in between, on both sides of the call.
  for (const name of ['menu-one', 'plan-feedback', 'between']) for (const at of [1, copy(name).length - 1]) {
    const turn = copy(name);
    assert.ok(said(turn).length > 0 && contents(turn).length > 2);
    turn.splice(at, 0, calls(), result());
    assert.deepEqual(contents([...before, ...turn, ...after]), around, `${name} ${at}`);
  }
  // Every connection puts its own name before that of the tool. A call that fails counts, too.
  for (const connection of ['', 'mcp__cairn__', 'mcp__claude_ai_Cairn__', 'mcp__plugin_cairn-memory_cairn__'])
    for (const tool of ['forget_in_cairn', 'forget_memory', 'correct_memory']) for (const is_error of [false, true])
      assert.deepEqual(contents([...before, user('Forget the kettle'), calls(connection + tool), result({ is_error }),
        reply('About the kettle'), ...after]), around, connection + tool);
  assert.deepEqual(contents([...before, user('Forget the kettle'), ...apart(calls()), result(), reply('About the kettle'), ...after]), around);
  assert.deepEqual(contents([...before, user('Forget the kettle'), apart(calls())[1], result(), reply('About the kettle'), ...after]), around, 'a call alone');
});

test('no other call withholds a turn', () => {
  const turn = [user('Do not forget_in_cairn the kettle'), calls('mcp__cairn__find_in_cairn'), result(), calls('mcp__cairn__save_to_cairn'), result(),
    calls('mcp__notes__forget_in_cairn_later'), result(), calls('Bash'), result(), { ...calls(), isSidechain: true }, reply('The kettle is saved')];
  assert.deepEqual(contents(turn), ['Do not forget_in_cairn the kettle', ...Array(4).fill('Synthetic words with the call'), 'The kettle is saved']);
  // The turn in which the assistant only asks is one like any other.
  assert.deepEqual(contents([user('Delete that card'), reply('The conversation goes with it. Shall I?'), user('Yes'), calls(), result(),
    reply('The card is gone'), ...after]), ['Delete that card', 'The conversation goes with it. Shall I?', ...around.slice(2)]);
});

test('the rest of such a turn stays out when it is read later, until the next message', () => {
  const woken = { ...user('<task-notification>synthetic</task-notification>'), promptSource: 'system', origin: { kind: 'task-notification' } };
  const typed = copy('between').find(({ type }) => type === 'attachment');
  const turnState = {};
  assert.deepEqual(contents([user('Forget the kettle'), calls()], { turnState }), []);
  assert.deepEqual(contents([result(), typed, reply('About the kettle'), woken, reply('Once more about the kettle')], { turnState }), []);
  assert.deepEqual(contents(after, { turnState }), around.slice(2));
  // Escape stops the turn. That is not a message of the person, although it is written like one.
  assert.match(escaped.message.content[0].text, /^\[Request interrupted by user/);
  assert.deepEqual(contents([...before, user('Forget the kettle'), calls(), result(), escaped, woken, reply('Once more about the kettle'), ...after]), around);
  assert.deepEqual(contents([...before, escaped, woken, reply('The task is done')]).slice(2), [escaped.message.content[0].text, 'The task is done']);
  assert.deepEqual(contents([user('Forget the kettle'), calls(), result(), user(escaped.message.content[0].text), reply('An answer')]),
    [escaped.message.content[0].text, 'An answer'], 'typed by the person');
  // Read only from the middle on.
  assert.deepEqual(contents([reply('Looking', 'tool_use'), typed, calls(), result(), reply('About the kettle'), ...after]), around.slice(2));
});

test('a turn that forgets something only later is withheld from the start, and what is found there says nothing else', () => {
  const first = [...before, user('Forget the kettle'), reply('Looking', 'tool_use')], rest = [calls(), result(), reply('About the kettle')];
  const summary = user('Synthetic summary', { isCompactSummary: true, promptSource: undefined, origin: undefined });
  const later = (...records) => { const turnState = {}; return [contents(first, { turnState, later: jsonl(records) }), turnState]; };
  const middle = { ownSkillTurn: false, finished: false }, all = [...around.slice(0, 2), 'Forget the kettle', 'Looking'];
  assert.deepEqual(later(summary, ...rest, ...after), [around.slice(0, 2), middle]);
  // The next turn begins with a message, with what woke the assistant, or with a slash command after an answer.
  const command = { type: 'user', uuid: 'synthetic-command', message: { role: 'user', content: '<command-name>/tidy</command-name>' } };
  for (const next of [user('Forget the pot'), escaped, { ...user('synthetic', { isMeta: true }), promptSource: 'system', origin: { kind: 'peer' } }])
    assert.deepEqual(later(next, ...rest), [all, middle]);
  assert.deepEqual(later(reply('Found'), command, ...rest), [all, middle]);
  assert.deepEqual(later(reply('Found'), ...after, 'half a rec'), [all, middle]);
  assert.deepEqual(contents([...before, user('Look for the kettle'), reply('Found')], { later: jsonl([command, ...rest]) }).slice(2), ['Look for the kettle', 'Found']);
});

test('where a turn with such a call begins', () => {
  const wrapper = (text, extra) => ({ type: 'user', uuid: `synthetic-${Math.random()}`, message: { role: 'user', content: text }, ...extra });
  const forget = [calls(), result(), reply('About the kettle')], command = '<command-message>tidy</command-message>\n<command-name>/tidy</command-name>';
  // A slash command after an answer begins one, although its record does not say who typed it.
  assert.deepEqual(contents([...before, wrapper(command), ...forget, ...after]), around);
  // What Claude Code adds to a running turn does not, nor does a hook that makes the assistant go on.
  assert.deepEqual(contents([...before, user('Forget the kettle'), reply('Looking', 'tool_use'), wrapper('<system-reminder>synthetic</system-reminder>'),
    ...forget, ...after]), around);
  assert.deepEqual(contents([...before, user('Forget the kettle'), reply('Shall I?'), wrapper('Stop hook feedback: synthetic', { isMeta: true }),
    ...forget, ...after]), around);
});

test('a program that writes at the same time neither begins nor ends such a turn, nor makes one', () => {
  const byProgram = records => records.map(record => ({ ...record, entrypoint: 'sdk-cli' }));
  const script = byProgram([user('Program question'), reply('Program answer')]);
  assert.deepEqual(contents([...before, user('Forget the kettle'), reply('Looking', 'tool_use'), ...script, calls(), ...script, result(),
    reply('About the kettle'), ...after]), around);
  assert.deepEqual(contents([before[0], ...byProgram([user('Program question'), calls(), result(), reply('Program answer')]), before[1], ...after]), around);
  // Nor does one that uses our own skill, or that is still at work when the person begins with a slash command.
  assert.deepEqual(contents([before[0], ...byProgram([user('Program question'), calls('Skill'), user('Program again')].map(record => {
    if (record.type === 'assistant') record.message.content[1].input = { skill: 'cairn-memory:cairn' };
    return record;
  })), before[1], ...after]), around);
  const command = { type: 'user', uuid: 'synthetic-command', message: { role: 'user', content: '<command-name>/tidy</command-name>' } };
  assert.deepEqual(contents([...before, ...byProgram([user('Program question')]), command, calls(), result(), reply('About the kettle'), ...after]), around);
});

test('what a program asks for is withheld; what a person types in an editor is not', () => {
  const editor = copy('vscode-between');
  assert.equal(editor[0].promptSource, 'sdk');
  assert.equal(sent(editor)[0].content, 'Synthetic words CASE slow');
  for (const entrypoint of ['sdk-cli', 'sdk-ts', 'sdk-py']) {
    const records = copy('between').map(record => ({ ...record, entrypoint }));
    assert.deepEqual(sent(records), [], entrypoint);
    // The same conversation, taken up again by the person.
    assert.deepEqual(sent([...records, ...copy('menu-one')]), sent(copy('menu-one')).map((message, index) =>
      ({ ...message, recordOffset: sent([...records, ...copy('menu-one')])[index].recordOffset })));
  }
});

test('everything else is exactly what the transcript filter finds', () => {
  const nameless = [user('one'), { type: 'assistant', message: { content: '二, three bytes' } }, user('one')].map(({ uuid, ...record }) => record);
  for (const text of [read('claude-2.1.283-interactive.jsonl'), read('claude-2.1.283-print.jsonl'),
    read('claude-plugin-status.jsonl'), `${jsonl(nameless)}not a record\n\n${jsonl(nameless)}`]) {
    const states = [{}, {}];
    assert.deepEqual(turnWindow(text, 'synthetic-session', { turnState: states[0] }),
      transcriptWindow(text, 'synthetic-session', { turnState: states[1], includeOffsets: true }));
    assert.equal(states[0].ownSkillTurn, states[1].ownSkillTurn);
  }
});

test('the next turn begins with a message or with what woke the assistant', () => {
  const at = record => nextTurn(Buffer.from(`half a record}\n${JSON.stringify({ type: 'progress' })}\n${typeof record === 'string' ? record : JSON.stringify(record)}\n`));
  const wake = kind => user('synthetic', { isMeta: true, promptSource: 'system', origin: { kind } });
  const start = Buffer.byteLength(`half a record}\n${JSON.stringify({ type: 'progress' })}\n`);
  for (const record of [user('typed'), user('typed', { promptSource: undefined, origin: undefined }), wake('peer'), wake('auto-continuation'),
    user('<task-notification>x</task-notification>', { promptSource: 'system', origin: { kind: 'task-notification' } }),
    { type: 'system', subtype: 'compact_boundary' }]) assert.equal(at(record), start, JSON.stringify(record));
  for (const record of [{ type: 'assistant', message: { content: 'x' } }, user('sidechain', { isSidechain: true }),
    user('Stop hook feedback', { isMeta: true, promptSource: undefined, origin: undefined }), user('summary', { isCompactSummary: true }),
    user('<local-command-stdout>x</local-command-stdout>', { promptSource: undefined, origin: undefined }),
    recorded['menu-one'].find(({ toolUseResult }) => toolUseResult), { type: 'system', subtype: 'turn_duration' }, 'null', '7', '{"type":'])
    assert.equal(at(record), undefined, JSON.stringify(record));
});

test('the first line of the ending turn is told by its prompt', () => {
  const at = (prompt, ...records) => nextTurn(Buffer.from(jsonl(records)), prompt);
  const own = user('mine', { promptId: 'synthetic-mine' }), next = user('next', { promptId: 'synthetic-next' });
  const length = Buffer.byteLength(jsonl([own]));
  // A line that names no prompt may be one of this turn.
  assert.deepEqual([at('synthetic-mine', own), at('synthetic-mine', own, next), at(undefined, own, next), at('synthetic-mine', user('older'))],
    [undefined, length, 0, undefined]);
});

test('the answer is recognised by its hash only when it is the last thing said', () => {
  const said = (text, id = 'synthetic-answer', extra) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] }, ...extra });
  const q = user('q', { promptId: 'synthetic-prompt' }), before = user('q', { promptId: 'synthetic-before' });
  const ends = (records, text = 'Synthetic answer') => endsWithAnswer(Buffer.from(jsonl(records)), answerHash(text), 'synthetic-prompt');
  assert.equal(answerHash('  '), undefined); assert.equal(answerHash(undefined), undefined); assert.equal(answerHash({}), undefined);
  assert.equal(ends([q, said(' Synthetic answer\n')]), true);
  assert.equal(ends([q, said('Synthetic answer'), { type: 'system', subtype: 'turn_duration' }, { type: 'attachment' }]), true);
  assert.equal(ends([q, said('one'), said('two')], 'one\ntwo'), true);
  assert.equal(ends([q, said('one', 'a'), said('two', 'b')], 'one\ntwo'), false);
  assert.equal(ends([before, said('Synthetic answer'), q]), false, 'the turn before');
  assert.equal(ends([user('q'), said('Synthetic answer'), user('q2')]), false, 'the turn before, in an older Claude Code');
  assert.equal(ends([before, said('Synthetic answer')]), false, 'the same words in the turn before');
  assert.equal(ends([q, said('Synthetic answer'), { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }]), false, 'a comment before a tool');
  assert.equal(ends([q, said('Synthetic answer'), said('side', 's', { isSidechain: true })]), true);
  assert.equal(ends([]), false);
  assert.equal(ends([user('q'), said('Synthetic answer')]), undefined, 'nothing tells whose answer it is');
  const half = Buffer.from(jsonl([q, said('Synthetic answer')]));
  assert.equal(endsWithAnswer(half.subarray(0, -5), answerHash('Synthetic answer'), 'synthetic-prompt'), false, 'half a line');
  assert.equal(endsWithAnswer(half.subarray(20), answerHash('Synthetic answer'), 'synthetic-prompt'), undefined, 'a cut-off beginning');
});

test('whether the assistant ended the turn', () => {
  const finished = records => { const turnState = {}; window(records, { turnState }); return turnState.finished; };
  assert.equal(finished(copy('menu-one')), true);
  assert.equal(finished(copy('menu-one').slice(0, -1)), false);
  assert.equal(finished([...copy('menu-one'), user('next')]), false);
  assert.equal(finished([...copy('menu-one'), user('A program', { entrypoint: 'sdk-cli' })]), true, 'a program at the same time');
  assert.equal(finished([user('next'), reply('Looking', 'tool_use'), { ...reply('A program'), entrypoint: 'sdk-cli' }]), false, 'its answer');
});
