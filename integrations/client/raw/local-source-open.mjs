// Local hooks and cloud hooks open a conversation in the same way.
import { openSource, withSourceOpenCheckpoint } from '../../codex/source.mjs';

export { withSourceOpenCheckpoint as withLocalSourceOpenCheckpoint };
export async function openLocalSource(path) { return openSource(path); }
