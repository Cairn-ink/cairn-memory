import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

    // Run the published legacy setup with npm's registry traffic routed to a proxy that drops every
    // connection, so an online request fails at once instead of waiting. The preload records each npm
    // call so the check proves which mode actually ran.
    async function legacySetup(label, { online }) {
      const f = testClients(label);
      let connections = 0;
      const server = createServer();
      server.on('connection', socket => {
        connections++;
        socket.destroy();
      });
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      await listening;
      try {
        const preload = join(f.parent, 'registry.mjs');
        const calls = join(f.parent, 'npm-calls.jsonl');
        writeFileSync(calls, '');
        const registry = `http://127.0.0.1:${server.address().port}/`;
        // Preserve the registry URL used for cache keys. Route its HTTPS requests through the proxy.
        // The published installer constructs its own npm environment.
        writeFileSync(preload, `
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (command !== 'npm') return spawn(command, args, options);
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
  return spawn(command, args, { ...options, env: { ...options.env, npm_config_https_proxy: ${JSON.stringify(registry)},
    npm_config_fetch_retries: '0', npm_config_fetch_timeout: '1200',
    ${online ? "npm_config_prefer_online: 'true'" : ''} } });
};
syncBuiltinESMExports();
`);
        const environment = { ...f.environment };
        if (online) delete environment.CAIRN_SETUP_NPM_OFFLINE;
        // The installer waits for its npm child to close before it exits, so a run that ends on its
        // own leaves no npm writer behind. Only the outer timeout could orphan npm.
        const outcome = await exec(process.execPath, ['--import', preload, join(baseline, 'bin', 'memory.mjs'),
          'setup', '--local', '--owner', 'synthetic-owner', '--project', 'synthetic-project', '--lang', 'en'],
        { cwd: f.parent, env: environment, timeout: 30_000, killSignal: 'SIGKILL' }).then(() => undefined, error => error);
        assert.ok(!outcome?.killed && !outcome?.signal, 'the installer finished on its own');
        const installs = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
          .filter(args => args[0] === 'install');
        return { f, failure: outcome, connections, installs };
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    }

    await t.test('legacy setup succeeds offline with an unreachable registry', async () => {
      const { f, failure, connections, installs } = await legacySetup('offline-setup', { online: false });
      assert.equal(installs.length, 1, 'legacy setup ran one engine install');
      assert.ok(installs[0].includes('--offline'), 'the engine install ran offline');
      assert.equal(connections, 0, 'legacy setup contacted the registry');
      if (failure) throw failure;
      assert.ok(existsSync(join(f.root, 'installation.json')));
    });

    await t.test('an online legacy setup reaches the registry proxy', async () => {
      const { connections, installs } = await legacySetup('online-control', { online: true });
      assert.equal(installs.length, 1, 'legacy setup ran one engine install');
      assert.ok(!installs[0].includes('--offline'), 'the control engine install ran online');
      assert.ok(connections > 0, 'the proxy saw the online install');
    });
  });
});
