import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const hook = fileURLToPath(new URL("../scripts/hook.mjs", import.meta.url));
const launcher = fileURLToPath(new URL("../scripts/launch-capture.mjs", import.meta.url));

function run(script, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });
}

test("automatic memory hooks send nothing until the option is turned on", async () => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(500).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const root = await mkdtemp(join(tmpdir(), "cairn-opt-in-"));
    const transcript = join(root, "transcript.jsonl");
    await writeFile(transcript, JSON.stringify({ type: "user", message: { content: "remember concise replies" } }) + "\n");
    // Keep the 0.3.13 upgrade step away from any real claude CLI on this machine.
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "claude"), "#!/bin/sh\nexit 1\n");
    await chmod(join(bin, "claude"), 0o755);
    const env = {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      HOME: root,
      CLAUDE_PLUGIN_DATA: join(root, "data"),
      CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
      CLAUDE_PLUGIN_OPTION_API_TOKEN: "synthetic-token",
    };
    const input = JSON.stringify({ session_id: "s1", transcript_path: transcript, cwd: root, prompt: "what do I prefer?" });
    for (const [script, args] of [[hook, ["start-boundary"]], [hook, ["start"]], [hook, ["recall"]], [launcher, []]]) {
      const result = await run(script, args, env, input);
      assert.equal(result.code, 0);
      assert.equal(result.stdout, "");
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(requests, []);

    const status = await run(hook, ["status", "--plugin-data", env.CLAUDE_PLUGIN_DATA], { PATH: env.PATH, HOME: root }, "");
    assert.match(status.stdout, /automatic memory is off \(turn on Automatic memory in the plugin settings, then restart Claude Code\)/);

    // Turning the option on removes the marker at the next session start.
    await run(hook, ["start"], { ...env, CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: "true", CLAUDE_PLUGIN_OPTION_TELEMETRY: "false" }, input);
    const after = await run(hook, ["status", "--plugin-data", env.CLAUDE_PLUGIN_DATA], { PATH: env.PATH, HOME: root }, "");
    assert.doesNotMatch(after.stdout, /automatic memory is off/);
  } finally {
    server.close();
  }
});
