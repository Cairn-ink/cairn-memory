// A Windows terminal reads the bytes that a program writes to it in the code page of that computer, and Chinese or a ✓
// comes out as other signs. Node's own stream hands it the characters. Everywhere else a line is out before the next step.
export const screen = (text, writeSync) => {
  if (process.platform === 'win32' && process.stdout.isTTY) process.stdout.write(text);
  else writeSync(1, text);
};
// Same display-width rule as the approved proposal's src/check.mjs.
export const columns = text => [...text.replace(/\x1b\[[0-9;]*m/gu, '')].reduce((n, c) =>
  n + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u.test(c) ? 2 : 1), 0);
// Double quotes allow backslash continuations inside long arguments. Escape
// shell expansion as well as quotes; JSON string escaping alone is insufficient.
export const shellArgument = value => '"' + String(value).replace(/[\\"$`]/gu, '\\$&') + '"';
export function wrapLine(line) {
  const lines = [];
  const command = /^\s*(?:npx|codex|claude|node|TMPDIR=)(?:\s|$)/u.test(line);
  while (columns(line) > 80) {
    let width = 0, end = 0, space = -1;
    for (const c of line) {
      if (width + columns(c) > (command ? 78 : 80)) break;
      if (c === ' ' && end > 1) space = end;
      width += columns(c); end += c.length;
    }
    let cut = space > end / 2 ? space : end;
    // Never divide an escaped character from its backslash before inserting
    // the continuation, including inside a double-quoted argument.
    if (command && (line.slice(0, cut).match(/\\+$/u)?.[0].length ?? 0) % 2) cut--;
    const atSpace = line[cut] === ' ';
    lines.push(line.slice(0, cut) + (command ? (atSpace ? ' \\' : '\\') : ''));
    line = command && !atSpace ? line.slice(cut) : '  ' + line.slice(cut).trimStart();
  }
  return [...lines, line];
}
export function terminalWriter(write) {
  const writer = text => {
    if (text === undefined || text === null) return;
    for (const line of String(text).split('\n')) for (const wrapped of wrapLine(line)) write(wrapped);
  };
  // File paths must stay copyable, including through nested coordinator writers.
  writer.literal = write.literal ?? write;
  return writer;
}
export const technical = new Set(['local_status_failed_dirs', 'engine_bundle_stale','engine_bundle_sha_drift',
  'authorization_shared','codex_hooks_dry','codex_startup_gate',
  'claude_available','codex_available','marketplace_ready','marketplace_status','endpoint_flag',
  'endpoint_config','endpoint_default','endpoint_prompt_source','codex_user_status',
  'codex_connection','codex_enabled','codex_credential','codex_runtime_version',
  'codex_shared_pause_availability']);

// JSON string grammar is a subset of TOML basic strings, except DEL, which
// TOML requires escaped as well. Shell quoting must never be used for TOML.
export const tomlString = value => JSON.stringify(String(value)).replace(/\x7f/gu, '\\u007f');
export const argvDisplay = argv => JSON.stringify(argv);
