import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureProvider, generateWithProvider, getProviderModels, providerStatus, removeProvider, syncProviders } from './server/api-providers.mjs';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)));
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);
const publicFiles = new Set(['index.html', 'styles.css', 'src/app.js', 'src/api-adapters.js', 'src/core.js', 'src/canvas-workspace.js']);

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  response.end(body);
}

function hasSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin || !request.headers.host) return false;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

async function readJson(request, maximumBytes = 120_000) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumBytes) throw new Error('请求内容过大。');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('请求格式无效。');
  }
}

async function handleApiRequest(request, response, pathname) {
  if (request.method === 'GET' && pathname === '/api/providers/status') {
    sendJson(response, 200, { providers: providerStatus() });
    return true;
  }
  if (!pathname.startsWith('/api/providers/')) return false;
  if (request.method !== 'POST' || !hasSameOrigin(request)) {
    sendJson(response, 403, { error: '仅允许来自本地画布的请求。' });
    return true;
  }

  const body = await readJson(request, pathname === '/api/providers/generate' ? 22 * 1024 * 1024 : 120_000);
  try {
    if (pathname === '/api/providers/sync') {
      sendJson(response, 200, { providers: await syncProviders(body.apis) });
      return true;
    }
    if (pathname === '/api/providers/configure') {
      sendJson(response, 200, configureProvider(body.api, body.credential));
      return true;
    }
    if (pathname === '/api/providers/remove') {
      removeProvider(String(body.id || ''));
      sendJson(response, 200, { ok: true });
      return true;
    }
    if (pathname === '/api/providers/models') {
      sendJson(response, 200, await getProviderModels(String(body.id || '')));
      return true;
    }
    if (pathname === '/api/providers/generate') {
      const controller = new AbortController();
      response.on('close', () => {
        if (!response.writableEnded) controller.abort();
      });
      const images = await generateWithProvider(body, controller.signal);
      if (!response.destroyed) sendJson(response, 200, { images });
      return true;
    }
    sendJson(response, 404, { error: '本地 API 路由不存在。' });
    return true;
  } catch (error) {
    const status = error?.name === 'AbortError' ? 499 : 400;
    if (!response.destroyed) sendJson(response, status, { error: String(error?.message || '请求失败。').slice(0, 360) });
    return true;
  }
}

const server = http.createServer((request, response) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url || '/', 'http://localhost').pathname);
  } catch {
    response.writeHead(400).end('Bad request');
    return;
  }
  if (pathname.startsWith('/api/')) {
    handleApiRequest(request, response, pathname).catch(() => {
      if (!response.destroyed) sendJson(response, 400, { error: '本地请求无法处理。' });
    });
    return;
  }
  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!publicFiles.has(relativePath)) {
    response.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end('Not found');
    return;
  }
  const filePath = resolve(root, relativePath);

  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    response.writeHead(403).end('Forbidden');
    return;
  }

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    response.writeHead(404).end('Not found');
    return;
  }

  response.writeHead(200, {
    'Content-Type': contentTypes.get(extname(filePath)) || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  });
  createReadStream(filePath).pipe(response);
});

server.listen(port, host, () => {
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  process.stdout.write(`Infinite Canvas is available at http://${displayHost}:${port}\n`);
});
