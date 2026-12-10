import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedEnv } from '../../packaging/test/fixtures/local-host-wire-replay.mjs';

function readLocalWire(bin, args, directory, input, { previousDefault = false } = {}) {
  // Keep both stores cold so the first read performs foreground preparation.
  // Fix the clock and opaque snapshot handle for both reads in each process.
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!/\\/(?:host|continuations|local-provider)\\.mjs$/u.test(url)) return loaded;
      let source = loaded.source.toString();
      if (url.endsWith('/host.mjs')) {
        const schedule = 'schedule: storageOptions.warmSchedule,';
        if (!source.includes(schedule)) throw new Error('Missing startup warm-up scheduler');
        source = source.replace(schedule, 'schedule: () => () => {},');
        if (${previousDefault}) {
          const selection = "options.contextReadLinkedCards ?? 'session'";
          if (!source.includes(selection)) throw new Error('Missing no-flag selection');
          source = source.replaceAll(selection, 'options.contextReadLinkedCards');
        }
      }
      if (url.endsWith('/continuations.mjs')) source = source.replace('randomBytes(32)', 'Buffer.alloc(32, 1)');
      if (url.endsWith('/local-provider.mjs')) source = source.replace('nowMs: Date.now', 'nowMs: () => 1_800_000_000_000')
        .replace('monotonicMs: () => performance.now()', 'monotonicMs: () => 0');
      return { ...loaded, source };
    } });
  `);
  const frame = id => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'read_memory_context', arguments: input } }) + '\n';
  const child = spawnSync(process.execPath, ['--import', preload, bin, ...args], {
    cwd: directory, env: isolatedEnv(directory), input: frame(1) + frame(2), timeout: 10_000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr.toString('utf8'));
  return child.stdout;
}

export function assertOffWireParity(bin, offArgs, controlArgs, directory, input) {
  const control = readLocalWire(bin, controlArgs, directory, input, { previousDefault: true });
  const off = readLocalWire(bin, offArgs, directory, input);
  assert.ok(off.equals(control), 'Off stdout differs from the previous no-flag stdout');

  const lines = control.toString('utf8').split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 2);
  for (const [index, line] of lines.entries()) {
    const reply = JSON.parse(line);
    assert.equal(reply.id, index + 1);
    assert.equal(reply.error, undefined);
    assert.equal(reply.result.isError, false, reply.result.content[0].text);
  }
}
