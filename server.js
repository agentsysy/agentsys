'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const CLIENT_DIR = path.resolve(__dirname, '.products/client');
const SERVER_DIR = path.resolve(__dirname, '.products/server');
const CLIENT_DIST = path.join(CLIENT_DIR, 'dist/client');

// Ensure the static client bundle is built if dist/client does not exist yet.
if (!fs.existsSync(path.join(CLIENT_DIST, 'index.html'))) {
  const { build } = require(path.join(CLIENT_DIR, 'tools/build.js'));
  build(CLIENT_DIST);
}

const { createApiServer } = require(path.join(SERVER_DIR, 'server/api-server'));
const { resolveAsset, TYPES, CLIENT_HEADERS } = require(path.join(CLIENT_DIR, 'cli.js'));

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const TOKEN = process.env.AGENTSYS_TOKEN || '';
const TRUST_UPSTREAM_PROXY = process.env.AGENTSYS_TRUST_PROXY === '1';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const PROXY_LOOPBACK_BOUND = LOOPBACK_HOSTS.has(HOST) || /^127\./.test(HOST);
const ALLOWED_HOSTS = new Set(
  String(process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean)
);
const ALLOWED_ORIGINS = new Set(
  String(process.env.AGENTSYS_ALLOWED_ORIGINS || '')
    .split(',')
    .map(value => value.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean)
);

// Allow embedding in the AI Studio preview iframe while keeping other security headers intact.
const STATIC_HEADERS = { ...CLIENT_HEADERS };
delete STATIC_HEADERS['X-Frame-Options'];

function injectClientConfig(html) {
  return String(html).replace(
    '<head>',
    () => '<head><script>globalThis.AGENTSYS_CLIENT=true;globalThis.AGENTSYS_DEFAULT_SERVER=location.origin;</script>'
  );
}

function parseHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s\\/@?#]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    if (parsed.host.toLowerCase() !== trimmed.toLowerCase()) {
      // Allow canonical host match ignoring explicit :80 port if omitted by URL parser.
      if (!trimmed.endsWith(':80') || parsed.hostname.toLowerCase() !== trimmed.slice(0, -3).toLowerCase()) {
        return null;
      }
    }
    return { host: trimmed.toLowerCase(), hostname: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

function parseOriginHeader(rawOrigin) {
  if (typeof rawOrigin !== 'string') return null;
  const trimmed = rawOrigin.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return {
      origin: parsed.origin,
      originLower: parsed.origin.toLowerCase(),
      host: parsed.host.toLowerCase(),
      hostname: parsed.hostname.toLowerCase(),
      protocol: parsed.protocol,
    };
  } catch {
    return null;
  }
}

function sendJsonError(res, status, code, message) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(JSON.stringify({ error: { code, message } }));
}

function ensureIframeHttpsCookie(cookie, isHttps, crossSite) {
  let out = String(cookie);
  if (isHttps && !/;\s*Secure\b/i.test(out)) out += '; Secure';
  if (isHttps && crossSite) {
    if (/;\s*SameSite=[^;]+/i.test(out)) out = out.replace(/;\s*SameSite=[^;]+/i, '; SameSite=None');
    else out += '; SameSite=None';
    if (!/;\s*Partitioned\b/i.test(out)) out += '; Partitioned';
  }
  return out;
}

