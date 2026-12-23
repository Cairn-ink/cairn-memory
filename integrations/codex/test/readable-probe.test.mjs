import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import * as cloud from '../qualification.mjs';
import * as local from '../../../packaging/core-local/capture-codex-qualification.mjs';
import { collectEvidence } from '../schema-evidence.mjs';
import { formatFixture } from './format-fixtures.mjs';

// The last one before Codex marked hidden replies: the stored formats of this test lack the mark.
const before = '0.168.0';
const policy = cloud.fingerprint(cloud.KNOWN_FORMATS);
const oldPolicy = '79400e596b7caf35711096511990734fc4b1ec4887702da9b28fee5e282635f3';
const base = await formatFixture('0.167.2');

async function program(t, evidence, { extra = [], schema = { definitions: { v2: evidence.appServer } }, version = before } = {}) {
  const { path } = createTestWorkspace(t);
  const binaryPath = join(path, 'codex'), config = join(path, 'installation.json');
  const script = `#!/bin/sh
case "$1" in
  --version) echo 'codex-cli ${version}' ;;
  app-server) cat > "$4/codex_app_server_protocol.schemas.json" <<'SCHEMA'
${JSON.stringify(schema)}
SCHEMA
  ;;
esac
exit 0
${evidence.serdeMarkers.join('\n')}
${[...Object.values(evidence.hooks), ...extra].map(doc => JSON.stringify(doc, null, 2)).join('\n')}
`;
  await writeFile(binaryPath, script, { mode: 0o700 });
  const identity = await cloud.binaryIdentity(binaryPath);
  const host = { binaryPath, kind: 'cli', identity };
  const binarySha256 = createHash('sha256').update(script).digest('hex');
  return { path, host, config, verdict: { identity, version, policy, binarySha256 } };
}

async function probe(t, evidence, expected, { extra, schema, version = before, status = 'qualified', reason } = {}) {
  const { path, config, host, verdict } = await program(t, evidence, { extra, schema, version });
  if (status === 'unavailable') {
    await assert.rejects(collectEvidence(host.binaryPath, join(path, 'probe')), { message: 'evidence_unavailable', version });
  }
  const fingerprint = cloud.fingerprint(expected);
  const mark = status === 'qualified' && !cloud.KNOWN_FORMATS.includes(fingerprint);
  const result = status === 'unavailable' ? { status, version, reason: 'probe_failed' } :
    reason ? { status, version, policy, identity: host.identity, reason } :
    { ...verdict, status, fingerprint, ...(mark ? { readable: true } : {}) };
  assert.deepEqual(await cloud.qualifyBinary(config, host), result);
}

test('the collector preserves all current evidence and fingerprints', async t => {
  for (const name of await readdir(new URL('./fixtures/', import.meta.url))) {
    if (!name.startsWith('binary-')) continue;
    const e = await formatFixture(name.slice(7));
    const { host, path } = await program(t, e);
    const collected = await collectEvidence(host.binaryPath, join(path, 'probe'));
    assert.deepEqual(collected.evidence, e, name);
    await probe(t, e, e);
  }
});

test('optional documents, markers and unused references may disappear together', async t => {
  const e = structuredClone(base);
  e.serdeMarkers = [];
  // Remove even the transitive definitions for unused variants and fields.
  const { ThreadItem, UserInput, ThreadHistoryMode, AgentMessageDelivery } = e.appServer;
  e.appServer = { ThreadItem, UserInput, ThreadHistoryMode, AgentMessageDelivery };
  const agent = ThreadItem.oneOf.find(v => v.properties.type.enum.includes('agentMessage'));
  delete agent.properties.phase;
  delete e.hooks['stop.command.output'];
  delete e.hooks['pre-compact.command.output'];
  e.appServer.ThreadItem.oneOf.push({ $ref: '#/definitions/v2/Absent' });
  await probe(t, e, e);
});

