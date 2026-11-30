// Run on your own computer or any Node host.   npm start      (real GitHub)
//                                              npm run demo   (fake GitHub, no account needed)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createApp } from './core/app.js';

const demo = process.argv.includes('--demo');
if (!demo) {
  try {
    process.loadEnvFile('.env');
  } catch {
    // no .env file: use real environment variables
  }
}

let env = process.env;
let options = {};
if (demo) {
  const { createFakeGitHub } = await import('./fake-github.js');
  env = {
    GITHUB_TOKEN: 'demo', GITHUB_OWNER: 'demo', GITHUB_REPO: 'my-data',
    ADMIN_PASSWORD: 'demo-password-123', ENCRYPTION_KEY: 'demo-only-encryption-key-0123456789abcdef',
  };
  options = { fetch: createFakeGitHub().fetch, store: { spacingMs: 0, batchMs: 50 } };
}

const handle = createApp(env, options);
const STATIC = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/app.css': ['app.css', 'text/css'],
  '/sdk.js': ['sdk.js', 'text/javascript'],
  '/sdk.d.ts': ['sdk.d.ts', 'text/plain'],
};
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!url.pathname.startsWith('/api/')) {
      const file = STATIC[url.pathname];
      if (!file) return res.writeHead(404).end('Not found');
      const body = await readFile(new URL(`../public/${file[0]}`, import.meta.url));
      const cors = url.pathname.startsWith('/sdk') ? { 'Access-Control-Allow-Origin': '*' } : {};
      return res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8`, ...SECURITY, ...cors }).end(body);
    }
    // Behind a reverse proxy you trust, set TRUST_PROXY=true to rate-limit by the real visitor IP.
    const forwarded = process.env.TRUST_PROXY === 'true' && req.headers['x-forwarded-for']?.split(',').at(-1).trim();
    if (process.env.TRUST_PROXY === 'true' && req.headers['x-forwarded-proto'] === 'https') url.protocol = 'https:';
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: 'half',
    });
    const response = await handle(request, { ip: forwarded || req.socket.remoteAddress });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) return res.end();
    await pipeline(Readable.fromWeb(response.body), res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

const port = Number(process.env.PORT || 8787);
const host = demo ? '127.0.0.1' : process.env.HOST || '0.0.0.0';
server.listen(port, host, () => {
  console.log(`RepoStash running at http://localhost:${port}`);
  if (demo) console.log('DEMO MODE: data lives in memory only. Password: demo-password-123');
});
