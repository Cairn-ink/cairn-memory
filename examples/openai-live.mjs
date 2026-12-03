import { pathToFileURL } from 'node:url';
import { runLiveLifecycle } from '../adapters/openai/live-harness.mjs';

export async function main(args = process.argv.slice(2), env = process.env) {
  const invalid = { ok: false,
    error: 'Require --live --budget-usd VALUE (0 < VALUE <= 5) [--recall-model ID] [--classify-model ID] and OPENAI_API_KEY.' };
  if (args.length < 3 || args.length > 7 || args.length % 2 !== 1 ||
      args[0] !== '--live' || args[1] !== '--budget-usd' ||
      !/^(?:\d+)(?:\.\d+)?$/.test(args[2]) ||
      !Number.isFinite(Number(args[2])) || Number(args[2]) <= 0 || Number(args[2]) > 5 ||
      typeof env.OPENAI_API_KEY !== 'string' || !env.OPENAI_API_KEY.trim()) {
    return invalid;
  }
  const models = {};
  for (let index = 3; index < args.length; index += 2) {
    const key = args[index] === '--recall-model' ? 'recallModel'
      : args[index] === '--classify-model' ? 'classifyModel' : null;
    if (!key || Object.hasOwn(models, key)) return invalid;
    models[key] = args[index + 1];
  }
  try { return await runLiveLifecycle({ apiKey: env.OPENAI_API_KEY, budgetUsd: Number(args[2]), ...models }); }
  catch { return { ok: false, error: 'invalid_live_configuration' }; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await main();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
