import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedEnv } from '../../packaging/test/fixtures/local-host-wire-replay.mjs';

export function readLocalWire(bin, args, directory, input, { previousDefault = false } = {}) {
  // Hold the clock and opaque snapshot handle constant so the entire reply
  // can be compared. The control uses the former host selection with no flag.
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!/\\/(?:host|continuations|local-provider)\\.mjs$/u.test(url)) return loaded;
      let source = loaded.source.toString();
      if (${previousDefault} && url.endsWith('/host.mjs')) {
        source = source.replace(/options\\.contextReadLinkedCards \\?\\? 'session'/giu, 'options.contextReadLinkedCards');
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
    cwd: directory, env: isolatedEnv(directory), input: frame(1) + frame(2), encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const lines = child.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  const reply = JSON.parse(lines[1]);
  assert.equal(reply.id, 2);
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.isError, false, reply.result.content[0].text);
  return lines[1];
}
