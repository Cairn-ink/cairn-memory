import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { readable as readableBy } from '../qualification.mjs';
import { formatFixture } from './format-fixtures.mjs';

const fixtures = new URL('./fixtures/', import.meta.url);
for (const name of await readdir(fixtures)) {
  if (!name.startsWith('binary-')) continue;
  test('stored and refreshed schemas are readable for ' + name, async () => {
    const version = name.slice(7);
    assert.equal(readableBy(JSON.parse(await readFile(new URL(name + '/format.json', fixtures))), version), true);
    assert.equal(readableBy(await formatFixture(version), version), true);
  });
}

const version = '0.180.0-alpha.28', base = await formatFixture(version), readable = evidence => readableBy(evidence, version);
// `other` tells what becomes of a value that can also have another form: false for what we
// read, true for what we write ourselves and for a list that has more kinds than ours.
function exercise(label, document, parent, key, { optional = false, other = false, nullable = true } = {}) {
  test(label + '.' + key, () => {
    const defs = document === base.appServer ? document : document.definitions ??= {};
    const prefix = document === base.appServer ? '#/definitions/v2/' : '#/definitions/';
    const ref = { $ref: prefix + 'Wrapped' };
    const original = parent[key], strange = { type: original.type === 'boolean' ? 'string' : 'boolean' };
    try {
      delete parent[key];
      assert.equal(readable(base), optional, 'absent');
      parent[key] = { type: 'integer' };
      assert.equal(readable(base), false, 'wrong type');
      parent[key] = ref;
      assert.equal(readable(base), false, 'missing definition');
      defs.Wrapped = { allOf: [ref] };
      assert.equal(readable(base), false, 'cycle');
      defs.Wrapped = original;
      assert.equal(readable(base), true, 'reference');
      const tag = ['hook_event_name', 'hookEventName', 'type', 'ThreadHistoryMode'].includes(key);
      const note = { description: 'Synthetic note.', minLength: 1 };
      for (const wrapper of [{ allOf: [original] }, { allOf: [note, { allOf: [original] }] }, { allOf: [original, original] },
        { anyOf: [{ anyOf: [original] }] }, { oneOf: [original, false] }, { allOf: [ref, true] }]) {
        parent[key] = wrapper;
        assert.equal(readable(base), true, JSON.stringify(wrapper));
      }
      if (!tag || key === 'ThreadHistoryMode') for (const wrapper of [{ anyOf: [{ type: 'null' }, original] }, { oneOf: [original, { type: 'null' }] }]) {
        parent[key] = wrapper;
        assert.equal(readable(base), nullable, JSON.stringify(wrapper));
      }
      for (const wrapper of [{ anyOf: [original, { type: 'integer' }] }, { oneOf: [{ allOf: [strange] }, ref] },
        { anyOf: [original, { $ref: prefix + 'Missing' }] }]) {
        parent[key] = wrapper;
        assert.equal(readable(base), other, JSON.stringify(wrapper));
      }
      // Only null, or nothing at all.
      for (const wrapper of [{ type: 'null' }, { allOf: [original, { type: 'integer' }] }]) {
        parent[key] = wrapper;
        assert.equal(readable(base), optional, JSON.stringify(wrapper));
      }
      for (const wrapper of [{ anyOf: [{ type: 'null' }, strange] }, { anyOf: 'none' }, { allOf: 'none' }, {}]) {
        parent[key] = wrapper;
        assert.equal(readable(base), false, JSON.stringify(wrapper));
      }
      if (original.type && !original.enum && original.const === undefined) {
        parent[key] = { ...original, type: [original.type, 'null'].flat() };
        assert.equal(readable(base), nullable, 'nullable');
        parent[key] = { ...original, type: [original.type, 'null', 'integer'].flat() };
        assert.equal(readable(base), other, 'type list');
      }
      if (tag) {
        parent[key] = { enum: ['other'], type: 'string' };
        assert.equal(readable(base), false, 'wrong tag');
        const value = key === 'ThreadHistoryMode' ? 'paginated' : original.const ?? original.enum[0];
        for (const both of [{ enum: [value, 'other'] }, { anyOf: [{ const: value }, { enum: ['other'] }] }]) {
          parent[key] = both;
          assert.equal(readable(base), other, JSON.stringify(both));
        }
      }
    } finally {
      parent[key] = original;
      delete defs.Wrapped;
    }
  });
}
for (const [event, extra] of [['session-start', ['source']], ['user-prompt-submit', ['prompt', 'turn_id', 'agent_id', 'agent_type']],
  ['stop', ['turn_id']], ['pre-compact', ['turn_id', 'agent_id', 'agent_type']]]) {
  const doc = base.hooks[event + '.command.input'];
  for (const key of ['hook_event_name', 'session_id', 'cwd', 'transcript_path', ...extra]) {
    exercise(event, doc, doc.properties, key);
  }
  // Our hooks look at these wherever they appear.
  for (const key of ['source', 'agent_id', 'agent_type'].filter(name => !extra.includes(name))) test(event + ' with ' + key, () => {
    try {
      for (const [schema, expected] of [[{ type: 'string' }, true], [{ type: ['string', 'null'] }, true], [{ type: 'null' }, true],
        [{ type: 'object' }, false], [{ type: ['string', 'object'] }, false]]) {
        doc.properties[key] = schema;
        assert.equal(readable(base), expected, JSON.stringify(schema));
      }
    } finally { delete doc.properties[key]; }
    assert.equal(readable(base), true);
  });
}
const prompt = base.hooks['user-prompt-submit.command.output'];
exercise('prompt output', prompt, prompt.properties, 'hookSpecificOutput', { other: true });
for (const key of ['hookEventName', 'additionalContext']) {
  exercise('prompt output', prompt, prompt.definitions.UserPromptSubmitHookSpecificOutputWire.properties, key, { other: true });
}
const start = base.hooks['session-start.command.output'];
exercise('start output', start, start.properties, 'systemMessage', { other: true });
const app = base.appServer;
const variant = (schema, tag) => schema.oneOf.find(v => v.properties.type.enum.includes(tag)).properties;
for (const [name, tag, keys] of [['ThreadItem', 'userMessage', ['type', 'id', 'content']],
  ['ThreadItem', 'agentMessage', ['type', 'id', 'text', 'phase', 'delivery']], ['UserInput', 'text', ['type', 'text']]]) {
  const props = variant(app[name], tag);
  for (const key of keys) exercise(tag, app, props, key, { optional: ['phase', 'delivery'].includes(key) });
  if (tag === 'userMessage') exercise('content', app, props.content, 'items', { other: true });
}
exercise('moderation', app, app.AgentMessageModeration.properties, 'moderated', { nullable: false });
for (const name of ['ThreadItem', 'UserInput', 'ThreadHistoryMode']) exercise('app', app, app, name, { other: true });

