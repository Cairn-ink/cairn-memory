import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryService } from '../../../packages/core/src/service/index.mjs';
import { createMemoryAdapter } from '../../../packages/adapter-memory/src/index.mjs';
import { openSqliteAdapter } from '../../../packages/adapter-sqlite/src/adapter.mjs';

export const scope = { owner: 'owner', namespace: 'personal\0' };
export const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
export const query = { query: 'Workshop', types: ['card'], intent: 'current', semantic: false };
export const body = 'The workshop opens at 8 on weekdays.';
export const quote = 'Doors now open at noon.';
const detail = 'It also closes at five.';
const sentence = 'The workshop now opens at noon and closes at 5 p.m.';
const other = 'The library lends umbrellas.';
const day = Date.UTC(2025, 0, 1);
const editor = { kind: 'web', client: null, sessionId: null };
const clock = {
  nowMs: () => day, monotonicMs: () => performance.now(),
  sha256Hex: text => createHash('sha256').update(text).digest('hex'),
  hmacHex: (key, text) => createHmac('sha256', key).update(text).digest('hex'),
};

export function checkCard(output, hasBody = true) {
  const text = JSON.stringify(output);
  if (hasBody) assert.ok(text.includes(body), text);
  assert.ok(!text.includes(sentence), text);
  assert.ok(!text.includes(quote), text);
}

export async function seed(t, kind, scenario) {
  const directory = mkdtempSync(join(tmpdir(), 'cards-'));
  const database = join(directory, 'store.sqlite');
  const capabilities = { documentCards: true, contextRead: true, contextRawRead: true };
  const storage = kind === 'memory' ? createMemoryAdapter({ capabilities: { ...capabilities, rawArchive: true } })
    : await openSqliteAdapter(database, { capabilities });
  let closed = false;
  async function close() {
    if (!closed) await storage.close?.();
    closed = true;
  }
  t.after(async () => {
    await close();
    rmSync(directory, { recursive: true, force: true });
  });
  let cardId;
  const model = {
    model: 'fixture', contextWindow: 32768, countTokens: () => 1,
    async call() { return { items: [] }; },
    async detectChanges({ input }) {
      assert.ok(input.includes(quote) && input.includes(detail));
      return { changes: [{ card_id: cardId, quote, new_value: sentence }] };
    },
    async verifyChange() { return { applies: true, line: quote }; },
  };
  function service(amendments) {
    return createMemoryService({
      storage, clock, gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 }, model,
      config: { documentCards: { enabled: true, ...(amendments !== undefined && { amendments }) } },
      embedder: { model: 'fixture', dimensions: 2, async embed(texts) { return texts.map(() => Float32Array.of(1, 0)); } },
      documentCardSessionKey: ({ client, sessionId }) => storage.hashSessionKey?.(scope, client, sessionId) ?? sessionId,
      contextReadCounter: { count: text => Math.ceil(text.length / 8) }, contextReadFormat: JSON.stringify,
    });
  }
  const api = service(true);
  async function capture(clientApi, sessionId, eventId, messages, options) {
    const event = { client: 'client', sessionId, eventId };
    assert.equal((await clientApi.enqueueCapture(scope, { ...event, messages })).status, 'accepted');
    const result = await clientApi.runCapture(scope, event, options);
    assert.equal(result.status, 'done', result.code);
    return result.result;
  }
  const turn = (id, content, occurredAtMs) => ({ id, content, role: 'user', occurredAtMs });
  const plan = await capture(api, 'plan', 'plan', [turn('plan', 'Workshop hours\n\n' + body, day)], { document: true });
  cardId = plan.cards[0].id;
  const target = { primary: quote, secondary: detail, unrelated: other, later: other }[scenario];
  const saved = target && await api.save(scope, target, editor);
  await capture(api, 'change', 'change', [turn('update', quote, day + 86400000), turn('detail', detail, day + 86400000)]);
  const before = await api.readContext(readSet, { ...query, raw: false });
  assert.ok(before.assembly.items[0].body.includes(sentence), JSON.stringify(before));
  assert.ok(JSON.stringify(before.assembly).includes(quote));
  if (scenario === 'later') {
    await capture(service(false), 'change', 'library', [turn('library', other, day + 86400001)]);
  }
  if (saved) {
    assert.equal(saved.status, 'saved');
    assert.equal((await api.forget(scope, saved.item.id, editor)).status, 'forgotten');
    assert.equal((await api.read(scope, { type: 'memory', id: saved.item.id })).status, 'not_found');
  }
  return { service, cardId, database, close };
}
