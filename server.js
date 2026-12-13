const express = require('express');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = __dirname;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const modelCache = new Map();
const staticCache = new Map();

function compressPair(buf) {
  return {
    raw: buf,
    gz: zlib.gzipSync(buf, { level: 6 }),
    br: zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
    }),
  };
}

function getModelEntry(name) {
  if (!/^[a-z0-9_-]+$/i.test(name)) return null;
  if (modelCache.has(name)) return modelCache.get(name);
  const jsPath = path.join(ROOT, 'models', `${name}.js`);
  if (!fs.existsSync(jsPath)) return null;
  const src = fs.readFileSync(jsPath, 'utf8');
  const match = src.match(/'([^']+)'\s*;?\s*$/);
  if (!match) return null;
  const raw = Buffer.from(match[1], 'base64');
  const entry = compressPair(raw);
  modelCache.set(name, entry);
  return entry;
}

function sendCompressed(req, res, entry, contentType, cacheControl, etag, lastModified) {
  const ae = req.headers['accept-encoding'] || '';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Raw-Length', String(entry.raw.length));
  if (lastModified) res.setHeader('Last-Modified', new Date(lastModified).toUTCString());
  if (etag) {
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
  }

  if (ae.includes('br')) {
    res.setHeader('Content-Encoding', 'br');
    res.setHeader('Content-Length', String(entry.br.length));
    return res.end(entry.br);
  }
  if (ae.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(entry.gz.length));
    return res.end(entry.gz);
  }
  res.setHeader('Content-Length', String(entry.raw.length));
  return res.end(entry.raw);
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  next();
});

// Serve decoded binary GLB directly from models/*.js with Brotli/Gzip compression
app.get('/models/:name.glb', (req, res) => {
  const entry = getModelEntry(req.params.name);
  if (!entry) return res.status(404).end('Not found');
  return sendCompressed(req, res, entry, 'model/gltf-binary', 'public, max-age=86400');
});

// Serve compressible text/JS/CSS/HTML assets with cached Brotli/Gzip compression
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const reqPath = req.path === '/' ? '/index.html' : req.path;
  const ext = path.extname(reqPath).toLowerCase();
  const contentType = MIME[ext];
  if (!contentType) return next();

  const resolved = path.resolve(ROOT, '.' + reqPath);
  if (resolved !== ROOT && !resolved.startsWith(ROOT + path.sep)) return next();

  let stat;
  try {
    stat = fs.statSync(resolved);
    if (!stat.isFile()) return next();
  } catch {
    return next();
  }

  let entry = staticCache.get(resolved);
  if (!entry || entry.mtimeMs !== stat.mtimeMs) {
    const raw = fs.readFileSync(resolved);
    entry = { ...compressPair(raw), mtimeMs: stat.mtimeMs };
    staticCache.set(resolved, entry);
  }

  // El HTML y app.js se sirven sin caché larga (revalidan con ETag) para que
  // una nueva compilación llegue al navegador sin esperar 24 h. El resto de
  // estáticos y los modelos pueden cachearse.
  const cacheControl = reqPath === '/index.html' || reqPath === '/app.js'
    ? 'no-cache'
    : 'public, max-age=86400';
  const etag = '"' + stat.size.toString(16) + '-' + Math.round(stat.mtimeMs).toString(16) + '"';
  if (req.method === 'HEAD') {
    res.setHeader('Content-Type', contentType);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', new Date(stat.mtimeMs).toUTCString());
    return res.status(200).end();
  }
  return sendCompressed(req, res, entry, contentType, cacheControl, etag, stat.mtimeMs);
});

app.use(express.static(ROOT, { maxAge: '1d' }));

app.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
  // Warm GLB cache in background without blocking startup
  const order = ['esq', 'teg', 'car', 'res', 'dig', 'uri', 'rep', 'end', 'lin', 'ner', 'mus'];
  let i = 0;
  const warmNext = () => {
    if (i >= order.length) return;
    getModelEntry(order[i++]);
    setImmediate(warmNext);
  };
  setTimeout(warmNext, 20);
});
