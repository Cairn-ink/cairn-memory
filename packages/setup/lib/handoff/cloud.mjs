import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { clientOK, readGrant, updateGrant, check } from './state.mjs';

function fail(code = 'handoff_unavailable') {
  throw Object.assign(new Error('Cairn handoff not ready'), { code });
}
const freshKey = () => randomBytes(32).toString('hex');

function checkOrigin(origin) {
  const url = new URL(origin);
  if (url.origin !== origin || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    fail('handoff_origin');
  }
}

async function post(origin, path, payload, { grant, signal, thread, source, timeoutMs = 9000 } = {}) {
  checkOrigin(origin);
  const form = payload instanceof URLSearchParams;
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(origin + path, {
    method: 'POST', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    redirect: 'error', cache: 'no-store',
    headers: {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(grant && { Authorization: 'Bearer ' + grant.access }),
      ...(thread && { 'X-Cairn-Handoff': thread }),
      ...(source && { 'X-Cairn-Handoff-Client': source }),
    },
    body: form ? payload : JSON.stringify(payload),
  });
  if (!response.ok) {
    await response.body?.cancel();
    fail(response.status === 401 || (response.status === 400 && form) ? 'handoff_login' : 'handoff_unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size < 2_000_000);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function exchange(grant, request, signal) {
  const token = await post(grant.origin, '/api/auth/oauth2/token', new URLSearchParams({
    client_id: grant.clientId, resource: grant.origin + '/api/mcp', ...request,
  }), { signal });
  check(typeof token.access_token === 'string' && token.access_token.length &&
    typeof token.refresh_token === 'string' && token.refresh_token.length);
  return { ...grant, access: token.access_token, refresh: token.refresh_token,
    until: Date.now() + (Number(token.expires_in ?? 900) - 60) * 1000 };
}

async function authorize(origin, clients, open, signal) {
  const state = freshKey(), verifier = freshKey();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const listener = createServer({ requestTimeout: 8000, headersTimeout: 5000 });
  listener.maxConnections = 12;
  try {
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
    const host = '127.0.0.1:' + listener.address().port;
    const redirect = 'http://' + host + '/callback';
    const registration = await post(origin, '/api/auth/oauth2/register', {
      client_name: 'Cairn Handoff', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    }, { signal });
    const clientId = registration.client_id;
    check(typeof clientId === 'string' && clientId.length);
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code',
      resource: origin + '/api/mcp', state, scope: 'openid offline_access',
      code_challenge: challenge, code_challenge_method: 'S256' });
    const code = await new Promise((resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      listener.on('request', (req, res) => {
        const url = URL.parse(req.url, redirect);
        const query = url?.searchParams;
        const one = key => query.getAll(key).length === 1 && query.get(key);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.method !== 'GET' || req.headers.host !== host || url?.origin !== 'http://' + host ||
            url.pathname !== '/callback' || one('state') !== state || one('iss') !== origin ||
            (!query.has('error') && !one('code'))) {
          res.writeHead(400).end('Invalid callback.');
        } else if (query.has('error')) {
          res.writeHead(403).end('Not authorized.');
          resolve(null);
        } else {
          res.end('Return to the terminal to finish setup. 請回到終端機完成設定。');
          resolve(one('code'));
        }
      });
      Promise.resolve(open(origin + '/api/auth/oauth2/authorize?' + params)).catch(reject);
    });
    if (!code) fail('handoff_denied');
    return await exchange({ origin, clientId, clients, key: freshKey() },
      { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier }, signal);
  } finally {
    listener.close();
    listener.closeAllConnections();
  }
}

// Re-use a token already rotated by another local process. Never forward a
// pending grant's request through a replacement login, even on the same host.
async function fresh(grant, signal) {
  if (grant.until > Date.now()) return grant;
  return updateGrant(current => {
    check(current?.key === grant.key && current.origin === grant.origin);
    if (current.until > Date.now()) return current;
    return exchange(current, { grant_type: 'refresh_token', refresh_token: current.refresh }, signal);
  });
}

