import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseLine, verifyHeader, telling, tellingInput, set, PARSER_REVISION } from '../parser.mjs';
import { prepareCaptureRecord } from '../../../packaging/core-local/capture-source.mjs';
import { prepareRawRecord } from '../../client/raw/message.mjs';
import { header, item, session } from './helpers.mjs';

const keys = (value, expected) => assert.deepEqual(Reflect.ownKeys(value).sort(), expected.sort());
const clean = value => assert.doesNotMatch(JSON.stringify(value), /CANARY/);
const excluded = 'skip', unread = 'left out', stop = 'unsupported_format', save = 'save';
async function both(line, expected, head = header(), legacy = false) {
  const { id: sessionId, cli_version: creatorVersion } = JSON.parse(head).payload;
  const start = Buffer.byteLength(head), bytes = Buffer.concat([Buffer.from(head), Buffer.from(line), Buffer.from('\n')]);
  const end = bytes.length, binding = { sessionId, wireSessionId: sessionId, epoch: 0 };
  const input = { ...binding, client: 'codex', range: { start, end }, generation: 'initial', messageOrdinal: 1,
    selectionState: {}, formatAuthority: { sessionId, format: verifyHeader(Buffer.from(head), sessionId),
      creatorVersion, qualifiedCreatorVersion: null },
    source: { read: (b, o, n, p) => ({ bytesRead: bytes.copy(b, o, p, p + n) }) } };
  const options = { identityKey: Buffer.alloc(32) };
  const decide = async work => {
    try { return await work(); }
    catch (error) {
      clean([error, error.message, error.stack]);
      if (error.message !== stop) throw error;
      return stop;
    }
  };
  // Whether the replies after this record wait for the next message that can be read.
  let cloudWaits, localWaits;
  const cloud = await decide(() => {
    const r = parseLine(Buffer.from(line), { ...binding, start, end, onUser: value => { cloudWaits = value; } });
    clean(r);
    if (r.message) {
      keys(r, ['start','end','content','normalizedUnits','submittedUnits','truncated','message',
        ...(JSON.parse(line).timestamp || typeof JSON.parse(line).payload.completed_at_ms === 'number' ? ['occurred_at'] : [])]);
      keys(r.message, ['role','id','content']);
      return [r.message.role, r.message.content];
    }
    keys(r, ['start','end','reason', ...(r.unread ? ['unread'] : [])]);
    if (r.unread) assert.equal(r.reason, 'non_conversation');
    return r.unread === true || cloudWaits === true ? unread : excluded;
  });
  const local = await decide(async () => {
    const r = await prepareCaptureRecord(input, options);
    try {
      clean(r);
      const user = r.user ? ['user'] : [];
      if (r.user) localWaits = r.unread === true;
      assert.deepEqual(r.nextSelectionState, {});
      if (r.message) {
        keys(r, ['disposition','nextSelectionState','message','selectedUnitBound', ...user]);
        const part = await r.message.readPart({ start: 0, maxUnits: 4000 });
        clean(part);
        return [r.message.metadata.role, part.text];
      }
      keys(r, ['disposition','nextSelectionState','sourceIdentity', ...user, ...(expected === unread ? ['unread'] : [])]);
      return r.unread === true ? unread : excluded;
    } finally { await r.message?.close(); }
  });
  assert.deepEqual(local, cloud);
  assert.equal(localWaits, cloudWaits);
  assert.equal(Array.isArray(cloud) ? save : cloud, expected);
  if (legacy) await assert.rejects(prepareRawRecord(input, options), /unsupported_format/);
  return cloud;
}