async function start() {
  const apiServer = createApiServer({
    dataDir: DATA_DIR,
    host: '127.0.0.1',
    token: TOKEN,
    name: process.env.AGENTSYS_NAME || 'AgentSys',
    trustProxy: true,
    allowSharedData: true,
    blockPrivateNet: process.env.AGENTSYS_NET_DENY_PRIVATE !== '0',
  });

  const apiBase = await apiServer.listen(0);
  const apiUrl = new URL(apiBase);
  const apiPort = Number(apiUrl.port);

  function proxyApi(req, res, parsedUrl) {
    const parsedHost = parseHostHeader(req.headers.host);
    if (!parsedHost) {
      return sendJsonError(res, 400, 'invalid_request', 'Invalid Host header');
    }
    if (ALLOWED_HOSTS.size > 0) {
      if (!ALLOWED_HOSTS.has(parsedHost.hostname)) {
        return sendJsonError(res, 403, 'forbidden', 'Unexpected Host header');
      }
    } else if (PROXY_LOOPBACK_BOUND && !LOOPBACK_HOSTS.has(parsedHost.hostname)) {
      return sendJsonError(res, 403, 'forbidden', 'Unexpected Host header');
    }

    const isHttps = Boolean(
      req.socket?.encrypted ||
        /^https$/i.test(String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim())
    );
    const hasOrigin = req.headers.origin !== undefined;
    const parsedOrigin = hasOrigin ? parseOriginHeader(req.headers.origin) : null;
    if (hasOrigin && !parsedOrigin) {
      return sendJsonError(res, 403, 'forbidden', 'Invalid Origin header');
    }

    const sameHostOrigin = Boolean(
      parsedOrigin && parsedOrigin.host === parsedHost.host && (!isHttps || parsedOrigin.protocol === 'https:')
    );
    const explicitOrigin = Boolean(parsedOrigin && ALLOWED_ORIGINS.has(parsedOrigin.originLower));
    const localLoopbackOrigin = Boolean(
      parsedOrigin && PROXY_LOOPBACK_BOUND && !TOKEN && LOOPBACK_HOSTS.has(parsedOrigin.hostname)
    );
    const originAllowed = !hasOrigin || sameHostOrigin || explicitOrigin || localLoopbackOrigin;

    const method = String(req.method || 'GET').toUpperCase();
    const rel = parsedUrl.pathname.slice('/api/'.length).replace(/\/+$/, '');
    if (hasOrigin && !originAllowed && (rel === 'auth/session' || !['GET', 'HEAD', 'OPTIONS'].includes(method))) {
      return sendJsonError(res, 403, 'forbidden', 'This origin is not allowed');
    }

    const headers = { ...req.headers };
    headers.host = `127.0.0.1:${apiPort}`;

    const clientIp = String(req.socket?.remoteAddress || '');
    if (TRUST_UPSTREAM_PROXY && req.headers['x-forwarded-for']) {
      headers['x-forwarded-for'] = String(req.headers['x-forwarded-for']);
    } else if (clientIp) {
      headers['x-forwarded-for'] = clientIp;
    } else {
      delete headers['x-forwarded-for'];
    }

    if (sameHostOrigin) {
      headers.origin = `http://127.0.0.1:${apiPort}`;
    } else if (hasOrigin && !originAllowed) {
      // Never let a disallowed cross-origin header trigger CORS or bypass internal checks.
      headers.origin = 'null';
    }

    const crossSiteContext =
      String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site' ||
      Boolean(parsedOrigin && parsedOrigin.hostname !== parsedHost.hostname);

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: apiPort,
        path: parsedUrl.pathname + parsedUrl.search,
        method: req.method,
        headers,
      },
      proxyRes => {
        const resHeaders = { ...proxyRes.headers };
        if (parsedOrigin && originAllowed && resHeaders['access-control-allow-origin']) {
          resHeaders['access-control-allow-origin'] = parsedOrigin.origin;
        } else {
          delete resHeaders['access-control-allow-origin'];
          delete resHeaders['access-control-allow-credentials'];
        }
        if (resHeaders['set-cookie']) {
          const list = Array.isArray(resHeaders['set-cookie']) ? resHeaders['set-cookie'] : [resHeaders['set-cookie']];
          resHeaders['set-cookie'] = list.map(cookie => ensureIframeHttpsCookie(cookie, isHttps, crossSiteContext));
        }
        res.writeHead(proxyRes.statusCode || 502, resHeaders);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', err => {
      if (!res.headersSent) {
        sendJsonError(res, 502, 'bad_gateway', err.message);
      } else {
        res.destroy();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
    });

    req.pipe(proxyReq);
  }

  async function serveStatic(req, res, parsedUrl) {
    let pathname;
    try {
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Bad request');
    }

    if (pathname === '/') pathname = '/index.html';

    let file;
    try {
      file = await resolveAsset(CLIENT_DIST, pathname, {
        fallback: !path.extname(pathname) || /^\/(?:p|library|ext|plugins|environments|settings)\//.test(pathname),
      });
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('The client file could not be read');
    }

    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }

    fs.readFile(file, (error, data) => {
      if (error) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      if (file === path.join(CLIENT_DIST, 'index.html')) {
        data = Buffer.from(injectClientConfig(data));
      }
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        ...STATIC_HEADERS,
      });
      res.end(data);
    });
  }

  const server = http.createServer((req, res) => {
    const rawUrl = req.url;
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
      return sendJsonError(res, 400, 'invalid_request', 'Invalid request URL');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, 'http://localhost');
    } catch {
      return sendJsonError(res, 400, 'invalid_request', 'Invalid request URL');
    }
    if (parsedUrl.pathname.startsWith('/api/')) {
      return proxyApi(req, res, parsedUrl);
    }
    serveStatic(req, res, parsedUrl).catch(err => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err.message);
      }
    });
  });

  server.listen(PORT, HOST, () => {
    console.log(`AgentSys listening on http://${HOST}:${PORT}`);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    await apiServer.close();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch(err => {
  console.error(err);
  process.exit(1);
});
