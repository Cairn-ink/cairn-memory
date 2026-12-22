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
  try { record = JSON.parse(text); } catch { return 'eof'; }
  if (record?.version === version && Object.keys(record).length === 4 && record.authority === identity.authorityCommitment &&
      record.source === source && ['zero', 'eof'].includes(record.kind)) return record.kind;
  // Each session key has one slot per kind, shared by every transcript path.
  // Anything else in it (another path or authority, an older format, which
  // never attests to the native start source, or unreadable content) counts
  // as an end-of-file start, so it is never overwritten by a zero-start.
  return 'eof';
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
// zero is the caller's finding that a SessionStart saw no file and an
// allowed source; anything else records an end-of-file start.
export async function markSessionStart(identity, context, { sessionStart, zero = false, busy = false }) {
  const previous = await readSessionStart(identity, context);
  const kind = sessionStart && zero && zeroStartSources.includes(context.source) ? 'zero' : 'eof';
  if (previous && (!sessionStart || previous === 'eof' || previous === kind)) return;
  await privateWrite(busy ? attemptPath(identity) : markerPath(identity), JSON.stringify({
    version: busy ? attemptVersion : markerVersion, authority: identity.authorityCommitment,
    source: sessionStartSource(identity, context), kind,
  }));
}
