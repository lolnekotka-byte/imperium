// Pocket Option HTTPS transport only. Does not change Telegram or synthetic data.
import https from 'node:https';
import tls from 'node:tls';
import { isIP } from 'node:net';

export function createPocketTransport(env = process.env) {
  const hosts = new Set((env.POCKET_API_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
  const proxyURL = env.POCKET_PROXY_URL ? new URL(env.POCKET_PROXY_URL) : null;
  if (proxyURL && (proxyURL.protocol !== 'https:' || proxyURL.username || proxyURL.password || proxyURL.pathname !== '/' || proxyURL.search || proxyURL.hash)) {
    throw new Error('POCKET_PROXY_URL must be an HTTPS origin without credentials.');
  }
  const token = env.POCKET_PROXY_TOKEN || '';
  const ca = env.POCKET_PROXY_CA_BASE64 ? Buffer.from(env.POCKET_PROXY_CA_BASE64, 'base64').toString() : undefined;
  if (proxyURL && (!token || /[\r\n]/.test(token))) throw new Error('Set POCKET_PROXY_TOKEN.');
  const agent = new https.Agent({ keepAlive: true, maxSockets: 16 });
  agent.createConnection = (options, callback) => {
    if (!proxyURL) { callback(new Error('Pocket gateway is not configured.')); return; }
    const target = options.hostname || options.host;
    const connect = https.request(proxyURL, {
     method: 'CONNECT', servername: '', path: target + ':' + (options.port || 443), agent: false,
      ca, headers: { Host: `${target}:${options.port || 443}`, 'Proxy-Authorization': `Bearer ${token}` },
    });
    let finished = false;
    const done = (error, socket) => {
      if (finished) { if (socket) socket.destroy(); return; }
      finished = true;
      callback(error, socket);
    };
    connect.setTimeout(10000, () => connect.destroy(new Error('Gateway connection timed out.')));
    connect.on('error', () => done(new Error('Pocket gateway connection failed.')));
    connect.on('connect', (reply, tunnel, head) => {
      connect.setTimeout(0);
      if (reply.statusCode !== 200 || head.length) { tunnel.destroy(); done(new Error('Pocket gateway refused connection.')); return; }
      const socket = tls.connect({ socket: tunnel, host: target, servername: isIP(target) ? undefined : target,
        rejectUnauthorized: true, ca: env.POCKET_TARGET_CA_BASE64 ? Buffer.from(env.POCKET_TARGET_CA_BASE64, 'base64').toString() : undefined });
      socket.setTimeout(10000, () => socket.destroy(new Error('Target TLS timed out.')));
      socket.once('error', () => done(new Error('Pocket target TLS failed.')));
      socket.once('secureConnect', () => { socket.setTimeout(0); done(null, socket); });
    });
    connect.end();
  };

  async function request(input, { method = 'GET', headers = {}, signal, timeoutMs = 15000 } = {}) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !hosts.has(url.hostname.toLowerCase())) {
      throw new Error('Pocket target is not in POCKET_API_HOSTS (HTTPS port 443 only).');
    }
    if (!proxyURL) throw new Error('Pocket gateway is not configured.');
    if (!['GET', 'HEAD'].includes(method)) throw new Error('Pocket transport permits read-only GET/HEAD requests.');
    const safeHeaders = new Headers(headers);
    for (const key of ['host', 'proxy-authorization', 'connection', 'transfer-encoding', 'content-length']) safeHeaders.delete(key);
    safeHeaders.set('accept-encoding', 'identity');
    const deadline = AbortSignal.timeout(timeoutMs);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    return new Promise((resolve, reject) => {
      const req = https.request(url, { method, headers: Object.fromEntries(safeHeaders), agent, signal: abort }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) res.destroy(new Error('Pocket response exceeds 8 MB.'));
          else chunks.push(chunk);
        });
        res.on('error', () => reject(new Error('Pocket response interrupted.')));
        res.on('end', () => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value);
          const empty = method === 'HEAD' || [204, 205, 304].includes(res.statusCode);
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status: res.statusCode, headers: responseHeaders }));
        });
      });
      req.on('error', () => reject(new Error('Pocket request failed; direct fallback is disabled.')));
      req.end();
    });
  }
  return { request, close: () => agent.destroy(), configured: Boolean(proxyURL && hosts.size) };
}

let transport;
export function pocketFetch(url, options) {
  transport ||= createPocketTransport();
  return transport.request(url, options);
}
