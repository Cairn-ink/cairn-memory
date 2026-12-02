import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { withUpgradeInstallers } from '../../tools/testing/local-cutover-upgrade.qualification.mjs';

const exec = promisify(execFile);

test('installed upgrade steps report timeouts and run legacy setup offline', {
  skip: process.platform !== 'linux', timeout: 120_000,
}, async t => {
  await withUpgradeInstallers(async ({ baseline, testClients }) => {
    await t.test('a timed-out child retains redacted output tails', () => {
      const f = testClients('step-diagnostics');
      const bin = join(f.parent, 'bin');
      f.environment.FIXTURE_TOKEN = 'synthetic-step-secret';
      writeFileSync(join(bin, 'memory.mjs'), `
const token = process.env.FIXTURE_TOKEN;
process.stdout.write('stdout head ' + 'x'.repeat(4200) + 'stdout end ' + token);
process.stderr.write('stderr head ' + 'y'.repeat(4200) + 'stderr end ' + token);
if (process.argv.includes('wait')) setTimeout(() => {}, 5000);
else process.exitCode = 9;
`);
      const checkOutput = error => {
        assert.match(error.message, /stdout end \[redacted\]/u);
        assert.match(error.message, /stderr end \[redacted\]/u);
        assert.doesNotMatch(error.message, /stdout head|stderr head|synthetic-step-secret/u);
        return true;
      };
      assert.throws(() => f.run(f.parent, ['wait', 'one', 'two'], 0, { timeoutMs: 2_000 }), error => {
        assert.equal(error.code, 'step_timeout');
        assert.equal(error.reason, 'deadline');
        assert.equal(error.step, join(bin, 'memory.mjs') + ' wait one two');
        assert.ok(error.elapsedMs >= 2_000);
        assert.match(error.message, new RegExp(`failed after ${error.elapsedMs} ms .*signal SIGKILL`, 'u'));
        return checkOutput(error);
      });
      assert.throws(() => f.run(f.parent, ['prepare']), error => {
        assert.match(error.message, /exit 9, expected 0, signal none/u);
        return checkOutput(error);
      });
    });

    await t.test('legacy setup succeeds with an unresponsive registry', async () => {
      const f = testClients('offline-setup');
      let connections = 0;
      const sockets = new Set();
      const server = createServer();
      server.on('connection', socket => {
        connections++;
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });
      server.on('connect', () => {});
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      await listening;
      try {
        const preload = join(f.parent, 'registry.mjs');
        const registry = `http://127.0.0.1:${server.address().port}/`;
        // Preserve the registry URL used for cache keys. Route its HTTPS requests through the black hole.
        // The published installer constructs its own npm environment.
        writeFileSync(preload, `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => spawn(command, args, command === 'npm'
  ? { ...options, env: { ...options.env, npm_config_https_proxy: ${JSON.stringify(registry)},
    npm_config_fetch_retries: '0', npm_config_fetch_timeout: '1200' } }
  : options);
syncBuiltinESMExports();
`);
        const run = exec(process.execPath, ['--import', preload, join(baseline, 'bin', 'memory.mjs'),
          'setup', '--local', '--owner', 'synthetic-owner', '--project', 'synthetic-project', '--lang', 'en'],
        { cwd: f.parent, env: f.environment, timeout: 30_000, killSignal: 'SIGKILL' });
        const failure = await run.then(() => undefined, error => error);
        assert.equal(connections, 0, 'legacy setup contacted the registry');
        if (failure) throw failure;
        assert.ok(existsSync(join(f.root, 'installation.json')));
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
      }
    });
  });
});