async function rpc(grant, method, params, thread, signal, client) {
  // Cold recipient startup can consume the gateway's full 20-second deadline.
  // A lost send response would also lose the task ID needed to get the reply.
  const send = method === 'tools/call' && params.name === 'handoff_send';
  // The installation names the host, never a tool argument. This is display
  // context only. The same grant and opaque thread still route every reply.
  const source = send && clientOK(client) ? (client === 'claude' ? 'claude-code' : 'codex') : undefined;
  const value = await post(grant.origin, '/api/mcp', { jsonrpc: '2.0', id: 1, method, params },
    { grant, thread, source, signal, timeoutMs: send ? 24_000 : undefined });
  check(value.id === 1 && value.result && !value.error);
  return value.result;
}

export async function invoke(grant, thread, name, args, signal, client) {
  check(/^[a-f0-9]{64}$/.test(thread));
  const result = await rpc(await fresh(grant, signal), 'tools/call',
    { name, arguments: args }, thread, signal, client);
  const data = result.structuredContent;
  if (result.isError || !data) {
    const error = data?.error;
    fail(['forbidden', 'invalid', 'not_found', 'conflict', 'limit'].includes(error) ? error : 'handoff_unavailable');
  }
  return data;
}

async function approve(grant, { locale = 'zh-Hant', open, note = console.log, owner }, signal, verifyOnly = false) {
  const list = async () => (await rpc(grant, 'tools/list', {}, undefined, signal)).tools.map(t => t.name);
  const tools = await list();
  if (!tools.includes('handoff_send')) {
    // Never offer to re-enable an old account during a login change.
    if (verifyOnly) fail('handoff_login');
    if (!tools.includes('handoff_connect')) fail();
    const offer = await rpc(grant, 'tools/call', {
      name: 'handoff_connect', arguments: { locale },
    }, undefined, signal);
    const { url, code } = offer.structuredContent ?? {};
    check(!offer.isError && typeof url === 'string' && url.startsWith(grant.origin));
    const target = /^\/(?:zh-Hant\/|en\/)?connect\?ai=handoff&connection=([0-9a-f]{24})$/.exec(url.slice(grant.origin.length));
    check(target && code === target[1].slice(0, 6));
    note((locale === 'en' ? 'Confirm this code in Cairn: ' : '請在 Cairn 核對這六碼再同意交辦　') + code);
    await open(url);
    while (!(await list()).includes('handoff_send')) await sleep(3000, undefined, { signal });
  }
  const verified = await invoke(grant, freshKey(), 'handoff_agents', {}, signal);
  check(Array.isArray(verified.agents));
  if (owner && verified.owner !== owner) fail('handoff_account');
}

export async function connect(options) {
  const commit = await prepareConnection(options);
  await commit();
}

// Setup needs approval before editing profiles, but must not replace the
// active account or extend its client list until every profile is ready.
export async function prepareConnection(options) {
  const { clients, open, origin = 'https://cairn.ink', reauthorize = false } = options;
  check(Array.isArray(clients) && clients.length > 0 && clients.every(clientOK) && typeof open === 'function');
  checkOrigin(origin);
  const previous = readGrant();
  if (previous && previous.origin !== origin && !reauthorize) fail('handoff_origin');
  const timeout = AbortSignal.timeout(300_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    let grant;
    // Keep a verified same-account grant and its pending task routes. A saved
    // memory credential may be opaque to setup, especially on older hosts.
    if (previous?.origin === origin && (!reauthorize || options.owner)) {
      if (!options.owner && await options.confirmReuse?.() !== true) fail('handoff_account');
      try {
        const prior = await fresh(previous, signal);
        await approve(prior, options, signal, reauthorize);
        grant = prior;
      } catch (error) {
        if (error.code !== 'handoff_login' && !(reauthorize && error.code === 'handoff_account')) throw error;
      }
    }
    if (!grant) {
      grant = await authorize(origin, clients, open, signal);
      await approve(grant, options, signal);
    }
    return () => updateGrant(current => {
      signal.throwIfAborted();
      // A concurrent account change wins. Keep the latest rotated credentials
      // for the same account, including any refresh performed by fresh() above.
      check(current?.key === previous?.key);
      if (current?.key !== grant.key) return grant;
      return { ...current, clients: [...new Set([...current.clients, ...clients])] };
    });
  } catch (error) {
    if (timeout.aborted) fail('handoff_timeout');
    throw error;
  }
}

export function status(client) {
  try { return clientOK(client) && !!readGrant(client); }
  catch { return false; }
}
