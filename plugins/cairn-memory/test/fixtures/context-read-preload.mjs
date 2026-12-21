const startup = Number(process.env.TEST_STARTUP_MS ?? 0);
if (startup) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startup);

const time = Number(process.env.TEST_WALL_TIME);
if (Number.isFinite(time)) {
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  };
}

const send = (kind, details = {}) => process.send?.({ kind, ms: performance.now(), ...details });
if (process.env.TEST_SLOW_ACCOUNT_FINGERPRINT === "1") {
  const crypto = process.getBuiltinModule("node:crypto");
  const scrypt = crypto.scrypt;
  crypto.scrypt = function (password, salt, length, options, callback) {
    if (salt !== "cairn-context-read-account-v1") return scrypt(...arguments);
    send("fingerprint-native-start");
    // Increase the native work and give OpenSSL enough memory for that cost.
    return scrypt(password, salt, length, { ...options, N: 131072, maxmem: 256 * 1024 * 1024 }, (...result) => {
      send("fingerprint-native-complete");
      callback(...result);
    });
  };
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}

// The hook waits one zero-delay tick for its cache lookup, then routes without
// it. Tests stretch that tick until the lookup has finished: the cache file was
// read and then closed, both successfully, or the file or directory was missing.
// A handle closed without a successful read (a retried attempt or any other
// error) does not count, so those wait for ROUTE_TICK_CAP_MS. The cap uses
// hrtime because probes may freeze performance.now. The route then does not
// depend on how fast the runner is. realRouteTick keeps the product's single
// zero-delay tick.
const ROUTE_TICK_CAP_MS = 1000;
const hrtime = process.hrtime.bigint.bind(process.hrtime);
const monotonicMs = () => Number(hrtime()) / 1e6;
let cacheLookupDone = false;
{
  const fsp = process.getBuiltinModule("node:fs/promises");
  const cacheFile = /[/\\]hosted-context-read[/\\][^/\\]+\.json$/, cacheDirectory = /[/\\]hosted-context-read$/;
  const { lstat, open } = fsp;
  fsp.lstat = async function (path, ...rest) {
    try { return await lstat.call(this, path, ...rest); } catch (error) {
      if (error?.code === "ENOENT" && (cacheFile.test(String(path)) || cacheDirectory.test(String(path)))) cacheLookupDone = true;
      throw error;
    }
  };
  fsp.open = async function (path, ...rest) {
    let handle;
    try { handle = await open.call(this, path, ...rest); } catch (error) {
      if (error?.code === "ENOENT" && cacheFile.test(String(path))) cacheLookupDone = true;
      throw error;
    }
    if (cacheFile.test(String(path))) {
      let read = false;
      const readFile = handle.readFile.bind(handle), close = handle.close.bind(handle);
      handle.readFile = async (...args) => { const bytes = await readFile(...args); read = true; return bytes; };
      handle.close = async () => { const closed = await close(); if (read) cacheLookupDone = true; return closed; };
    }
    return handle;
  };
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}
const routeTickFrame = /\bat contextCacheRouteTick \([^\n]*[/\\]scripts[/\\]hook\.mjs:\d+:\d+\)/;
const cacheLookupFrame = /\bat readContextCache \([^\n]*[/\\]scripts[/\\]hook\.mjs:\d+:\d+\)/;
const realRouteTick = process.env.TEST_REAL_CACHE_ROUTE_TICK === "1";
const rawSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function (callback, milliseconds, ...args) {
  const stack = new Error().stack;
  const routeTick = routeTickFrame.test(stack);
  if (routeTick || cacheLookupFrame.test(stack)) send("cache-timer", { milliseconds });
  if (routeTick && milliseconds === 0 && !realRouteTick) {
    const started = monotonicMs();
    const settle = () => cacheLookupDone || monotonicMs() - started >= ROUTE_TICK_CAP_MS ?
      rawSetTimeout(callback, 0, ...args) : rawSetTimeout(settle, 2);
    return settle();
  }
  return rawSetTimeout(callback, milliseconds, ...args);
};

const fetchOriginal = globalThis.fetch;
globalThis.fetch = function (url, options) {
  const route = new URL(url).pathname;
  send("fetch", { route });
  return fetchOriginal(url, options);
};
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function (...args) {
  send("stdout");
  return write(...args);
};
process.channel?.unref();
