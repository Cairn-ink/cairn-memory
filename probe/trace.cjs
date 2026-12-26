// Preloaded into Node. Acts only in the plugin's own hook scripts and writes times, never content.
const main = (process.argv[1] || "").replaceAll("\\", "/");
const match = /\/scripts\/(launch-capture|hook)\.mjs$/.exec(main);
if (match && process.env.PROBE_TRACE_DIR) {
  const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
  const file = path.join(process.env.PROBE_TRACE_DIR, `${Math.round(performance.timeOrigin)}-${process.pid}.jsonl`);
  const write = (event, more = {}) => {
    try { fs.appendFileSync(file, JSON.stringify({ event, at: Math.round(performance.now() * 10) / 10, wall: Date.now(), ...more }) + "\n"); } catch {}
  };
  write("start", { script: match[1], action: process.argv[2] ?? "", pid: process.pid, ppid: process.ppid, origin: performance.timeOrigin,
    names: Object.keys(process.env).filter((name) => name.startsWith("CLAUDE") && !name.includes("OPTION")).sort(),
    entry: `${process.env.CLAUDE_CODE_ENTRYPOINT ?? null}, attended ${process.env.CLAUDE_CODE_SESSION_ATTENDED ?? null}`, program: path.basename((process.env.CLAUDE_CODE_EXECPATH ?? "").replaceAll("\\", "/")) || null });
  const spawn = cp.spawn;
  cp.spawn = function (...args) {
    write("spawn");
    const child = spawn.apply(this, args);
    write("spawned", { child: child.pid ?? null });
    child.once("error", (error) => write("spawn-error", { code: error.code }));
    return child;
  };
  const stat = fs.promises.stat;
  fs.promises.stat = async (file, ...rest) => {
    const conversation = String(file).endsWith(".jsonl");
    try { const info = await stat(file, ...rest); if (conversation) write("conversation-file", { found: true, size: info.size }); return info; }
    catch (error) { if (conversation) write("conversation-file", { found: false }); throw error; }
  };
  const kind = (name) => path.basename(String(name)).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "#").replace(/[0-9a-f]{64}/g, "#").replace(/\d+/g, "#");
  for (const op of ["link", "rename", "unlink", "writeFile", "readFile", "mkdir", "open"]) {
    const real = fs.promises[op];
    fs.promises[op] = async (...args) => {
      try { return await real(...args); }
      catch (error) { if (error?.code !== "ENOENT") write("file-error", { op, code: error?.code, kind: kind(op === "link" || op === "rename" ? args[1] : args[0]) }); throw error; }
    };
  }
  require("node:module").syncBuiltinESMExports();
  process.on("exit", (code) => write("exit", { code }));
  if (process.argv[2] === "capture-detached") setInterval(() => write("alive"), 25).unref();
}
