import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

const serverUrl = new URL('../server.mjs', import.meta.url).href;
const childSource = `
  import { once } from 'node:events';
  import { writeSync } from 'node:fs';

  process.on('uncaughtExceptionMonitor', error => {
    writeSync(1, 'uncaught: ' + (error.code ?? error.name) + '\\n');
  });
  const { startContextMaintenance } = await import(process.argv[1]);
  const start = once(process.stdin, 'end');
  process.stdin.resume();
  await start;

  const { promise, resolve } = Promise.withResolvers();
  const watchdog = setTimeout(() => { throw new Error('maintenance did not run twice'); }, 10000);
  let passes = 0;
  const core = {
    maintainCards() {
      if (++passes === 2) setImmediate(resolve);
      return { ok: true, value: { state: 'refused', reason: 'consolidation_failed' } };
    },
  };
  const loop = startContextMaintenance(core, { readSet: [{}] }, {
    host: process.argv[2] === 'true', cards: true, semantic: false,
  });
  await promise;
  await loop.close();
  clearTimeout(watchdog);
  writeSync(1, 'passes: ' + passes + '\\n');
`;

for (const host of [true, false]) {
  for (const closeStderr of [true, false]) {
    test(`${host ? 'host' : 'unbound'} maintenance with ${closeStderr ? 'closed' : 'open'} stderr`,
      { timeout: 15000 }, async t => {
        const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module',
          '-e', childSource, serverUrl, String(host)], { stdio: 'pipe', signal: t.signal, env: {} });
        const exit = once(child, 'close');
        let stdout = '', stderr = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        if (closeStderr) {
          const closed = once(child.stderr, 'close');
          child.stderr.destroy();
          await closed;
        }
        child.stdin.end();

        assert.deepEqual(await exit, [0, null], stdout + stderr);
        assert.equal(stdout, 'passes: 2\n');
        if (!closeStderr) assert.equal(stderr, 'consolidation_failed\n'.repeat(2));
      });
  }
}