const cases = [
  ['non-object', stop, () => null],
  ['row type required', stop, r => { delete r.type; }],
  ['new row', excluded, () => ({ type: 'future' })],
  ['telling row', stop, r => { r.type = 'is-private_Turn'; }],
  ['row about a restored thread', excluded, () => ({ type: 'thread_restored', payload: { type: 'authIdentityReady' } })],
  ['payload object', stop, r => { r.payload = []; }],
  ['event type required', stop, (r,p) => { p.type = 1; }],
  ['new event', unread, (r,p) => { p.type = 'future'; }, 'user', true],
  ['new row around a message', unread, r => { r.type = 'future'; }, 'user', true],
  ['new event around a reply', unread, (r,p) => { p.type = 'future'; }, 'assistant', true],
  ['new row around a reply', unread, r => { r.type = 'future'; }, 'assistant', true],
  ['new event around a hidden reply', excluded, (r,p,i) => { p.type = 'future'; i.moderation = { moderated: true }; }, 'assistant'],
  ['new event around another item', excluded, (r,p,i) => { p.type = 'future'; i.type = 'Reasoning'; }, 'assistant'],
  ['new event of another thread', excluded, (r,p) => { p.type = 'future'; p.thread_id = 'other'; }],
  ['new row around another thread\'s reply', excluded, (r,p) => { r.type = 'future'; p.thread_id = 'other'; }, 'assistant'],
  ['telling event', stop, (r,p) => { p.type = 'userOpt-Out'; }],
  ['event that takes a reply back', stop, () => ({ type: 'event_msg', payload: { type: 'item_moderated', item_id: 'item-1' } })],
  ['event about the moderation of a turn', excluded, () => ({ type: 'event_msg', payload: { type: 'turn_moderation_metadata', metadata: 'CANARY' } })],
  ['start ignored', excluded, (r,p,i) => { p.type = 'item_started'; i.phase = 4; }],
  ['start of a reply ignored', excluded, (r,p,i) => { p.type = 'item_started'; i.extra = 'CANARY'; }, 'assistant'],
  ['item object', stop, (r,p) => { p.item = null; }],
  ['item type required', stop, (r,p,i) => { delete i.type; }],
  ['new item', unread, (r,p,i) => { i.type = 'other'; delete p.turn_id; }, 'user', true],
  ['new item without a message', excluded, (r,p,i) => { i.type = 'other'; }, 'assistant'],
  ['output of a tool, with text', excluded, (r,p,i) => { i.type = 'FunctionCallOutput'; }],
  ['telling item', stop, (r,p,i) => { i.type = 'retentionMode'; }],
  ['thread type', stop, (r,p) => { p.thread_id = 5; }],
  ['other thread', stop, (r,p) => { p.thread_id = 'other'; }],
  ['turn type', stop, (r,p) => { p.turn_id = {}; }],
  ['id type', stop, (r,p,i) => { i.id = null; }],
  ['content array', stop, (r,p,i) => { i.content = {}; }],
  ['text string', stop, (r,p,i,b) => { b.text = []; }],
  ['elements type', stop, (r,p,i,b) => { b.text_elements = false; }],
  ['elements null', save, (r,p,i,b) => { b.text_elements = null; }],
  ['elements in a reply', unread, (r,p,i,b) => { b.text_elements = false; }, 'assistant'],
  ['part object', stop, (r,p,i) => { i.content.push(null); }],
  ['part type required', stop, (r,p,i,b) => { delete b.type; }],
  ['part type', stop, (r,p,i,b) => { b.type = 7; }, 'assistant'],
  ['part type object', stop, (r,p,i,b) => { b.type = {}; }],
  ['phase type', stop, (r,p,i) => { i.phase = false; }, 'assistant'],
  ['phase object', stop, (r,p,i) => { i.phase = { name: 'final_answer' }; }, 'assistant'],
  ['delivery', save, (r,p,i) => { i.delivery = 'async'; }, 'assistant'],
  ['delivery type', stop, (r,p,i) => { i.delivery = ['async']; }, 'assistant'],
  ['delivery future', unread, (r,p,i) => { i.delivery = 'later'; }, 'assistant', true],
  ['phase future', unread, (r,p,i) => { i.phase = 'future'; }, 'assistant'],
  ['moderation first', excluded, (r,p,i) => { i.moderation = { moderated: true }; i.extra = 'CANARY'; }, 'assistant'],
  ['moderation closed', excluded, (r,p,i) => { i.moderation = { moderated: false, future: null }; }, 'assistant'],
  ['moderation of another kind', excluded, (r,p,i) => { i.moderation = 5; }, 'assistant'],
  ['not moderated', save, (r,p,i) => { i.moderation = { moderated: false, display: null }; }, 'assistant'],
  ['outer null', save, (r,p) => { r.future = p.future = null; }],
  ['outer numbers', save, (r,p) => { r.future = 0; p.future = -1; }],
  ['outer telling number', unread, r => { r.expires_at = 0; }],
  ['payload telling number', unread, (r,p) => { p.retention_days = 2; }],
  ['row boolean', unread, r => { r.future = false; }],
  ['payload extra object', unread, (r,p) => { p.future = { text: 'CANARY' }; }],
  ['part extra', unread, (r,p,i,b) => { b.future = 0; }],
  ['part null', save, (r,p,i,b) => { b.future = null; }],
  ['item extra', unread, (r,p,i) => { i.future = 'CANARY'; }],
  ['item null', save, (r,p,i) => { i.future = null; }],
  ['user phase', unread, (r,p,i) => { i.phase = 'final_answer'; }],
  ['user phase of another type', unread, (r,p,i) => { i.phase = { name: 'CANARY' }; }],
  ['user delivery', unread, (r,p,i) => { i.delivery = 'async'; }],
  ['user delivery of another type', unread, (r,p,i) => { i.delivery = { when: 'CANARY' }; }],
  ['user environment', unread, (r,p,i) => { i.file_environment = {}; }],
  ['user moderation', unread, (r,p,i) => { i.moderation = { moderated: true }; }],
  ['unknown part', unread, (r,p,i) => { i.content.push({ type: 'future' }); }],
  ['image', excluded, (r,p,i) => { i.content = [{ type: 'image' }]; }],
  ['rich input', excluded, (r,p,i,b) => { b.text_elements = [{}]; }],
  ['dotted field', unread, r => { r['payload.item.type'] = 'other'; }],
];
for (const [name, expected, change, role = 'user', envelope = false] of cases) test(name, async () => {
  const row = JSON.parse(item('Synthetic text.', 1, role));
  const p = row.payload, i = p.item;
  const result = change(row, p, i, i.content[0]);
  await both(JSON.stringify(result === undefined ? row : result), expected, header(), expected === unread && !envelope);
});

