import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseLine, verifyHeader, QUALIFIED_CREATORS } from '../parser.mjs';
import { fingerprint, KNOWN_FORMATS } from '../qualification.mjs';
import { KNOWN_FORMATS as local } from '../../../packaging/core-local/capture-codex-qualification.mjs';
import { prepareRawRecord } from '../../client/raw/message.mjs';

const read = name => readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');
const table = JSON.parse(read('answer-fields.json'));
const digest = name => createHash('sha256').update(readFileSync(
  new URL('../../../scripts/probe-codex-' + name + '.mjs', import.meta.url))).digest('hex');

test('native fingerprints and creator seeds cover one another', () => {
  assert.deepEqual(local, KNOWN_FORMATS);
  assert.equal(table.length, 29);
  assert.deepEqual(QUALIFIED_CREATORS.slice(9), table.map(row => row.version));
  const formats = new Set();
  for (const row of table) {
    assert.equal(row.rolloutSha256, digest('rollout'));
    assert.equal(row.answerFieldsSha256, digest('answer-fields'));
    assert.match(row.binarySha256, /^[a-f0-9]{64}$/);
    assert.equal(Object.keys(row.rollout).length, 8);
    assert.deepEqual(Object.keys(row.answers), ['plain','commentary','sequence']);
    assert.ok(KNOWN_FORMATS.includes(row.fingerprint));
    if (!formats.has(row.fingerprint)) {
      const version = row.version === '0.167.1' ? '0.167.2' : row.version;
      assert.equal(fingerprint(JSON.parse(read('binary-' + version + '/format.json'))), row.fingerprint);
      formats.add(row.fingerprint);
    }
  }
  // The last entry is no format. It is the digest of the rule that says which fields are read.
  assert.deepEqual([...formats], KNOWN_FORMATS.slice(4, -1));
});

const clean = value => assert.doesNotMatch(JSON.stringify(value), /CANARY/);
function exact(value, keys) {
  assert.deepEqual(Reflect.ownKeys(value).sort(), keys.sort());
}
// `previous`: what the previous local engine makes of a record that is left out now.
async function both(header, line, observe = () => {}, previous = undefined) {
  const meta = JSON.parse(header).payload;
  const sessionId = meta.id, format = verifyHeader(Buffer.from(header), sessionId);
  const bytes = Buffer.from(header + '\n' + line + '\n');
  const start = Buffer.byteLength(header) + 1, end = bytes.length;
  const binding = { sessionId, wireSessionId: sessionId, epoch: 0 };
  const source = { read: (buf, off, size, pos) => {
    observe(pos === start);
    return { bytesRead: bytes.copy(buf, off, pos, pos + size) };
  } };
  async function decision(parse) {
    try { return await parse(); }
    catch (error) {
      clean([error, error.message, error.stack]);
      if (error.message !== 'unsupported_format') throw error;
      return error.message;
    }
  }
  const cloud = await decision(() => {
    const result = parseLine(Buffer.from(line), { ...binding, start, end });
    clean(result);
    if (result.message) {
      exact(result, ['start','end','content','normalizedUnits','submittedUnits','truncated','message',
        ...(JSON.parse(line).timestamp ? ['occurred_at'] : [])]);
      exact(result.message, ['id','role','content']);
    } else exact(result, ['start','end','reason', ...(result.unread ? ['unread'] : [])]);
    if (result.unread) return left;
    return result.reason ?? [result.message.role, result.message.content];
  });
  const raw = await decision(async () => {
    const result = await prepareRawRecord({ ...binding, client: 'codex', source, range: { start, end },
      generation: 'initial', messageOrdinal: 1, selectionState: {},
      formatAuthority: { sessionId, format, creatorVersion: meta.cli_version, qualifiedCreatorVersion: null } },
    { identityKey: Buffer.alloc(32) });
    try {
      const part = await result.message?.readPart({ start: 0, maxUnits: 4000 });
      clean([result, part]);
      exact(result.nextSelectionState, []);
      if (result.message) {
        exact(result, ['disposition','message','nextSelectionState']);
        exact(result.message, ['metadata','readPart','close']);
        exact(result.message.metadata, ['id','role','occurredAt','messageOrdinal','totalUnits','totalBytes',
          'sourceIdentity','contentIdentity']);
        exact(part, ['start','end','text']);
      } else exact(result, ['disposition','reason','nextSelectionState','sourceIdentity']);
      return result.reason ?? [result.message.metadata.role, part.text];
    } finally { await result.message?.close(); }
  });
  assert.deepEqual(raw, previous ?? cloud);
  return cloud;
}