test('unrelated schema changes leave the contract intact', () => {
  const e = structuredClone(base);
  const stop = e.hooks['stop.command.input'];
  stop.properties.hook_event_name = { enum: ['Stop'] };
  e.hooks['session-start.command.input'].properties.source = { enum: ['other'], type: 'string' };
  stop.properties.extra = { $ref: '#/definitions/Missing' };
  stop.properties.cwd = { type: ['null', 'string'], description: 'new', default: null };
  stop.properties = Object.fromEntries(Object.entries(stop.properties).reverse());
  e.appServer.NewType = {};
  e.appServer.ThreadItem.oneOf.reverse().push({ type: 'integer' });
  e.appServer.ThreadItem.title = 'other';
  variant(e.appServer.ThreadItem, 'agentMessage').phase = { type: 'null' };
  assert.equal(readable(e), true);
  stop.properties.hook_event_name.enum.push('Other');
  assert.equal(readable(e), false);
});

test('each variant must provide its own fields and content must admit text', () => {
  const e = structuredClone(base);
  const user = variant(e.appServer.ThreadItem, 'userMessage');
  user.content.items = { type: 'object', properties: { type: { const: 'image' }, text: { type: 'string' } } };
  assert.equal(readable(e), false);
  user.content.items = { anyOf: [user.content.items, { $ref: '#/definitions/v2/UserInput' }] };
  assert.equal(readable(e), true);
  e.appServer.ThreadItem.oneOf.push({ properties: { id: user.id } });
  const { id } = user;
  delete user.id;
  assert.equal(readable(e), false);
  // The parts of one variant can stand apart. A second form of our own kind has to be readable too.
  const variants = e.appServer.ThreadItem.oneOf, whole = variants.find(v => v.properties.type?.enum.includes('userMessage'));
  variants[variants.indexOf(whole)] = { allOf: [whole, { properties: { id } }] };
  assert.equal(readable(e), true);
  variants.push({ ...whole, properties: { ...whole.properties, id: { type: 'integer' } } });
  assert.equal(readable(e), false);
});

// The mark that hides a reply, in forms in which the reader would hide ordinary replies as well.
const flag = (moderated, required = ['moderated']) => ({ type: 'object', required, properties: { moderated } }), simple = flag({ type: 'boolean' });
const others = [{ type: 'boolean' }, { ...simple, type: ['object', 'boolean', 'null'] }, { type: 'object' }, {}, { $ref: '#/definitions/v2/Missing' },
  flag({ type: 'boolean' }, []), ...[{ type: ['boolean', 'null'] }, { anyOf: [{ type: 'boolean' }, { type: 'null' }] }, { type: 'string' }, { type: 'null' }, {}]
    .map(moderated => flag(moderated))];
test('a reply says itself that it is hidden', () => {
  const reply = variant(app.ThreadItem, 'agentMessage'), original = reply.moderation, [mark] = original.anyOf;
  try {
    for (const [schema, expected] of [[mark, true], [simple, true], [{ allOf: [mark] }, true], [{ ...original, default: null }, true],
      ...[...others, original.anyOf[1]].map(schema => [schema, false]), ...others.map(schema => [{ anyOf: [original, schema] }, false])]) {
      reply.moderation = schema;
      assert.equal(readable(base), expected, JSON.stringify(schema));
    }
    delete reply.moderation;
    reply.review = original;
    assert.equal(readable(base), false, 'another name');
  } finally {
    delete reply.review;
    reply.moderation = original;
  }
  assert.equal(readable(base), true);
});

test('only a Codex from before the mark for hidden replies may lack it', async () => {
  const older = await formatFixture('0.167.2'), reply = variant(older.appServer.ThreadItem, 'agentMessage');
  assert.equal(reply.moderation, undefined);
  for (const [name, expected] of [['0.157.1', true], ['0.168.0', true], ['0.168.9', true], ['0.169.0', false], ['0.169.0-alpha.1', false],
    ['0.180.0', false], ['1.0.0', false], [undefined, false], ['unknown', false]]) {
    assert.equal(readableBy(older, name), expected, name);
    assert.equal(readableBy(base, name), true, name);
  }
  // Where it has one, we have to be able to read it.
  for (const [schema, expected] of [[simple, true], [{ type: 'null' }, true], ...others.map(other => [other, false])]) {
    reply.moderation = schema;
    assert.equal(readableBy(older, '0.168.0'), expected, JSON.stringify(schema));
  }
});
