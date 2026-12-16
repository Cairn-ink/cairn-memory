// The session that saves automatic_memory during the upgrade from before
// 0.3.13 must not capture. Its session-start boundary ran while the option was
// still off and recorded no start point, so a capture there would start from
// the beginning of the transcript and send conversation from before Cairn was
// installed, or from stretches run with CAIRN_MEMORY_CAPTURE=off.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { row } from "./capture-window-harness.mjs";

const hook = fileURLToPath(new URL("../scripts/hook.mjs", import.meta.url));
const launcher = fileURLToPath(new URL("../scripts/launch-capture.mjs", import.meta.url));

function run(script, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ["pipe", "ignore", "ignore"] });
    child.once("error", reject);
    child.once("close", resolve);
    child.stdin.end(input);
  });
}

// Saves the option and answers the id check, as the claude CLI does.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
const input = fs.readFileSync(0, "utf8");
const store = path.join(dir, "options.json");
const options = JSON.parse(fs.readFileSync(store, "utf8"));
if (args[1] === "list") console.log("[]");
else if (args.includes("--json")) console.log(JSON.stringify({ configured: Object.keys(options) }));
else if (args.includes("--values-stdin")) fs.writeFileSync(store, JSON.stringify({ ...options, ...JSON.parse(input) }));
`;

test("the upgrade session sends no transcript from before the upgrade", async (t) => {
  // A plain temporary directory: the fake claude below is a CommonJS script.
  const workspace = { path: await mkdtemp(join(tmpdir(), "cairn-migration-capture-")) };
  t.after(() => rm(workspace.path, { recursive: true, force: true }));
  const requests = [];
  const server = createServer((request, response) => {
    request.resume();
    requests.push(request.url);
    response.setHeader("content-type", "application/json");
    response.end(request.url === "/api/memory/pause-state"
      ? JSON.stringify({ paused: false, generation: 0, enforced: true })
      : JSON.stringify({ duplicate: false, memoryCount: 0 }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const bin = join(workspace.path, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "claude"), FAKE_CLAUDE);
  await chmod(join(bin, "claude"), 0o755);
  await writeFile(join(bin, "options.json"), JSON.stringify({ api_token: "synthetic-token" }));
  const data = join(workspace.path, "data");
  await mkdir(data, { mode: 0o700 });
  const transcript = join(workspace.path, "transcript.jsonl");
  // Conversation from before the upgrade, already in the transcript.
  await writeFile(transcript, row("before-upgrade-1") + row("before-upgrade-2"));

  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    HOME: workspace.path,
    CLAUDE_PLUGIN_DATA: data,
    CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    CLAUDE_PLUGIN_OPTION_API_TOKEN: "synthetic-token",
    CLAUDE_PLUGIN_OPTION_TELEMETRY: "false",
    CLAUDE_PLUGIN_OPTION_CONTEXT_READ: "false",
  };
  const input = JSON.stringify({ session_id: "synthetic-upgrade-session", transcript_path: transcript, cwd: workspace.path });

  // Claude Code runs both session-start hooks of the first 0.3.13 session
  // with the option not yet saved.
  await Promise.all([run(hook, ["start-boundary"], env, input), run(hook, ["start"], env, input)]);
  assert.equal(JSON.parse(await readFile(join(bin, "options.json"), "utf8")).automatic_memory, "true");
  assert.ok(existsSync(join(data, "automatic-memory-migrated")));

  // The turn ends in that same session.
  await writeFile(transcript, row("before-upgrade-1") + row("before-upgrade-2") + row("upgrade-session-turn"));
  await run(launcher, [], { ...env }, JSON.stringify({ ...JSON.parse(input), hook_event_name: "Stop" }));
  await run(hook, ["recall"], env, JSON.stringify({ ...JSON.parse(input), prompt: "what did I say before?" }));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.deepEqual(requests, []);
});
