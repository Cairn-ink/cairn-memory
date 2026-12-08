import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildInstalledDocumentCards, confirmInstalledUpgrade, legacyKeyedFixture, scalar, setupInstalledConsent,
  withUpgradeInstallers } from '../../tools/testing/local-cutover-keyed-fixture.mjs';

// The 0.7.0 local notice says conversation capture builds Cards locally and
// sends no saved conversation text for extraction. With a key and consent,
// the installed capture hook must make no provider request at all.
const key = 'synthetic-capture-credential';

test('consented keyed installed capture builds document cards without any provider request',
  { skip: process.platform !== 'linux', timeout: 180_000 }, async () => {
    await withUpgradeInstallers(async installers => {
      const { f, source, legacy } = await legacyKeyedFixture(installers, 'capture-keyed', { seed: false });
      await setupInstalledConsent(installers, f, key);
      const { database, entry } = confirmInstalledUpgrade(installers, f, source, legacy);
      const log = join(f.parent, 'capture-fetch.log'), preload = join(f.parent, 'capture-fetch.mjs');
      writeFileSync(log, '', { mode: 0o600 });
      writeFileSync(preload, `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)} + '.loaded', 'loaded\\n');
globalThis.fetch = async url => {
  appendFileSync(${JSON.stringify(log)}, String(url instanceof Request ? url.url : url) + '\\n');
  throw new Error('synthetic: capture must not reach a provider');
};
`, { mode: 0o600 });
      const environment = f.environment;
      // The hook runs with the key in its env, as a keyed Claude Code session does.
      f.environment = { ...environment, OPENAI_API_KEY: key, NODE_OPTIONS: '--import=' + preload };
      try { buildInstalledDocumentCards(f, entry); }
      finally { f.environment = environment; }
      // Each hook process loaded the observer, so a request could not go unseen.
      // 3 topics x (SessionStart + Stop) = 6 hook processes; every one must load the observer.
      assert.ok(readFileSync(log + '.loaded', 'utf8').split('\n').filter(Boolean).length >= 6, 'the fetch observer did not load in every hook');
      assert.deepEqual(readFileSync(log, 'utf8').split('\n').filter(Boolean), [], 'capture sent a provider request');
      assert.equal(scalar(database, 'SELECT count(*) FROM cairn_document_cards'), 3);
      assert.equal(scalar(database, 'SELECT count(*) FROM cairn_document_card_amendments'), 0);
    });
  });
