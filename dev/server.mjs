// Local server, an equivalent of `netlify dev` without the CLI: serves public/, runs the API
// function in-process against a local Blobs server, and with MOCK_PI=1 replaces the Pi SDK by
// dev/pi-mock.js and the Pi Platform API by dev/fake-pi.mjs. Listens on 127.0.0.1 only.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocal } from './local.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const MOCK = process.env.MOCK_PI === '1';
const local = await startLocal({ dir: process.env.BLOBS_DIR || join(root, '.blobs') });
const { default: api } = await import('../netlify/functions/api.mjs');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8' };
const SDK_TAG = '<script src="https://sdk.minepi.com/pi-sdk.js" defer></script>';
// The "/*" block of public/_headers, the same headers Netlify sends in production.
const HEADERS = Object.fromEntries((await readFile(join(root, 'public/_headers'), 'utf8')).split('\n')
  .filter((l) => /^\s+[\w-]+:/.test(l)).map((l) => [l.trim().split(':')[0], l.slice(l.indexOf(':') + 1).trim()]));

async function devPi(req, url, body) {
  const { fake } = local;
  const path = url.pathname.slice('/__dev/pi'.length);
  if (path === '/incomplete') {
    const uid = fake.uidOf(url.searchParams.get('username'));
    return [...fake.payments.values()].find((p) => p.user_uid === uid && p.transaction && !p.status.developer_completed && !p.status.cancelled) || null;
  }
  if (path === '/payments' && req.method === 'POST') {
    const { username, amount, memo, metadata } = JSON.parse(body || '{}');
    return { identifier: fake.createPayment({ username, amount, memo, metadata }) };
  }
  const m = /^\/payments\/([\w-]+)(\/sign)?$/.exec(path);
  if (m && m[2] && req.method === 'POST') return { txid: fake.sign(m[1]) };
  if (m && !m[2]) return fake.payments.get(m[1]) || null;
  throw Object.assign(new Error('not found'), { status: 404 });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const onLocalhost = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
  try {
    if (url.pathname.startsWith('/api/')) {
      const r = await api(new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, body: body ?? null }));
      res.writeHead(r.status, Object.fromEntries(r.headers));
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    if (MOCK && onLocalhost && url.pathname.startsWith('/__dev/')) {
      if (url.pathname === '/__dev/pi-mock.js') {
        res.writeHead(200, { 'content-type': TYPES['.js'] });
        return res.end(await readFile(join(root, 'dev/pi-mock.js')));
      }
      const data = await devPi(req, url, body);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(data));
    }
    const file = normalize(join(root, 'public', url.pathname === '/' ? 'index.html' : url.pathname));
    if (!file.startsWith(join(root, 'public')) || file.endsWith('_headers')) throw Object.assign(new Error('forbidden'), { status: 403 });
    let content = await readFile(file);
    if (file.endsWith('index.html') && MOCK && onLocalhost) content = content.toString().replace(SDK_TAG, '<script src="/__dev/pi-mock.js"></script>');
    res.writeHead(200, { ...HEADERS, 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(content);
  } catch (e) {
    res.writeHead(e.status || (e.code === 'ENOENT' ? 404 : 500), { 'content-type': 'text/plain' });
    res.end(e.code === 'ENOENT' ? 'Not found' : String(e.message));
  }
});

server.listen(Number(process.env.PORT ?? 8888), '127.0.0.1', () => {
  console.log(`Humanly dev server on http://localhost:${server.address().port}/ (mock Pi: ${MOCK ? 'on' : 'off'})`);
});