for (const [name, steps] of Object.entries({
  plain: ['plain'], commentary: ['commentary'], sequence: ['before','block','positive','negative','scored','after'],
})) test('native 0.179.0 ' + name, async () => {
  const lines = read('answer-0.179.0-' + name + '.jsonl').trimEnd().split('\n');
  const messages = [];
  for (const line of lines) {
    const result = await both(lines[0], line);
    if (Array.isArray(result)) messages.push(result);
    else assert.equal(result, 'non_conversation');
  }
  assert.deepEqual(messages, steps.flatMap(step => [
    ['user', 'Synthetic question ' + step + '.'],
    ...(step === 'commentary' ? [['assistant', 'Synthetic progress.']] : []),
    ...(['block','positive'].includes(step) ? [] : [['assistant', 'Synthetic answer ' + step + '.']]),
  ]));
});

const header = JSON.stringify({ type: 'session_meta', payload: {
  id: 'session', cli_version: '0.167.2', source: 'cli', history_mode: 'paginated',
} });
const save = ['assistant','Synthetic answer.'], skip = 'non_conversation', refuse = 'unsupported_format', left = 'left out';
function cell(name, expected, item = {}, payload = {}, type = 'event_msg', previous = expected === left ? refuse : undefined) {
  const line = JSON.stringify({ type, payload: { type: 'item_completed', thread_id: 'session', turn_id: 'turn',
    item: { type: 'AgentMessage', moderation: item.moderation, id: 'item', content: [{ type: 'Text', text: expected === save ? save[1] : 'TEXT_CANARY' }],
      ...item }, ...payload } });
  test(name, async () => assert.deepEqual(await both(header, line, undefined, previous), expected));
}
const display = { mode: 'block', reason: 'BLOCK_CANARY' };
const scores = [{ labels: ['LABEL_CANARY'], scores: { SCORE_CANARY: 0.5 } }];
for (const [name, moderation, expected] of [
  ['absent', undefined, save],
  ['null', null, save],
  ['false', { moderated: false }, save],
  ['false with null display', { moderated: false, display: null }, save],
  ['false with false display', { moderated: false, display: false }, skip],
  ['false with zero display', { moderated: false, display: 0 }, skip],
  ['false with empty display', { moderated: false, display: '' }, skip],
  ['false with null scores', { moderated: false, promptWellbeingResults: null }, save],
  ['false with scores', { moderated: false, promptWellbeingResults: scores }, save],
  ['false with invalid scores', { moderated: false, promptWellbeingResults: 'SCORE_CANARY' }, save],
  ['false with display', { moderated: false, display }, skip],
  ['false with unknown key', { moderated: false, UNKNOWN_CANARY: null }, skip],
  ['true', { moderated: true }, skip],
  ['true with display', { moderated: true, display }, skip],
  ['empty object', {}, skip],
  ['only null display', { display: null }, skip],
  ['string flag', { moderated: 'false' }, skip],
  ['numeric flag', { moderated: 0 }, skip],
  ['string', 'STRING_CANARY', skip],
  ['empty string', '', skip],
  ['number', 0, skip],
  ['bare false', false, skip],
  ['empty array', [], skip],
  ['bare true', true, skip],
  ['array of objects', [{ moderated: false }], skip],
]) cell('moderation ' + name, expected, { moderation });

