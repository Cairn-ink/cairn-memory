import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onboard, runSetup, callGateway, channel } from "./private-host.mjs";
import { fakeCloud, TOKEN } from "./cloud.mjs";

const llmman = { id: "llmman", origin: "bundled", installed: true, enabled: true, categories: ["models"], category: "provider" };
async function setup(t, ...rows) {
  const cloud = await fakeCloud(t), root = await mkdtemp(join(tmpdir(), "cairn-bundled-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const answers = [cloud.endpoint, TOKEN, ""], lines = [], config = onboard();
  let writes = 0;
  const api = { runtime: { channel, state: { resolveStateDir: () => root }, config: {
    current: () => config, async mutateConfigFile({ mutate }) { writes++; mutate(structuredClone(config)); } } } };
  const ok = await runSetup(api, { io: { ask: async () => answers.shift(), print: (line) => lines.push(line) },
    callGateway: async (method) => {
      const reply = await callGateway(method);
      return method === "plugins.list" ? { ...reply, plugins: [...reply.plugins, ...rows] } : reply;
    } });
  return { ok, lines, writes, answers, requests: cloud.requests.length, files: await readdir(root) };
}
const named = (lines) => lines.flatMap((line) => line.startsWith("- S1:") ? /\(not recognised: (.*)\)$/.exec(line)?.slice(1) ?? [] : []);

test("llmman, on by default since OpenClaw 2026.12.9, does not stop setup", async (t) => {
  const run = await setup(t, llmman);
  assert.deepEqual([run.ok, run.writes, named(run.lines)], [true, 1, []]);
});

test("llmman is accepted only as the bundled model provider", async (t) => {
  for (const change of [{ origin: "global" }, { category: "channel" }, { channelIds: ["llmman"] }]) {
    const run = await setup(t, { ...llmman, ...change });
    assert.deepEqual([run.ok, run.writes, run.requests, run.files], [false, 0, 0, []]);
    assert.deepEqual(named(run.lines), ["llmman"]);
  }
});

test("a refusal names every unknown plugin and nothing else about it", async (t) => {
  const hidden = "fake-distinctive-check-value-61bd";
  const run = await setup(t, { ...llmman, id: "future-one", name: hidden, config: { key: hidden }, description: hidden }, llmman,
    { ...llmman, id: "@scope/future.two", enabled: false, origin: "workspace" }, { ...llmman, id: "off", enabled: false });
  assert.deepEqual([run.ok, run.writes, run.requests, run.answers.length], [false, 0, 0, 3]);
  assert.deepEqual(named(run.lines), ["future-one, @scope/future.two"]);
  assert.ok(run.lines.some((line) => line.startsWith("- S1:")));
  assert.equal(run.lines.join("\n").includes(hidden), false);
});

test("unprintable or long ids are not repeated, and the list is short", async (t) => {
  const odd = await setup(t, { ...llmman, id: "bad\u001b[31m\nname" }, { ...llmman, id: "a".repeat(65) });
  assert.deepEqual(named(odd.lines), ["?, ?"]);
  const many = await setup(t, ...Array.from({ length: 7 }, (_, i) => ({ ...llmman, id: "new-" + i })));
  assert.deepEqual(named(many.lines), ["new-0, new-1, new-2, new-3, new-4 and others"]);
});

test("each row is judged once: a row that changes when read again stays refused", async (t) => {
  let enabledReads = 0, idReads = 0;
  const changing = { id: "future", installed: true, origin: "bundled", get enabled() { return ++enabledReads === 1; } };
  const run = await setup(t, changing);
  assert.deepEqual([run.ok, run.writes, run.requests, run.answers.length, enabledReads], [false, 0, 0, 3, 1]);
  assert.deepEqual(named(run.lines), ["future"]);
  const renamed = { installed: true, enabled: true, origin: "bundled", get id() { return ++idReads === 1 ? "future" : "openai"; } };
  const again = await setup(t, renamed);
  assert.deepEqual([again.ok, again.writes, named(again.lines), idReads], [false, 0, ["future"], 1]);
  const first = { ...llmman, id: "earlier" };
  const later = { ...llmman, get enabled() { first.enabled = false; return true; } };
  assert.equal((await setup(t, first, later)).ok, false);
});

test("a refusal for another reason does not repeat names from before", async (t) => {
  const cloud = await fakeCloud(t), lines = [];
  assert.deepEqual(named((await setup(t, { ...llmman, id: "future" })).lines), ["future"]);
  const api = { runtime: { channel, state: { resolveStateDir: () => tmpdir() }, config: { current: () => onboard() } } };
  assert.equal(await runSetup(api, { io: { ask: async () => "", print: (line) => lines.push(line) },
    callGateway: async () => { throw new Error("unreachable"); } }), false);
  assert.ok(lines.some((line) => line.startsWith("- S1:")));
  assert.deepEqual([named(lines), cloud.requests.length], [[], 0]);
});

test("the version sent to Cairn is the package version", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const source = await readFile(new URL("../src/hosted.mjs", import.meta.url), "utf8");
  assert.ok(source.includes(`"cairn-openclaw/${version}"`) && source.includes(`version: "${version}"`));
});
