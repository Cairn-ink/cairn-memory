import { openSource, readBytes } from './source.mjs';
import { MAX_LINE, verifyHeader, interactiveSession } from './parser.mjs';

// Hook input has no reliable cli/exec discriminator. Read only the bounded
// session_meta header at its authorized path, and bind it to this session.
// Missing, partial, unsafe and unsupported sources fail closed.
export async function sessionSourceMetadata(path, sessionId, options = {}) {
  let file;
  try {
    if (options.signal?.aborted) return null;
    let stat;
    file = await (options.openSource ?? openSource)(path, value => { stat = value; });
    stat ??= await file.stat();
    options.onStat?.(stat);
    const size = stat.size;
    const parts = [];
    for (let start = 0; start < Math.min(size, MAX_LINE); start += 4096) {
      if (options.signal?.aborted) return null;
      const bytes = await readBytes(file, start, Math.min(size, MAX_LINE, start + 4096));
      const newline = bytes.indexOf(10);
      parts.push(newline < 0 ? bytes : bytes.subarray(0, newline));
      if (newline < 0) continue;
      const header = Buffer.concat(parts);
      // A creator policy also applies when the creator happens to be the running host.
      let format;
      try { format = verifyHeader(header, sessionId, options.qualifyCreator ? {} : options); }
      catch (error) {
        if (error.formatProblem) {
          await options.onFormatProblem?.();
          return null;
        }
        if (error.message !== 'creator_unqualified' || await options.qualifyCreator?.(error.version) !== true) return null;
        format = verifyHeader(header, sessionId, { qualifiedCreatorVersion: error.version });
      }
      const meta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(header)).payload;
      if (options.signal?.aborted) return null;
      return { source: meta.source, interactive: interactiveSession(meta),
        formatAuthority: { format, sessionId, creatorVersion: meta.cli_version, qualifiedCreatorVersion: meta.cli_version } };
    }
  } catch { /* Refuse capture and injection without verified source evidence. */ }
  finally { await file?.close(); }
  return null;
}

// Preserve the released hosted projection exactly. Metadata is an additive
// trusted-code helper; it does not qualify a host or grant permission to read.
export async function sessionSource(path, sessionId, options = {}) {
  const result = await sessionSourceMetadata(path,sessionId,options);
  return result && { source:result.source,interactive:result.interactive };
}