test('malformed bytes keep their original handling', async () => {
  for (const bytes of [Buffer.from('{bad}'), Buffer.from([255])]) {
    assert.deepEqual(parseLine(bytes, { start: 0, end: 1 }), { start: 0, end: 1, reason: 'malformed' });
    await assert.rejects(both(bytes, excluded), /raw_source_invalid/);
  }
});

test('a reply that an earlier version began to send reads the same again', async () => {
  const row = JSON.parse(item('Synthetic text.', 1, 'assistant')); row.payload.item.delivery = 'later';
  const line = Buffer.from(JSON.stringify(row)), bytes = Buffer.concat([Buffer.from(header()), line, Buffer.from('\n')]);
  const start = Buffer.byteLength(header()), end = bytes.length, binding = { sessionId: session, wireSessionId: session, epoch: 0 };
  assert.equal(parseLine(line, { ...binding, start, end }).unread, true);
  assert.equal(parseLine(line, { ...binding, start, end, frozen: true }).message.content, 'Synthetic text.');
  const read = restore => prepareCaptureRecord({ ...binding, client: 'codex', range: { start, end }, generation: 'initial',
    messageOrdinal: 1, selectionState: {}, formatAuthority: { sessionId: session, format: verifyHeader(Buffer.from(header()), session),
      creatorVersion: JSON.parse(header()).payload.cli_version, qualifiedCreatorVersion: null },
    source: { read: (b, o, n, p) => ({ bytesRead: bytes.copy(b, o, p, p + n) }) } }, { identityKey: Buffer.alloc(32) }, false, restore);
  assert.equal((await read()).unread, true);
  const { message } = await read(async () => {});
  assert.equal((await message.readPart({ start: 0, maxUnits: 4000 })).text, 'Synthetic text.');
  await message.close();
});

// What an earlier version left out of a piece, it leaves out again when the piece is repeated.
test('a piece that an earlier version began to send is cut in the same way again', () => {
  const read = (change, frozen) => {
    const row = JSON.parse(item('Synthetic text.')), waits = [];
    change(row.payload, row.payload.item);
    const { reason, unread: left = false } = parseLine(Buffer.from(JSON.stringify(row)),
      { sessionId: session, wireSessionId: session, epoch: 0, start: 0, end: 1, frozen, onUser: value => { waits.push(value); } });
    return [reason, left, waits];
  };
  const parts = (p, i) => { i.content[0].text_elements = [{}]; i.content.push({ type: 'future' }); };
  assert.deepEqual(read(parts, false), ['non_conversation', true, [true]]);
  assert.deepEqual(read(parts, true), ['rich_input', false, [false]]);
  const around = p => { p.type = 'task_complete'; };
  assert.deepEqual(read(around, false), ['non_conversation', false, [true]]);
  assert.deepEqual(read(around, true), ['non_conversation', false, []]);
});

const values = [false, null, 0, '', [], {}, true, 1, 'CANARY', [0], { a: null }];
const isSet = value => !!value && (typeof value !== 'object' || Object.keys(value).length > 0);
const tells = [
  ...'private incognito temporary ephemeral retention expire delete redact forget confidential sensitive hide hidden discard purge moderat retract withh suppress censor'.split(' ')
    .flatMap(word => [word, `is_${word}`, `thread-${word}d`, `${word}Mode`, `chat${word[0].toUpperCase()}${word.slice(1)}`]),
  ...['opt_out', 'optOut', 'optout', 'user-opt-out', 'memoryOptOut', 'opted_out_at'],
  ...['store', 'persist', 'consent'].flatMap(word => [`do_not_${word}`, `never-${word}`, `dont${word[0].toUpperCase()}${word.slice(1)}`]),
  'persistence_disabled', 'consentDenied', 'store-off',
].map(name => [name, isSet]);
const kept = ['store', 'stored', 'persist', 'consent', 'persist_session', 'storeConversation', 'consent_given', 'history-store', 'store_id']
  .map(name => [name, value => value === false]);
