import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCard, query, readSet, seed } from './fixtures/amendment-read.mjs';

for (const kind of ['memory', 'sqlite']) {
  for (const amendments of [undefined, false]) {
    for (const raw of [false, true]) {
      test(`${kind} amendments=${amendments} raw=${raw} hides stored changes`, async t => {
        const { service } = await seed(t, kind, 'none');
        const result = await service(amendments).readContext(readSet, { ...query, raw });
        if (raw) assert.ok(result.assembly.items.some(item => item.layer === 'Raw'));
        assert.ok(result.assembly.items.some(item => item.ref.type === 'card' && item.body.includes('opens at 8')));
        checkCard(result);
      });
    }
  }
  for (const scenario of ['none', 'primary']) {
    test(`${kind} amendments=true forget=${scenario} preserves card output`, async t => {
      const { service } = await seed(t, kind, scenario);
      const { assembly } = await service(true).readContext(readSet, { ...query, raw: false });
      // Store-specific ids and signed fences vary on each open.
      const bare = 'Workshop hours\nWorkshop hours\n\nThe workshop opens at 8 on weekdays.';
      assert.deepEqual(assembly.items.map(({ ref: { id, f, ...ref }, ...item }) => ({ ...item, ref })), [{
        ref: { type: 'card', ns: 0, rev: scenario === 'none' ? 2 : 3, bodyRev: 1 }, rank: 1,
        metadata: { state: 'active', support: {}, origin: 'router' }, sourcesComplete: false,
        ...(scenario === 'none' ? {
          body: bare + '\n\n2025-01-02: The workshop now opens at noon and closes at 5 p.m.\n' +
            'These amendments are later changes and take precedence over the card text.',
          sources: [{ index: 0, date: '2025-01-02', role: 'user', excerpt: 'Doors now open at noon.' }],
        } : { body: bare, sources: [], sourceAccess: 'unsupported' }),
      }]);
    });
  }
}
