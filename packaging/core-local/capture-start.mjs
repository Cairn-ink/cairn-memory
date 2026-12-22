import { join } from 'node:path';
import { privateRead, privateWrite } from '../../integrations/client/private-state.mjs';
import { keyed } from './capture-state.mjs';

export const zeroStartSources = Object.freeze(['startup', 'clear']);
const markerVersion = 'local-raw-start-v2';
const attemptVersion = 'local-raw-start-attempt-v2';
const markerPath = identity => join(identity.stateRoot, 'starts', identity.sessionKey + '.json');
const attemptPath = identity => join(identity.stateRoot, 'starts', identity.sessionKey + '.attempt.json');
const sessionStartSource = (identity, context) => keyed(identity.key, 'start-source', context.sourcePath).digest('hex');

function decision(text, identity, source, version) {
  if (text === undefined) return undefined;
  let record;
  try { record = JSON.parse(text); } catch { return undefined; }
  if (record?.authority !== identity.authorityCommitment || record.source !== source) return undefined;
  // Old attempts could occupy the marker slot. Neither v1 format attests to
  // the native start source, even when the file was reported as fresh.
  if (record.version === 'local-raw-start-v1' || record.version === 'local-raw-start-attempt-v1') return 'eof';
  if (record.version === version && Object.keys(record).length === 4 &&
      ['zero', 'eof'].includes(record.kind)) return record.kind;
}

export async function readSessionStart(identity, context) {
  const source = sessionStartSource(identity, context);
  const marker = decision(await privateRead(markerPath(identity), { missing: true }), identity, source, markerVersion);
  const attempt = decision(await privateRead(attemptPath(identity), { missing: true }), identity, source, attemptVersion);
  // Either slot may have been written first. A stricter decision always wins.
  return marker === 'eof' || attempt === 'eof' ? 'eof' : marker ?? attempt;
}

// Both paths run under the installation lock. A busy permission probe can
// record an attempt, but only a successful probe may initialize a cursor.
export async function markSessionStart(identity, context, { sessionStart, present, busy = false }) {
  const previous = await readSessionStart(identity, context);
  const kind = sessionStart && !present && zeroStartSources.includes(context.source) ? 'zero' : 'eof';
  if (previous && (!sessionStart || previous === 'eof' || previous === kind)) return;
  await privateWrite(busy ? attemptPath(identity) : markerPath(identity), JSON.stringify({
    version: busy ? attemptVersion : markerVersion, authority: identity.authorityCommitment,
    source: sessionStartSource(identity, context), kind,
  }));
}
