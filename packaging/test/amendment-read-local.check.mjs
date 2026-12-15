import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { openLocalService, serveStdio } from '../core-local/host.mjs';
import { snapshotKey } from './fixtures/local-host-wire-replay.mjs';
import { body, checkCard, query, scope, seed } from './fixtures/amendment-read.mjs';

for (const scenario of ['primary', 'secondary', 'unrelated', 'later', 'none']) {
  test(`local card reads hide stored changes after reopen, forget=${scenario}`, async t => {
    const { database, cardId, close } = await seed(t, 'sqlite', scenario);
    await close();
    const options = { owner: scope.owner, database };
    const runtime = await openLocalService(options);
    const input = new PassThrough(), output = new PassThrough();
    const replies = createInterface({ input: output })[Symbol.asyncIterator]();
    const serving = serveStdio(input, output, options, { shared: { runtime, async authorize() {} } });
    t.after(async () => {
      input.end();
      await serving;
      output.end();
      await runtime.close();
    });
    let id = 0;
    async function call(name, args) {
      input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      const reply = JSON.parse((await replies.next()).value);
      assert.equal(reply.id, id);
      assert.equal(reply.result?.isError, false, JSON.stringify(reply));
      return reply.result;
    }
    const context = await call('read_memory_context', query);
    const candidates = await call('find_memory_candidates', query);
    const refs = JSON.parse(candidates.content[0].text).value.items.map(item => item.ref);
    assert.equal(refs.length, 1);
    const evidence = await call('fetch_memory_candidate_evidence', { refs, intent: 'current' });
    const replay = await call('fetch_memory_candidate_evidence', { snapshot: context._meta[snapshotKey] });
    // There is no standalone card tool. Exercise the card API on the same host.
    checkCard(await runtime.service.readCard(scope, cardId));
    checkCard(candidates, false); // Only ranks and references are returned.
    checkCard(evidence);
    checkCard(replay);
    const items = JSON.parse(context.content[0].text).value.items;
    assert.ok(items.some(item => item.ref.type === 'card' && item.body.includes(body)));
    checkCard(context);
  });
}
