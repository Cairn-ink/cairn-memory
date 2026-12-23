import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Reuse the revision matrix and its real CLI subprocesses. Give each installed
// fixture a new host with an unfinished check before its first hook.
const matrix = new URL('./core-local-codex-revision.check.mjs', import.meta.url);
const hooks = registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (url !== matrix.href) return result;
  const source = result.source.toString();
  const insertion = 'let priorRules = false;';
  assert.equal(source.split(insertion).length, 2);
  return { ...result, source: source.replace(insertion, `${insertion}
    await writeFile(codex, 'unchecked host');
    host.identity = await binaryIdentity(codex);
    const at = Date.now();
    const { attemptName } = await import('../core-local/capture-codex-qualification.mjs');
    await writeFile(join(support, 'qualification', attemptName(host.identity)),
      JSON.stringify({ identity: host.identity, status: 'pending', reason: 'qualification_pending',
        at, retryAfter: at + day }), { mode: 0o600 });
  `) };
} });
try { await import(matrix); }
finally { hooks.deregister(); }
