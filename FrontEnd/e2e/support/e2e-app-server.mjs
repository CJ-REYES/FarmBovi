import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../../dist');
const APP_PORT = Number(process.env.E2E_APP_PORT || 4179);
const API_HOST = process.env.E2E_API_HOST || '127.0.0.1';
const API_PORT = Number(process.env.E2E_API_PORT || 5189);

let swVersionOverride = null;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8'
};

function proxyToBackend(req, res) {
  const headers = { ...req.headers, host: `${API_HOST}:${API_PORT}` };
  const proxyReq = http.request(
    {
      hostname: API_HOST,
      port: API_PORT,
      path: req.url,
      method: req.method,
      headers
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ title: 'E2E Proxy Error', detail: err.message }));
  });

  req.pipe(proxyReq);
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${APP_PORT}`);
  const pathname = decodeURIComponent(reqUrl.pathname);

  // Endpoint de control determinista solo para escenario L (actualización real de sw.js)
  if (pathname === '/__e2e/sw-version') {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        try {
          const parsed = raw ? JSON.parse(raw) : {};
          swVersionOverride = typeof parsed.version === 'string' && parsed.version.trim()
            ? parsed.version.trim()
            : null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ swVersionOverride }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ swVersionOverride }));
    return;
  }

  // Reenviar /api y /health al backend real ASP.NET Core .NET 10
  if (pathname.startsWith('/api/') || pathname === '/api' || pathname === '/health') {
    proxyToBackend(req, res);
    return;
  }

  const normalized = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(DIST_DIR, normalized === '/' ? 'index.html' : normalized);

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const baseName = path.basename(filePath);

  const headers = { 'Content-Type': contentType };
  if (baseName === 'sw.js' || baseName === 'index.html' || baseName === 'manifest.webmanifest') {
    headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    if (baseName === 'sw.js') {
      headers['Service-Worker-Allowed'] = '/';
    }
  } else if (pathname.startsWith('/assets/')) {
    headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  }

  if (baseName === 'sw.js') {
    let body = fs.readFileSync(filePath, 'utf8');
    if (swVersionOverride) {
      body += `\n/* E2E_SW_RELEASE:${swVersionOverride} */\n`;
    }
    res.writeHead(200, headers);
    res.end(body);
    return;
  }

  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
});

server.listen(APP_PORT, '127.0.0.1', () => {
  console.log(`[e2e-app-server] Serving ${DIST_DIR} on http://127.0.0.1:${APP_PORT} -> API http://${API_HOST}:${API_PORT}`);
});