const silent = ['turn_moderation_metadata', 'restored', 'thread_restored', 'auth_identity', 'withIdentifier', 'adopt_output', 'opt_output', 'optOuter', 'case_insensitive',
  'persist_extended_history', 'persistExtendedHistory', 'datastore', 'notify'].map(name => [name, () => false]);
// What such a name is set to can say it as well.
const refusals = ['none', 'no', 'never', 'off', 'false', 'deny', 'denied', 'disable', 'disabled', 'revoked', 'withdrawn', 'refused',
  'ephemeral', 'opt-out', 'do_not_keep', 'notGiven', 'Hidden'];
const words = [...refusals.map(value => [value, true]), ...['save-all', 'granted', 'abc', 'nothing_special', 'yes'].map(value => [value, false])]
  .flatMap(([value, says]) => [...['store', 'persistence', 'consentState'].map(name => [name, value, says]),
    ...['persist_extended_history', 'restored', 'mode'].map(name => [name, value, false])]);
test('privacy names and values at the header and hook', () => {
  assert.match(PARSER_REVISION, /^[a-f0-9]{64}$/);
  for (const value of values) assert.equal(set(value), isSet(value));
  const cases = [...tells, ...kept, ...silent].flatMap(([name, active]) => values.map(value => [name, value, active(value)]));
  for (const [name, value, says] of [...cases, ...words]) {
    const what = name + ' ' + JSON.stringify(value);
    assert.equal(telling(name, value), says, what);
    const input = { hook_event_name: 'Stop', session_id: session, transcript_path: '/synthetic/file', [name]: value };
    assert.equal(tellingInput(input), says, what);
    for (const top of [true, false]) {
      const row = JSON.parse(header());
      (top ? row : row.payload)[name] = value;
      const verify = () => verifyHeader(Buffer.from(JSON.stringify(row)), session);
      if (says) assert.throws(verify, error => { clean(error); return error.formatProblem === true; }, what);
      else verify();
    }
  }
});

const fixtures = new URL('./fixtures/', import.meta.url);
const read = name => readFileSync(new URL(name, fixtures), 'utf8');
test('native transcript messages and supported answer layouts', async () => {
  for (const name of readdirSync(fixtures).filter(name => name.endsWith('.jsonl') && !name.includes('unknown'))) {
    const lines = read(name).trimEnd().split('\n');
    for (const line of lines) {
      const { payload: p } = JSON.parse(line), i = p?.item;
      const message = p?.type === 'item_completed' && ['UserMessage','AgentMessage'].includes(i?.type) &&
        !i.moderation?.moderated && !i.moderation?.display;
      const result = await both(line, message ? save : excluded, lines[0] + '\n');
      if (message) assert.deepEqual(result, [i.type === 'UserMessage' ? 'user' : 'assistant', i.content.map(b => b.text).join('')]);
    }
  }
  const sequence = read('answer-0.179.0-sequence.jsonl').trimEnd().split('\n').map(JSON.parse);
  for (const shape of JSON.parse(read('answer-fields.json'))) {
    const head = structuredClone(sequence[0]);
    head.payload.cli_version = shape.version;
    let count = 0;
    for (const row of structuredClone(sequence)) {
      const p = row.payload;
      if (p.type !== 'item_completed') continue;
      for (const key of Object.keys(p)) if (!shape.payloadKeys.includes(key)) delete p[key];
      const i = p.item;
      if (i.type === 'AgentMessage') for (const key of Object.keys(i)) if (!shape.replyKeys.includes(key)) delete i[key];
      if (i.moderation) {
        const step = i.content[0].text.split(' ').at(-1).slice(0, -1);
        const fields = shape.moderation[step];
        if (!fields) delete i.moderation;
        else for (const key of Object.keys(i.moderation)) if (!fields.includes(key)) delete i.moderation[key];
      }
      const result = await both(JSON.stringify(row), i.moderation?.moderated || i.moderation?.display ? excluded : save,
        JSON.stringify(head) + '\n');
      if (Array.isArray(result)) count++;
    }
    assert.equal(count, shape.answers.sequence, shape.version);
  }
});
