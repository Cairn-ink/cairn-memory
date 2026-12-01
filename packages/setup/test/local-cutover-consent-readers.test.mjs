import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { localProviderConsentText, localProviderConsentVersion } from '../../../packaging/core-local/provider-config.mjs';
import { activationModelConfigured, hasProviderConsent, readProviderConsentVersion,
  recordProviderConsent } from '../lib/local-cutover-release.mjs';
import { withLocalLock } from '../lib/local-descriptor.mjs';
import { claude, confirm, launch, legacyFixture, operator, prepare, providerFixture,
  readJSON } from './local-cutover-fix-support.mjs';

const platform = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const canonical = (owner, project, version) =>
  JSON.stringify({ version, owner, project, profile: 'openai-baseline-v' + version }) + '\n';
const key = { OPENAI_API_KEY: providerFixture };

test('all installed baseline readers accept canonical consent for their owner and project tuple', platform, async t => {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const { command: node, args: [entry, ...args] } = claude(f);
  const descriptor = readJSON(join(f.root, 'installation.json'));
  const { ownerId: owner, projectId: project } = descriptor;
  const consentPath = join(f.root, '.cutover-' + descriptor.migration.cutover.id, 'provider-consent.json');
  const path = name => pathToFileURL(join(dirname(entry), name)).href;
  const options = { database: args[1], owner, ...(project === null ? {} : { project }) };
  const probe = join(f.parent, 'managed-consent.mjs');
  writeFileSync(probe, `
import { assertActiveAuthority, managedGeneration } from ${JSON.stringify(path('daemon-authority.mjs'))};
import { readManagedModelConsent } from ${JSON.stringify(path('daemon-entry.mjs'))};
import { checkProvider } from ${JSON.stringify(path('provider-check.mjs'))};
const options = ${JSON.stringify(options)};
let authority;
try {
  authority = (await assertActiveAuthority(managedGeneration(), options, { modelConsent: true })).modelConsentVersion;
} catch (error) {
  authority = error.code;
}
const consent = await readManagedModelConsent(options);
const write = console.log;
let report;
console.log = text => { report = JSON.parse(text); };
await checkProvider(options, readManagedModelConsent);
write(JSON.stringify({ authority, consent, report }));
`, { mode: 0o600 });
  const guard = join(f.parent, 'consent-no-io.mjs');
  writeFileSync(guard, `
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'node:sqlite') process.exit(91);
  return next(specifier, context);
}});
globalThis.fetch = () => process.exit(92);
`, { mode: 0o600 });

  const v1 = canonical(owner, project, 1), v2 = canonical(owner, project, 2);
  for (const [name, bytes, version] of [
    ['v1', v1, 1],
    ['v2', v2, 2],
    ['absent', undefined, 0],
    ['malformed JSON', '{\n', null],
    ['noncanonical bytes', v2.trimEnd(), null],
    ['wrong profile', v2.replace('baseline-v2', 'baseline-v1'), null],
    ['foreign owner', canonical('foreign-owner', project, 2), null],
    ['foreign project', canonical(owner, 'foreign-project', 2), null],
    ['unknown version', canonical(owner, project, 3), null],
  ]) {
    await t.test(name, async () => {
      if (bytes === undefined) rmSync(consentPath, { force: true });
      else writeFileSync(consentPath, bytes, { mode: 0o600 });
      assert.equal(localProviderConsentVersion(bytes, owner, project), version);
      if (version === null) {
        for (const check of [readProviderConsentVersion, hasProviderConsent]) {
          await assert.rejects(check(f.root, descriptor), { code: 'cutover_model_configured' });
        }
        await assert.rejects(activationModelConfigured(f.root, descriptor, key, true), { code: 'cutover_model_configured' });
      } else {
        assert.equal(await readProviderConsentVersion(f.root, descriptor), version);
        assert.equal(await hasProviderConsent(f.root, descriptor), version > 0);
        assert.deepEqual(await activationModelConfigured(f.root, descriptor, key, true),
          { keyed: true, recordConsent: version < 2 });
        if (version) assert.equal(localProviderConsentText(owner, project, version), bytes);
      }

      const cli = launch(f, entry, ['--check-config', ...args], { env: key, preload: guard, node });
      assert.equal(cli.status, 0, cli.stderr);
      const direct = launch(f, probe, [], { env: key, preload: guard, node });
      assert.equal(direct.status, 0, direct.stderr);
      const { authority, consent, report } = JSON.parse(direct.stdout);
      assert.equal(authority, version ?? 'daemon_active_store');
      assert.equal(consent, version > 0);
      assert.deepEqual(JSON.parse(cli.stdout), report);
      assert.equal(report.cloudProcessing, version > 0);
      assert.equal(report.modelKeyPresent, version > 0);
      assert.equal(report.recall, version > 0 ? 'configured-not-verified' : 'model_not_configured');
      assert.equal(report.databaseOpened, false);
      assert.equal(report.providerContacted, false);
    });
  }

  await t.test('writer creates exact v2 bytes, upgrades v1, and preserves an existing v2', async () => {
    rmSync(consentPath);
    const record = () => withLocalLock(f.root, () => recordProviderConsent(f.root, descriptor, { write() {}, t: key => key }));
    await record();
    assert.equal(readFileSync(consentPath, 'utf8'), v2);
    writeFileSync(consentPath, v1, { mode: 0o600 });
    await record();
    assert.equal(readFileSync(consentPath, 'utf8'), v2);
    await record();
    assert.equal(readFileSync(consentPath, 'utf8'), v2);
  });
});
