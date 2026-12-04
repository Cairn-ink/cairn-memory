import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { countOpenAITokens, createOpenAIModel } from '../adapters/openai/index.mjs';
import { createBudgetedFetch } from '../adapters/openai/live-harness.mjs';
import { DEFAULT_MODEL, EXPERIMENTAL_EXTRACTION_MODEL, modelProfile } from '../adapters/openai/profiles.mjs';
import { CONSOLIDATE_PROMPT, validateConsolidation } from '../core/engine-card-output.mjs';
import { callModel } from '../core/model-call.mjs';
import { realisticCardMemories, scriptedConsolidator } from '../core/testing/engine-card-fixture.mjs';

const fixtureVersion = 'cairn-consolidate-v1';
const defaultModels = [DEFAULT_MODEL, EXPERIMENTAL_EXTRACTION_MODEL];
const recipes = [
  ['garden-current', 5, {}],
  ['meeting-room-change', 5, {
    0: 'The volunteer planning meeting will use the library reading room.',
    4: 'The volunteer planning meeting moved from the library reading room to the community center.' }],
  ['lunch-preference-change', 5, {
    0: 'For volunteer lunches, I prefer vegetable sandwiches.',
    3: 'I now prefer grain bowls for volunteer lunches and no longer want vegetable sandwiches.' }],
  ['guide-editions', 5, {
    0: 'The March planting workshop will use the first edition of the planting guide.',
    4: 'The March planting workshop will use the second edition of the planting guide in place of the first.' }],
  ['seedling-counts', 8, {
    0: 'On January 1 the east bed had twelve seedlings.',
    3: 'On January 4 the east bed had sixteen seedlings.',
    7: 'On January 8 the east bed had nineteen seedlings.' }],
  ['tool-list-removal', 8, {
    0: 'Add the borrowing register to the list of workshop materials.',
    5: 'Remove the borrowing register from the list of workshop materials.' }],
  ['overlapping-shifts', 8, {
    1: 'Morning volunteer shifts start at nine on Saturdays.',
    4: 'Afternoon volunteer shifts start at two on Saturdays.',
    7: 'Saturday morning volunteer shifts now start at ten.' }],
  ['event-cancellation', 8, {
    2: 'A soil preparation tour is scheduled for January 20.',
    7: 'The January 20 soil preparation tour has been canceled.' }],
  ['workshop-reschedules', 12, {
    0: 'The pruning workshop will take place on February 2.',
    4: 'The pruning workshop has been rescheduled from February 2 to February 5.',
    10: 'The pruning workshop is now on February 7, replacing the February 5 plan.' }],
  ['retained-supply-history', 12, {
    0: 'Purchase compost from the warehouse.',
    6: 'The compost order for the garden will go through the nearby nursery.' }, [0]],
  ['accessibility-and-lunch', 12, {
    0: 'Reserve twelve boxed lunches for the garden workshop.',
    4: 'Make the side entrance available for step-free access to the garden workshop.',
    9: 'Increase the garden workshop lunch order from twelve to eighteen.' }],
  ['library-branches', 12, {
    1: 'The north library branch opens at nine on Saturdays.',
    6: 'The south library branch opens at eleven on Saturdays.',
    11: 'The south library branch now opens at noon on Saturdays.' }],
];

export function buildConsolidateClusters() {
  return recipes.map(([id, count, updates, historical = []]) => ({ id,
    memories: realisticCardMemories(count).map((memory, index) => {
      const hex = createHash('sha256').update(`${id}/${memory.id}`).digest('hex').slice(0, 32);
      return { ...memory, id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
        content: updates[index] ?? memory.content,
        currentness: historical.includes(index) ? 'historical' : memory.currentness };
    }) }));
}

function shuffle(items) {
  for (let index = items.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    [items[index], items[other]] = [items[other], items[index]];
  }
  return items;
}

async function dryFetch(url, { body }) {
  const payload = JSON.parse(body);
  const inputTokens = countOpenAITokens(JSON.stringify([payload.instructions, payload.input, payload.text]));
  if (url.endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: inputTokens });
  const input = JSON.parse(payload.input[0].content[0].text);
  const text = JSON.stringify(await scriptedConsolidator().consolidate({ input }));
  const outputTokens = countOpenAITokens(text);
  return Response.json({ object: 'response', model: payload.model, status: 'completed',
    error: null, incomplete_details: null,
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } });
}

