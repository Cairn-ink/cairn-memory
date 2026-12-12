import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createTestWorkspace } from "../../../tools/testing/workspace.mjs";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const allowed = new Set([
  "integrations/client/capture-cursor.mjs",
  "plugins/cairn-memory/lib/capture-cursor.mjs",
  "plugins/cairn-memory/scripts/hook.mjs",
  "integrations/client/bundle.mjs",
  "integrations/client/pairing.mjs",
  "plugins/cairn-memory/lib/pairing.mjs",
  // Generated observer dependency: only the same read-only legacy detector.
  "integrations/openclaw/lib/pairing.mjs",
  // Separate opt-in namespace, rooted by private versioned root.json/key binding;
  // it never adopts the legacy Claude capture cursor.
  "integrations/client/raw/local-worker-state.mjs",
  // Creates/inspects only the explicitly prepared private local-v2 root.
  "integrations/client/raw/local-host-preparation.mjs",
  // Names the OpenClaw host setting tools.sessions.visibility in one refusal text. It reads
  // config objects only and imports no filesystem module.
  "integrations/openclaw/src/privacy.mjs",
]);
async function sources(path) {
  const out = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (["test", "testing", "node_modules", "fixtures"].includes(entry.name)) continue;
    const full = join(path, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(full)));
    else if (/\.(?:mjs|cjs|js|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}
test("sessions namespaces have exact audited owners; legacy Claude and local worker stay separate; F0 never ships", async () => {
  for (const file of [
    ...(await sources(join(root, "integrations"))),
    ...(await sources(join(root, "plugins"))),
  ]) {
    const source = await readFile(file, "utf8");
    if (relative(root, file) === "integrations/client/raw/local-host-preparation.mjs") {
      assert.equal((source.match(/['"`]sessions['"`]/g) ?? []).length, 2);
      assert.equal(
        (source.match(/checkedPath\(join\(profile\.stateRoot,'sessions'\),\{ directory:true \}\)/g) ?? []).length,
        1,
        "preparation inspects only its profile-bound private sessions directory",
      );
      assert.equal(
        (source.match(/mkdir\(join\(profile\.stateRoot,'sessions'\),\{ mode:0o700 \}\)/g) ?? []).length,
        1,
        "preparation creates that directory exclusively, without recursive adoption",
      );
      assert.doesNotMatch(source, /capture-cursor|\bcaptureCursorPath\b|\bwriteCaptureCursor\b/);
    }
    if (relative(root, file) === "integrations/openclaw/src/privacy.mjs") {
      const quoted = source.match(/['"`][^'"`\n]*\bsessions\b[^'"`\n]*['"`]/g) ?? [];
      assert.equal(quoted.length, 1, "privacy names the host setting in exactly one text");
      assert.ok(quoted[0].includes("tools.sessions.visibility"), "and only as the host setting's name");
      assert.doesNotMatch(source, /node:fs|capture-cursor|\bcaptureCursorPath\b|\bwriteCaptureCursor\b/);
    }
    if (relative(root, file).endsWith("/pairing.mjs")) {
      const detector = source.slice(
        source.indexOf("async function hasClaudeEvidenceImpl"),
        source.indexOf("/** Read-only, exact known-file"),
      );
      assert.match(detector, /join\(root, ["']sessions["']\)/);
      assert.doesNotMatch(
        detector,
        /\b(?:writeFile|privateWrite|writeCaptureCursor|mkdir|rename|unlink|rm|link)\s*\(/,
      );
      assert.equal(
        (source.match(/['"`]sessions['"`]/g) ?? []).length,
        1,
        "pairing may only reference sessions in its read-only detector",
      );
    }

    // Conservatively forbid even references/imports outside the audited owners.
    if (
      /['"`][^'"`\n]*\bsessions\b[^'"`\n]*['"`]|capture-cursor|\bcaptureCursorPath\b|\bwriteCaptureCursor\b/.test(
        source,
      )
    ) {
      assert.ok(
        allowed.has(relative(root, file)),
        `Claude-only cursor namespace: ${relative(root, file)}`,
      );
    }
  }
  const artifact = JSON.parse(await readFile(join(root, "packaging/artifact-files.json")));
  assert.ok(artifact.every((path) => !path.includes("test/feasibility/")));
});
test("suite home guard rejects real home resolution and host state before filesystem access", (t) => {
  const workspace = createTestWorkspace(t, { prefix: "cx2-home-guard-" });
  const guard = fileURLToPath(new URL("../testing/home-guard.mjs", import.meta.url));
  // A synthetic forbidden home proves the guard without resolving/reading the real one.
  for (const code of [
    "require('node:os').homedir()",
    "require('node:fs').readFileSync(process.env.HOME + '/.codex/config.toml')",
  ]) {
    const result = spawnSync(process.execPath, ["--import", guard, "-e", code], {
      env: {
        PATH: process.env.PATH,
        HOME: workspace.path,
        CAIRN_TEST_REAL_HOME: workspace.path,
        TMPDIR: process.env.TMPDIR,
        CLAUDE_PLUGIN_DATA: join(workspace.path, "data"),
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /test_(resolved_real_home|accessed_real_state)/);
  }
});

test("thin guard entry preserves the caller environment and fails swallowed violations", async (t) => {
  const workspace = createTestWorkspace(t, { prefix: "cx2-guard-entry-" });
  const script = join(workspace.path, "probe.mjs");
  const runner = fileURLToPath(new URL("../testing/run.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    HOME: workspace.path,
    USERPROFILE: join(workspace.path, "profile"),
    npm_config_cache: join(workspace.path, "cache"),
    CAIRN_TEST_REAL_HOME: join(workspace.path, "forbidden"),
    TMPDIR: process.env.TMPDIR,
  };
  await writeFile(
    script,
    `console.log(JSON.stringify({HOME:process.env.HOME,
    USERPROFILE:process.env.USERPROFILE,cache:process.env.npm_config_cache}));`,
  );
  const clean = spawnSync(process.execPath, [runner, "--script", script], {
    env,
    encoding: "utf8",
  });
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(JSON.parse(clean.stdout), {
    HOME: env.HOME,
    USERPROFILE: env.USERPROFILE,
    cache: env.npm_config_cache,
  });
  await writeFile(
    script,
    `import {homedir} from "node:os";
    process.env.HOME = process.env.CAIRN_TEST_REAL_HOME; try { homedir(); } catch {}`,
  );
  const denied = spawnSync(process.execPath, [runner, "--script", script], {
    env,
    encoding: "utf8",
  });
  assert.equal(denied.status, 1);
  const { scripts } = JSON.parse(await readFile(join(root, "package.json")));
  const base = JSON.parse(
    await readFile(new URL("./fixtures/base-scripts-3a1c17d9.json", import.meta.url)),
  );
  const guarded = ["test", "test:pairing", "test:pairing:golden"];
  for (const name of guarded)
    assert.match(scripts[name], /integrations\/client\/testing\/run.mjs/);
  for (const [name, command] of Object.entries(base)) {
    if (!guarded.includes(name)) assert.equal(scripts[name], command, name);
  }
});
