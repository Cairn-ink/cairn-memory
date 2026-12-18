import { pathToFileURL } from 'node:url';
import { clientOK, check } from './state.mjs';
import { serve, hook } from './server.mjs';

export { connect, status } from './cloud.mjs';

async function run([command, client, event]) {
  check(clientOK(client));
  if (command === 'serve') return serve(client);
  check(command === 'hook');
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    check(input.length <= 2_000_000);
  }
  const result = await hook(client, event, JSON.parse(input));
  if (result) process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch(() => {
    // The MCP server fails closed if a matching hook couldn't bind the
    // invocation. A hook error must never block unrelated local work.
    if (process.argv[2] !== 'hook') process.exitCode = 1;
  });
}
