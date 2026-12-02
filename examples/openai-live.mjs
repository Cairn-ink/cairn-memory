import { pathToFileURL } from 'node:url';
import { runLiveLifecycle } from '../adapters/openai/live-harness.mjs';

export async function main(args = process.argv.slice(2), env = process.env) {
  if ((args.length !== 3 && !(args.length === 5 && args[3] === '--recall-model')) ||
      args[0] !== '--live' || args[1] !== '--budget-usd' ||
      !/^(?:\d+)(?:\.\d+)?$/.test(args[2]) ||
      !Number.isFinite(Number(args[2])) || Number(args[2]) <= 0 || Number(args[2]) > 5 ||
      typeof env.OPENAI_API_KEY !== 'string' || !env.OPENAI_API_KEY.trim()) {
    return { ok: false, error: 'Require --live --budget-usd VALUE (0 < VALUE <= 5) [--recall-model ID] and OPENAI_API_KEY.' };
  }
  try { return await runLiveLifecycle({ apiKey: env.OPENAI_API_KEY, budgetUsd: Number(args[2]),
    ...(args.length === 5 ? { recallModel: args[4] } : {}) }); }
  catch { return { ok: false, error: 'invalid_live_configuration' }; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await main();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
