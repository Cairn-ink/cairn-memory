import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { DEFAULT_MODEL, EXPERIMENTAL_EXTRACTION_MODEL, LUNA_EXTRACTION_MODEL } from '../profiles.mjs';

const loadRunner = () => import('../../../evaluations/consolidate-runner.mjs');
const read = file => JSON.parse(readFileSync(file, 'utf8'));

test('frozen clusters are reproducible and have distinct memory identities', async () => {
  const { buildConsolidateClusters } = await loadRunner();
  const clusters = buildConsolidateClusters();
  assert.deepEqual(clusters, buildConsolidateClusters());
  assert.deepEqual(clusters.map(cluster => cluster.memories.length), [5, 5, 5, 5, 8, 8, 8, 8, 12, 12, 12, 12]);
  const ids = clusters.flatMap(cluster => cluster.memories.map(memory => memory.id));
  assert.equal(new Set(ids).size, 100);
  assert.equal(createHash('sha256').update(JSON.stringify(clusters)).digest('hex'), '3337996b4627f4ba7d738a7cb5c82e558a590fcb2d35b1fb4741cd8239e39286');
});

test('the default CLI dry run writes two blind cards per fixture and a separate label key', async t => {
  const { main, buildConsolidateClusters } = await loadRunner();
  const workspace = createTestWorkspace(t);
  const fetched = t.mock.method(globalThis, 'fetch', () => assert.fail('dry run used the network'));
  const env = { get OPENAI_API_KEY() { assert.fail('dry run read a live key'); } };
  const output = await main(['--out-dir', join(workspace.path, 'dry')], env);
  const repeat = await main(['--out-dir', join(workspace.path, 'repeat')], env);
  assert.equal(output.ok, true, JSON.stringify(output));
  assert.equal(repeat.ok, true, JSON.stringify(repeat));
  assert.equal(fetched.mock.callCount(), 0);
  assert.equal(output.mode, 'dry');
  assert.equal(output.clusters, 12);
  assert.equal(output.passed, 24);
  const raw = read(output.files.results);
  const packets = read(output.files.packets).packets;
  const labels = read(output.files.key).key;
  assert.equal(raw.reservedUsd, 0.343776);
  assert.equal(raw.results.length, 24);
  assert.ok(raw.results.every(row => row.validation === 'passed' && row.rawOutput.currentState.length === 1 &&
    row.latencyMs >= 0 && row.usage.requestCount === 2 && row.usage.observedOutputTokens > 0 &&
    row.usage.requests.every(request => request.model === row.model)));
  assert.deepEqual(packets.map(packet => packet.clusterId).sort(), buildConsolidateClusters().map(cluster => cluster.id).sort());
  for (const packet of packets) {
    const mapping = labels.find(row => row.clusterId === packet.clusterId).labels;
    assert.deepEqual(packet.cards.map(({ label }) => mapping[label]).sort(), [DEFAULT_MODEL, EXPERIMENTAL_EXTRACTION_MODEL]);
    assert.ok(packet.cards.every(card => typeof card.card === 'string' && card.card.includes('[')));
  }
  assert.doesNotMatch(readFileSync(output.files.packets, 'utf8'), /gpt-|reservedUsd|latencyMs|rawOutput/);
  const seen = new Set(packets.flatMap(packet => packet.cards.map(card => card.label)));
  assert.equal(seen.size, 24);
  assert.ok(read(repeat.files.packets).packets.every(packet => packet.cards.every(card => !seen.has(card.label))));
});

test('live budget reserves complete arms before transport and redacts a reflected key', async t => {
  const { main, runConsolidateEvaluation } = await loadRunner();
  const workspace = createTestWorkspace(t);
  const apiKey = 'synthetic-reflected-provider-credential';
  let calls = 0;
  const fetchImpl = async (url, { body }) => {
    calls++;
    if (url.endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 60 });
    const wire = JSON.parse(body);
    const { memories } = JSON.parse(wire.input[0].content[0].text);
    const output = { currentState: [{ text: apiKey, memoryIds: [memories[0].id] }], timeline: [], contradictions: [] };
    return Response.json({ object: 'response', model: wire.model, status: 'completed', error: null, incomplete_details: null,
      usage: { input_tokens: 60, output_tokens: 40, total_tokens: 100 }, output: [{ type: 'message', role: 'assistant',
        status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(output) }] }] });
  };
  const noKey = await main(['--live', '--budget-usd', '1', '--out-dir', join(workspace.path, 'missing-key')], {});
  assert.equal(noKey.ok, false);
  await assert.rejects(runConsolidateEvaluation({ live: true, apiKey, budgetUsd: 5, fetchImpl }), /invalid_consolidation_eval_configuration/);
  const report = await runConsolidateEvaluation({ live: true, apiKey, budgetUsd: 0.03, fetchImpl,
    outputDirectory: join(workspace.path, 'budget') });
  assert.equal(report.ok, false);
  assert.equal(calls, 4);
  assert.equal(report.passed, 2);
  assert.equal(report.reservedUsd, 0.028648);
  const raw = read(report.files.results);
  assert.equal(raw.results.filter(row => row.validation === 'unrun').length, 22);
  const retained = raw.results.filter(row => row.validation === 'passed');
  assert.ok(retained.every(row => row.rawOutput.currentState[0].text === '[REDACTED]'));
  for (const file of Object.values(report.files)) assert.ok(!readFileSync(file, 'utf8').includes(apiKey));
});

test('the CLI dry run accepts baseline and luna consolidation arms', async t => {
  const { main } = await loadRunner();
  const workspace = createTestWorkspace(t);
  const fetched = t.mock.method(globalThis, 'fetch', () => assert.fail('dry run used the network'));
  const env = { get OPENAI_API_KEY() { assert.fail('dry run read a live key'); } };
  const report = await main(['--budget-usd', '0.40', '--model', DEFAULT_MODEL, '--model', LUNA_EXTRACTION_MODEL,
    '--out-dir', join(workspace.path, 'dry')], env);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.mode, 'dry');
  assert.equal(report.passed, 24);
  assert.equal(report.reservedUsd, 0.178392);
  assert.equal(fetched.mock.callCount(), 0);
  const raw = read(report.files.results);
  assert.deepEqual(raw.models, [DEFAULT_MODEL, LUNA_EXTRACTION_MODEL]);
  for (const row of raw.results) {
    assert.deepEqual(row.usage.requests.map(({ endpoint, method, model, reservationUnits }) =>
      [endpoint, method, model, reservationUnits]), ['count', 'generate'].map(endpoint =>
      [endpoint, 'consolidate', row.model, row.model === LUNA_EXTRACTION_MODEL ? 2985 : 4448]));
  }
});