export async function runConsolidateEvaluation({ live = false, apiKey, models = defaultModels,
  budgetUsd = live ? undefined : 0.5, outputDirectory, fetchImpl = globalThis.fetch } = {}) {
  if (typeof live !== 'boolean' || !Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 4.80 ||
      !Array.isArray(models) || models.length < 1 || models.length > 2 || new Set(models).size !== models.length ||
      Array.from(models).some(model => typeof model !== 'string') ||
      (live && (typeof apiKey !== 'string' || !apiKey.trim() || /[\r\n]/.test(apiKey) || typeof fetchImpl !== 'function'))) {
    throw Error('invalid_consolidation_eval_configuration');
  }
  const arms = Array.from(models, classifyModel =>
    modelProfile(undefined, undefined, undefined, { classifyModel }).classify);
  const directory = outputDirectory === undefined ? mkdtempSync(join(tmpdir(), 'cairn-consolidate-')) : resolve(outputDirectory);
  if (outputDirectory !== undefined) mkdirSync(directory, { mode: 0o700 });

  const clusters = buildConsolidateClusters();
  const mode = live ? 'live' : 'dry';
  const budgetUnits = Math.floor(budgetUsd * 1e6);
  const clusterReserve = arms.reduce((units, arm) => units + 2 * arm.reservationUnits, 0);
  const results = [], packets = [], key = [];
  let reservedUnits = 0;
  for (const { id: clusterId, memories } of clusters) {
    const input = { memories, rawSpans: [] };
    const fitsBudget = reservedUnits + clusterReserve <= budgetUnits;
    const cards = [], labels = {};
    for (const arm of arms) {
      const classifyModel = arm.model;
      let card = null;
      const entry = { clusterId, model: classifyModel, rawOutput: null, validation: 'unrun', latencyMs: null, usage: null };
      if (fitsBudget) {
        const guard = createBudgetedFetch({ budgetUsd, maxRequests: 2, classifyModel, fetchImpl: live ? fetchImpl : dryFetch });
        const model = createOpenAIModel({ apiKey: live ? apiKey : 'synthetic-consolidation', classifyModel, fetchImpl: guard.fetchImpl });
        const start = performance.now();
        try {
          entry.rawOutput = await callModel(model, 'consolidate', CONSOLIDATE_PROMPT, input, { failureCode: 'consolidation_failed' });
          card = validateConsolidation(entry.rawOutput, memories, model).body;
          entry.validation = 'passed';
        } catch { entry.validation = 'failed'; }
        entry.latencyMs = Math.round(performance.now() - start);
        entry.usage = guard.snapshot();
        reservedUnits += entry.usage.reservedUnits;
      }
      results.push(entry);
      const label = randomUUID();
      cards.push({ label, card });
      labels[label] = classifyModel;
    }
    packets.push({ clusterId, memories, cards: shuffle(cards) });
    key.push({ clusterId, labels });
  }

  const metadata = { fixtureVersion, mode };
  const raw = { ...metadata, models: arms.map(arm => arm.model), budgetUsd, reservedUsd: reservedUnits / 1e6, results };
  const files = { results: join(directory, 'raw-results.json'), packets: join(directory, 'rating-packets.json'),
    key: join(directory, 'rating-key.json') };
  const redact = (value) => live && typeof value === 'string' ? value.replaceAll(apiKey, '[REDACTED]') : value;
  const write = (file, value) => writeFileSync(file, JSON.stringify(value, (_field, item) => redact(item), 2) + '\n',
    { mode: 0o600, flag: 'wx' });
  write(files.results, raw);
  write(files.packets, { ...metadata, packets: shuffle(packets) });
  write(files.key, { ...metadata, key });
  const passed = results.filter(entry => entry.validation === 'passed').length;
  return { ok: passed === results.length, ...metadata, clusters: clusters.length, attempts: results.filter(entry => entry.usage).length,
    passed, reservedUsd: raw.reservedUsd, files: Object.fromEntries(Object.entries(files).map(([name, file]) => [name, redact(file)])) };
}

export async function main(args = process.argv.slice(2), env = process.env) {
  try {
    const { values } = parseArgs({ args, options: { live: { type: 'boolean' }, model: { type: 'string', multiple: true },
      'budget-usd': { type: 'string' }, 'out-dir': { type: 'string' } } });
    const budget = values['budget-usd'];
    if (budget !== undefined && !/^\d+(?:\.\d+)?$/.test(budget)) throw Error('invalid_consolidation_eval_configuration');
    return await runConsolidateEvaluation({ live: values.live, apiKey: values.live ? env.OPENAI_API_KEY : undefined,
      models: values.model, budgetUsd: budget === undefined ? undefined : Number(budget), outputDirectory: values['out-dir'] });
  } catch { return { ok: false, error: 'consolidation_evaluation_failed' }; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await main();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