test('conflicting embedded copies are refused only for documents we read', async t => {
  for (const name of Object.keys(base.hooks)) {
    const doc = base.hooks[name], extra = [{ ...doc, description: 'other' }, doc];
    const expected = structuredClone(base);
    delete expected.hooks[name];
    if (['stop.command.output', 'pre-compact.command.output'].includes(name)) {
      await probe(t, base, expected, { extra });
    } else await probe(t, base, base, { extra, status: 'changed', reason: 'embedded_schema_conflict' });
  }
});

test('absent evidence is retryable, partial required evidence is changed', async t => {
  for (const schema of [{}, { definitions: {} }]) await probe(t, base, base, { schema, status: 'unavailable' });
  await probe(t, { ...base, hooks: {} }, base, { status: 'unavailable' });
  // Without the hook documents, the messages can still show that they changed.
  for (const change of [app => { delete app.ThreadItem; }, app => { app.UserInput = { type: 'string' }; },
    app => { delete app.ThreadItem.oneOf.find(v => v.properties.type.enum.includes('agentMessage')).properties.text; }]) {
    const e = { ...structuredClone(base), hooks: {} };
    change(e.appServer);
    await probe(t, e, e, { status: 'changed', reason: e.appServer.ThreadItem ? 'schema_changed' : 'schema_missing' });
  }
  for (const name of ['ThreadItem', 'ThreadHistoryMode', 'UserInput']) {
    const e = structuredClone(base);
    delete e.appServer[name];
    await probe(t, e, e, { status: 'changed', reason: 'schema_missing' });
  }
  for (const name of Object.keys(base.hooks)) {
    if (['stop.command.output', 'pre-compact.command.output'].includes(name)) continue;
    const e = structuredClone(base);
    delete e.hooks[name];
    await probe(t, e, e, { status: 'changed', reason: 'embedded_schema_missing' });
  }
  const e = structuredClone(base);
  delete e.hooks['stop.command.input'].definitions.NullableString;
  await probe(t, e, e, { status: 'changed' });
});

test('a program that has to mark hidden replies is changed without the mark', async t => {
  const marked = await formatFixture('0.180.0-alpha.28');
  await probe(t, marked, marked, { version: '0.169.0' });
  await probe(t, base, base, { version: '0.169.0', status: 'changed' });
  // Also when the probe did not come to the hook documents.
  await probe(t, { ...base, hooks: {} }, base, { version: '0.169.0', status: 'changed', reason: 'schema_changed' });
});

test('both old verdicts are probed again and both readers require the new mark', async t => {
  assert.deepEqual(cloud.KNOWN_FORMATS, local.KNOWN_FORMATS);
  assert.equal(cloud.KNOWN_FORMATS.length, 14);
  assert.equal(cloud.fingerprint(cloud.KNOWN_FORMATS.slice(0, 13)), oldPolicy);
  const e = structuredClone(base);
  e.appServer.ThreadItem.description = 'future version';
  const { config, host, path } = await program(t, e);
  const file = join(path, 'qualification', host.identity + '.json');
  const current = await cloud.qualifyBinary(config, host);
  assert.equal(current.status, 'qualified');
  assert.equal(current.readable, true);
  assert.ok(!cloud.KNOWN_FORMATS.includes(current.fingerprint));
  for (const status of ['changed', 'qualified']) {
    const old = { ...current, policy: oldPolicy, status, fingerprint: cloud.KNOWN_FORMATS[0] };
    delete old.readable;
    await writeFile(file, JSON.stringify(old));
    for (const reader of [cloud, local]) {
      assert.deepEqual(await reader.cachedQualification(config, host), { status: 'pending' });
      assert.equal(await reader.hasQualifiedCreator(config, before), false);
    }
    let probes = 0;
    const collect = (...args) => { probes++; return collectEvidence(...args); };
    assert.deepEqual(await cloud.qualifyBinary(config, host, { collect }), current);
    assert.equal(probes, 1);
  }
  for (const readable of [true, undefined, false, 'true']) {
    await writeFile(file, JSON.stringify({ ...current, readable }));
    for (const reader of [cloud, local]) {
      assert.deepEqual(await reader.cachedQualification(config, host), readable === true ? current : { status: 'pending' });
      assert.equal(await reader.hasQualifiedCreator(config, before), readable === true);
    }
  }
});
