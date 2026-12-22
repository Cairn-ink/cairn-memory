import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { message } from '../lib/messages.mjs';
import { wrapLine, columns } from '../lib/output.mjs';
import { installerFixture } from './daemon-installer-fixture.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';

for (const lang of ['en', 'zh']) test(`daily server embedding allowance in setup and capture notices (${lang})`, async t => {
  const snapshot = readFileSync(new URL(`./snapshots/local-setup-${lang}.txt`, import.meta.url), 'utf8');
  const unit = lang === 'en' ? 'up to an estimated US$1 per day per running Cairn server' : '每個執行中的 Cairn server 每天預估上限約 US$1';
  const fresh = readFileSync(new URL(`./snapshots/local-fresh-${lang}.txt`, import.meta.url), 'utf8');
  const provider = lang === 'en' ? 'sends memory text to OpenAI for embeddings' : '會把記憶文字傳給 OpenAI 並轉成 embeddings';
  // Both fresh screens show the provider disclosure once, before the capture-only notices.
  for (const [key, params, disclosure, onScreen] of [['local_fresh_privacy', {}, true, true], ['local_privacy', {}, true, false],
    ['local_capture_notice', { client: 'Claude Code' }, true, false], ['local_capture_notice', { client: 'Codex' }, true, false],
    ['local_capture_setup_notice', { client: 'Claude Code' }, false, true], ['local_capture_setup_notice', { client: 'Codex' }, false, true]]) {
    const text = message(lang, key, params);
    assert.equal(text.includes(unit), disclosure, key);
    const lines = text.split('\n').flatMap(wrapLine);
    assert.ok(lines.every(line => columns(line) <= 80));
    if (key === 'local_fresh_privacy') assert.ok(text.includes(provider), key);
    if (onScreen) for (const screen of [snapshot, fresh]) {
      assert.equal(screen.split(lines.join('\n')).length, 2, key + ' must match each committed screen once');
    }
  }
  const legacy = message(lang, 'local_legacy_privacy');
  assert.ok(legacy.includes(unit) && legacy.includes(provider));
  const obsolete = /per server run|每次 server|執行的預估費用上限/;
  for (const screen of [snapshot, fresh]) assert.doesNotMatch(screen, obsolete);
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) return skipMissingEngineCache(t, 'Existing install needs the offline engine cache.');
  const fixture = await installerFixture(t);
  Object.assign(fixture.env, { CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' });
  const result = fixture.run(['setup', '--local', '--client', 'claude', '--no-capture', '--lang', lang]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.split(legacy.split('\n').flatMap(wrapLine).join('\n')).length, 2, 'existing install disclosure');
  assert.doesNotMatch(result.stdout, obsolete);
});