cell('zero token count', save, {}, { content_token_count: 0 });
cell('token count ignored', save, {}, { content_token_count: 'COUNT_CANARY' });
const hidden = { moderation: { moderated: true } };
const replaced = { moderation: { moderated: false, display } };
cell('hidden NUL', skip, { ...hidden, content: [{ type: 'Text', text: 'TEXT_CANARY\0' }] });
cell('replaced NUL', skip, { ...replaced, content: [{ type: 'Text', text: 'TEXT_CANARY\0' }] });
cell('hidden before phase', skip, { ...hidden, phase: 'PHASE_CANARY' });
cell('hidden before content', skip, { ...hidden, content: [{ type: 'PART_CANARY' }] });
cell('hidden before id', skip, { ...hidden, id: null });
const user = { type: 'UserMessage', content: [{ type: 'text', text: 'USER_CANARY' }] };
const question = ['user','Synthetic question.'], asked = { type: 'UserMessage', content: [{ type: 'text', text: question[1] }] };
cell('user null moderation ignored', question, { ...asked, moderation: null });
cell('user false moderation left out', left, { ...user, moderation: { moderated: false } });
cell('unknown user key', left, { ...user, extra: 'KEY_CANARY' });
cell('unknown reply key', left, { extra: 'KEY_CANARY' });
cell('unknown reply key before moderation', skip, { ...hidden, extra: 'KEY_CANARY' });
cell('unknown payload key', left, {}, { extra: 'KEY_CANARY' });
cell('unknown event', left, {}, { type: 'EVENT_CANARY' }, undefined, skip);
// Synthetic from 0.179.0 protocol.rs RawResponseCompletedEvent and GuardianResponseAttribution.
// The offline service cannot originate a Guardian response.
test('guardian raw response excluded', async () => {
  const payload = { type: 'raw_response_completed', response_id: 'RESPONSE_CANARY',
    guardian: { parent_turn_id: 'TURN_CANARY', model: 'MODEL_CANARY', incomplete_error: false },
    token_usage: null, usage_metadata: null };
  assert.equal(await both(header, JSON.stringify({ type: 'event_msg', payload })), skip);
});
test('dynamic tools excluded', async () => {
  assert.equal(await both(header, JSON.stringify({ type: 'dynamic_tools_updated', payload: { tools: ['TOOL_CANARY'] } })), skip);
});

// Synthetic remote fields from the public MessageFileEnvironment struct.
const remote = { environmentId: 'ID_CANARY', cwd: 'CWD_CANARY', workspaceRoots: ['ONE_CANARY','TWO_CANARY'] };
for (const [name, file_environment] of [
  ['absent', undefined], ['null', null], ['full', remote], ['unknown key', { ...remote, EXTRA_CANARY: true }],
  ['missing cwd', { environmentId: remote.environmentId, workspaceRoots: remote.workspaceRoots }],
  ['string', 'PATH_CANARY'], ['number', 1], ['false', false], ['array', ['PATH_CANARY']],
]) cell('file_environment ' + name, save, { file_environment });
cell('file_environment hidden', skip, { ...hidden, file_environment: remote });
cell('file_environment replaced', skip, { ...replaced, file_environment: remote });
cell('file_environment zero token count', save, { file_environment: remote }, { content_token_count: 0 });
cell('file_environment visible', save, { moderation: { moderated: false }, file_environment: remote });
cell('file_environment user left out', left, { ...user, file_environment: remote });
cell('file_environment user null ignored', question, { ...asked, file_environment: null });
cell('file_environment sibling left out', left, { file_environment: remote, extra: 'KEY_CANARY' });

test('hidden text never reaches scratch', async t => {
  const original = process.env.TMPDIR;
  const dir = mkdtempSync(join(tmpdir(), 'scratch-'));
  process.env.TMPDIR = dir;
  t.after(() => {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    rmSync(dir, { recursive: true });
  });
  for (const [moderation, visible] of [[{ moderated: false }, true], [hidden.moderation, false], [replaced.moderation, false]]) {
    const text = visible ? save[1] : 'TEXT_CANARY';
    const line = JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'session',
      turn_id: 'turn', item: { type: 'AgentMessage', moderation, id: 'item', content: [{ type: 'Text', text }] } } });
    let reads = 0, found = false;
    function scan(folder) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (/held|sealed|untouched|^a89/i.test(entry.name)) continue;
        const path = join(folder, entry.name);
        if (entry.isDirectory()) scan(path);
        // The scratch file loses its name as soon as it is open.
        assert.ok(!entry.isFile());
      }
    }
    // Only Linux shows the files that this process has open.
    const open = '/proc/self/fd/', linux = process.platform === 'linux';
    function scanOpen() {
      for (const fd of readdirSync(open)) {
        let path;
        try { path = readlinkSync(open + fd); } catch { continue; } // The list itself is closed by now.
        if (!path.startsWith(dir) || !statSync(open + fd).isFile()) continue;
        const data = readFileSync(open + fd);
        if (data.includes(text) || data.includes(Buffer.from(text, 'utf16le'))) found = true;
      }
    }
    assert.deepEqual(await both(header, line, atStart => {
      if (atStart) reads++;
      scan(dir);
      if (linux) scanOpen();
    }), visible ? save : skip);
    assert.equal(reads, 2); // Initial parse and source verification.
    assert.equal(found, visible && linux);
  }
});
