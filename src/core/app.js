// The HTTP API. createApp() returns handle(request) -> Response, shared by
// the Cloudflare Worker (src/worker.js) and the Node server (src/node.js).
import { GitHub } from './github.js';
import { RepoStore } from './store.js';
import { checkCollectionName, checkFields, userValues, validateRecord, runQuery } from './records.js';
import { HttpError, Limiter, randomHex, sha256Hex, safeEqual, isPlainObject } from './util.js';

const SCHEMA = '_system/schema.json';
const KEYS = '_system/keys.json';
const dataPath = (name) => `data/${name}.json`;
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const MAX_JSON = 1_000_000;
const MB = 1_000_000;
const CACHEABLE_FILE = MB;
// A size setting in MB, kept within what a 128 MB server can handle.
const sizeSetting = (value, fallback, max) => Math.min(Number(value) > 0 ? Number(value) : fallback, max) * MB;
const SESSION_MS = 8 * 3_600_000;
const FILE_PATH = /^files\/(public|private)\/[a-f0-9]{16}-[A-Za-z0-9._-]{1,80}$/;
// Only these are shown inline. Everything else downloads, so uploads can't run scripts on your domain.
const INLINE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', mp4: 'video/mp4', mp3: 'audio/mpeg' };

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });

async function readBytes(request, max) {
  const tooBig = () => new HttpError(413, `Request body is larger than ${max} bytes.`);
  if (Number(request.headers.get('content-length') || 0) > max) throw tooBig();
  if (!request.body) return new Uint8Array();
  // When the size is announced, fill one buffer instead of collecting and then copying.
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared) {
    const buffer = new Uint8Array(declared);
    let filled = 0;
    for await (const chunk of request.body) {
      if (filled + chunk.length > declared) throw tooBig();
      buffer.set(chunk, filled);
      filled += chunk.length;
    }
    return buffer.subarray(0, filled);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > max) throw tooBig();
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function readJson(request) {
  const bytes = await readBytes(request, MAX_JSON);
  let value;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, 'Body must be valid JSON.');
  }
  if (!isPlainObject(value)) throw new HttpError(400, 'Body must be a JSON object.');
  return value;
}

export function createApp(env, options = {}) {
  const missing = ['GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_REPO', 'ADMIN_PASSWORD'].filter((k) => !env[k]);
  if (env.ADMIN_PASSWORD && env.ADMIN_PASSWORD.length < 12) missing.push('ADMIN_PASSWORD (must be 12+ characters)');

  const gh = new GitHub({
    token: env.GITHUB_TOKEN,
    owner: env.GITHUB_OWNER || '',
    repo: env.GITHUB_REPO || '',
    branch: env.GITHUB_BRANCH || 'main',
    fetch: options.fetch,
  });
  const maxUpload = sizeSetting(env.MAX_FILE_MB, 25, 40);
  let uploading = 0;
  const store = new RepoStore(gh, {
    maxDocBytes: sizeSetting(env.MAX_COLLECTION_MB, 5, 10),
    encryptionKey: env.ENCRYPTION_KEY,
    cacheTtlMs: env.CACHE_TTL_SECONDS ? Number(env.CACHE_TTL_SECONDS) * 1000 : undefined,
    ...options.store,
  });
  const limiter = new Limiter();
  const fileCache = new Map();
  let fileCacheBytes = 0;
  let repoCheck = null;

  const allowedOrigins = (env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim());

  // Refuse to store data in a public repository unless the owner explicitly asks for it.
  async function ensureRepo() {
    if (!repoCheck || Date.now() - repoCheck.at > 300_000) {
      repoCheck = { ...(await gh.repoInfo()), at: Date.now() };
    }
    if (!repoCheck.private && env.ALLOW_PUBLIC_REPO !== 'true') {
      throw new HttpError(403, 'The data repository is PUBLIC, so anyone could read everything in it. Make it private (or set ALLOW_PUBLIC_REPO=true if you really mean it).');
    }
  }

  const sessionSignature = async (expires) => sha256Hex(`${await sha256Hex(env.ADMIN_PASSWORD)}:${env.SESSION_SECRET || ''}:${expires}`);

  async function isAdmin(token) {
    const [expires, signature] = (token || '').split('.');
    if (!signature || !(Number(expires) > Date.now())) return false;
    return safeEqual(signature, await sessionSignature(expires));
  }

  const loadSchema = async () => (await store.read(SCHEMA)).data || { collections: {} };
  const loadKeys = async () => (await store.read(KEYS)).data?.keys || [];

  async function getCollection(name) {
    const { collections } = await loadSchema();
    if (!has(collections, name)) throw new HttpError(404, `No collection called "${name}".`);
    return collections[name];
  }

  async function loadRecords(name) {
    const data = (await store.read(dataPath(name))).data ?? [];
    if (!Array.isArray(data)) throw new HttpError(500, `${dataPath(name)} should contain a JSON list.`);
    return data;
  }

  // Who is calling? -> { admin } | { key } | { anonymous }
  async function identify(request) {
    const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    const token = request.headers.get('x-api-key') || bearer;
    if (!token) return { anonymous: true };
    if (await isAdmin(token)) return { admin: true };
    const hash = await sha256Hex(token);
    const key = (await loadKeys()).find((k) => safeEqual(k.hash, hash));
    if (!key) throw new HttpError(401, 'Invalid or revoked API key.');
    return { key };
  }

  // action: 'read' | 'write'. target: collection name, or '*' for files.
  function allowed(who, action, target) {
    if (who.admin) return true;
    if (!who.key) return false;
    if (action === 'write' && who.key.access !== 'write') return false;
    return who.key.collections.includes('*') || who.key.collections.includes(target);
  }

  function requireAccess(who, action, target) {
    if (!allowed(who, action, target)) {
      throw new HttpError(who.anonymous ? 401 : 403, who.anonymous ? 'An API key is required.' : 'This key does not allow that.');
    }
  }

  // ---------- records ----------

  async function createRecords(name, inputs) {
    if (!inputs.length || inputs.length > 500) throw new HttpError(400, 'Send between 1 and 500 records.');
    const def = await getCollection(name);
    const values = inputs.map(userValues);
    return store.mutate(
      dataPath(name),
      async (data) => {
        const current = await getCollection(name);
        const records = data ?? [];
        const now = new Date().toISOString();
        const created = values.map((v) => {
          const record = { id: randomHex(8), ...v, _rev: 1, _createdAt: now, _updatedAt: now };
          validateRecord(record, current, records);
          records.push(record);
          return record;
        });
        return { data: records, result: created };
      },
      { encrypt: def.encrypted, message: `Add ${values.length} record(s) to ${name}` },
    );
  }

  async function changeRecord(name, id, patch, expectedRev) {
    const def = await getCollection(name);
    return store.mutate(
      dataPath(name),
      async (data) => {
        const current = await getCollection(name);
        const records = data ?? [];
        const index = records.findIndex((r) => r.id === id);
        if (index < 0) throw new HttpError(404, 'Record not found.');
        const old = records[index];
        if (expectedRev !== undefined && Number(expectedRev) !== old._rev) {
          throw new HttpError(409, `Someone else changed this record (now at revision ${old._rev}). Reload and try again.`);
        }
        if (patch === null) {
          records.splice(index, 1);
          return { data: records, result: old };
        }
        const next = { ...old, ...patch, _rev: (old._rev || 0) + 1, _updatedAt: new Date().toISOString() };
        validateRecord(next, current, records.filter((_, i) => i !== index));
        records[index] = next;
        return { data: records, result: next };
      },
      { encrypt: def.encrypted, message: `${patch === null ? 'Delete' : 'Update'} ${name}/${id}` },
    );
  }

  // ---------- files ----------

  async function uploadFile(request, url) {
    const visibility = url.searchParams.get('visibility') || 'private';
    if (!['public', 'private'].includes(visibility)) throw new HttpError(400, 'visibility must be public or private.');
    const name = (url.searchParams.get('name') || 'file').replace(/[^A-Za-z0-9._-]+/g, '-').slice(-80);
    // Several big uploads at once could run the server out of memory, so make them take turns.
    const expected = Number(request.headers.get('content-length')) || maxUpload;
    if (uploading && uploading + expected > maxUpload) {
      throw new HttpError(429, 'Another large upload is in progress. Try again in a moment.', { retryAfter: 5 });
    }
    uploading += expected;
    try {
      const bytes = await readBytes(request, maxUpload);
      if (!bytes.length) throw new HttpError(400, 'The file is empty.');
      const path = `files/${visibility}/${randomHex(8)}-${name}`;
      await store.upload(path, bytes, `Upload ${path}`);
      return json({ path, url: `${url.origin}/api/v1/${path}`, size: bytes.length, visibility }, 201);
    } finally {
      uploading -= expected;
    }
  }

  // Small files are kept in memory; large ones are streamed straight through.
  async function fetchFile(path) {
    const res = await gh.openFile(path);
    if (!res) throw new HttpError(404, 'File not found.');
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (size <= CACHEABLE_FILE) {
      const { done, value } = await reader.read();
      if (done) {
        const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
        if (fileCacheBytes + bytes.length > 20 * MB) {
          fileCache.clear();
          fileCacheBytes = 0;
        }
        fileCache.set(path, bytes);
        fileCacheBytes += bytes.length;
        return bytes;
      }
      chunks.push(value);
      size += value.length;
    }
    return new ReadableStream({
      async pull(controller) {
        if (chunks.length) return controller.enqueue(chunks.shift());
        const { done, value } = await reader.read();
        done ? controller.close() : controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
  }

  async function serveFile(path) {
    const body = fileCache.get(path) ?? (await fetchFile(path));
    const type = INLINE_TYPES[path.split('.').pop().toLowerCase()];
    return new Response(body, {
      headers: {
        'Content-Type': type || 'application/octet-stream',
        'Content-Disposition': type ? 'inline' : 'attachment',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': path.startsWith('files/public/') ? 'public, max-age=300' : 'no-store',
      },
    });
  }

  // ---------- routes ----------

  async function publicApi(request, url, parts, ip) {
    const method = request.method;
    const who = await identify(request);
    if (who.anonymous) limiter.hit(`anon:${ip}`, 120, 60_000);
    else if (who.key && method !== 'GET') limiter.hit(`write:${who.key.id}`, 60, 60_000);
    await ensureRepo();

    if (parts[0] === 'files') {
      if (method === 'POST' && parts.length === 1) {
        requireAccess(who, 'write', '*');
        return uploadFile(request, url);
      }
      const path = parts.join('/');
      if (method === 'GET' && FILE_PATH.test(path)) {
        if (!path.startsWith('files/public/')) requireAccess(who, 'read', '*');
        return serveFile(path);
      }
      throw new HttpError(404, 'File not found.');
    }

    const [name, id, extra] = parts;
    if (!name || extra) throw new HttpError(404, 'Not found.');
    const { collections } = await loadSchema();
    const def = has(collections, name) ? collections[name] : null;

    if (method === 'GET') {
      const isPublic = def?.access === 'public-read';
      if (!isPublic) requireAccess(who, 'read', name);
      if (!def) throw new HttpError(404, `No collection called "${name}".`);
      const records = await loadRecords(name);
      const cache = isPublic && who.anonymous ? { 'Cache-Control': 'public, max-age=15' } : {};
      if (id) {
        const record = records.find((r) => r.id === id);
        if (!record) throw new HttpError(404, 'Record not found.');
        return json({ data: record }, 200, cache);
      }
      return json(runQuery(records, url.searchParams), 200, cache);
    }

    requireAccess(who, 'write', name);
    if (method === 'POST' && !id) {
      const body = await readJson(request);
      const bulk = Array.isArray(body.records);
      const created = await createRecords(name, bulk ? body.records : [body]);
      return json({ data: bulk ? created : created[0] }, 201);
    }
    if (method === 'PATCH' && id) {
      const body = await readJson(request);
      const expected = request.headers.get('if-match')?.replaceAll('"', '') ?? body._rev;
      return json({ data: await changeRecord(name, id, userValues(body), expected) });
    }
    if (method === 'DELETE' && id) {
      const expected = request.headers.get('if-match')?.replaceAll('"', '');
      return json({ data: await changeRecord(name, id, null, expected) });
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  async function adminApi(request, url, parts, ip) {
    const method = request.method;
    const [section, name, action] = parts;

    if (section === 'login' && method === 'POST') {
      limiter.check(`login:${ip}`, 5, 900_000);
      limiter.check('login:all', 50, 900_000);
      const { password } = await readJson(request);
      if (typeof password !== 'string' || !safeEqual(await sha256Hex(password), await sha256Hex(env.ADMIN_PASSWORD))) {
        limiter.add(`login:${ip}`, 900_000);
        limiter.add('login:all', 900_000);
        throw new HttpError(401, 'Wrong password.');
      }
      const expires = Date.now() + SESSION_MS;
      return json({ token: `${expires}.${await sessionSignature(String(expires))}`, expires });
    }

    const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    if (!(await isAdmin(bearer))) throw new HttpError(401, 'Please sign in.');

    if (section === 'status' && method === 'GET') {
      const info = await gh.repoInfo();
      repoCheck = { ...info, at: Date.now() };
      return json({
        repo: `${gh.owner}/${gh.repo}`,
        branch: gh.branch,
        private: info.private,
        canWrite: info.canWrite,
        branchExists: await gh.branchExists(),
        encryptionReady: (env.ENCRYPTION_KEY || '').length >= 32,
        rate: gh.rate,
        writesLastHour: store.writesInLast(3_600_000),
      });
    }

    await ensureRepo();

    if (section === 'collections') {
      if (!name && method === 'GET') {
        const { collections } = await loadSchema();
        return json({ data: Object.entries(collections).map(([n, def]) => ({ name: n, ...def })) });
      }
      if (!name && method === 'POST') {
        const body = await readJson(request);
        checkCollectionName(body.name);
        const def = {
          fields: checkFields(body.fields),
          access: body.access === 'public-read' ? 'public-read' : 'private',
          encrypted: Boolean(body.encrypted),
          createdAt: new Date().toISOString(),
        };
        if (def.encrypted && (env.ENCRYPTION_KEY || '').length < 32) throw new HttpError(400, 'Set ENCRYPTION_KEY (32+ characters) first.');
        if (def.encrypted && def.access === 'public-read') throw new HttpError(400, 'A public collection cannot also be encrypted.');
        await store.mutate(
          SCHEMA,
          (doc) => {
            const schema = doc || { collections: {} };
            if (has(schema.collections, body.name)) throw new HttpError(409, 'That collection already exists.');
            schema.collections[body.name] = def;
            return { data: schema, result: def };
          },
          { message: `Create collection ${body.name}` },
        );
        return json({ data: { name: body.name, ...def } }, 201);
      }
      checkCollectionName(name);
      if (!action && method === 'PATCH') {
        const body = await readJson(request);
        const updated = await store.mutate(
          SCHEMA,
          (schema) => {
            if (!schema || !has(schema.collections, name)) throw new HttpError(404, 'Collection not found.');
            const def = schema.collections[name];
            if (body.fields !== undefined) def.fields = checkFields(body.fields);
            if (body.access !== undefined) def.access = body.access === 'public-read' ? 'public-read' : 'private';
            if (def.encrypted && def.access === 'public-read') throw new HttpError(400, 'An encrypted collection cannot be public.');
            return { data: schema, result: def };
          },
          { message: `Change collection ${name}` },
        );
        return json({ data: { name, ...updated } });
      }
      if (!action && method === 'DELETE') {
        await store.mutate(
          SCHEMA,
          (schema) => {
            if (!schema || !has(schema.collections, name)) throw new HttpError(404, 'Collection not found.');
            delete schema.collections[name];
            return { data: schema, result: true };
          },
          { message: `Delete collection ${name}` },
        );
        await store.remove(dataPath(name), `Delete data for ${name}`);
        return json({ ok: true });
      }
      if (action === 'history' && method === 'GET') {
        await getCollection(name);
        return json({ data: await gh.history(dataPath(name)) });
      }
      if (action === 'export' && method === 'GET') {
        await getCollection(name);
        return json({ data: await loadRecords(name) });
      }
      if (action === 'restore' && method === 'POST') {
        const { sha } = await readJson(request);
        if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new HttpError(400, 'Invalid version id.');
        const def = await getCollection(name);
        const file = await gh.readFile(dataPath(name), { ref: sha });
        if (!file) throw new HttpError(404, 'That version has no data for this collection.');
        const old = await store.decode(file.bytes, dataPath(name));
        if (!Array.isArray(old)) throw new HttpError(422, 'That version is not a list of records.');
        await store.mutate(dataPath(name), () => ({ data: old, result: true }), {
          encrypt: def.encrypted,
          message: `Restore ${name} to ${sha.slice(0, 7)}`,
        });
        return json({ ok: true, count: old.length });
      }
    }

    if (section === 'keys') {
      const publicView = ({ hash, ...rest }) => rest;
      if (!name && method === 'GET') return json({ data: (await loadKeys()).map(publicView) });
      if (!name && method === 'POST') {
        const body = await readJson(request);
        const label = String(body.name || '').trim().slice(0, 60);
        if (!label) throw new HttpError(400, 'Give the key a name.');
        const collections = Array.isArray(body.collections) && body.collections.length ? body.collections : ['*'];
        collections.forEach((c) => c !== '*' && checkCollectionName(c));
        const secret = `rs_${randomHex(24)}`;
        const key = {
          id: randomHex(6),
          name: label,
          access: body.access === 'write' ? 'write' : 'read',
          collections,
          hash: await sha256Hex(secret),
          createdAt: new Date().toISOString(),
        };
        await store.mutate(
          KEYS,
          (doc) => ({ data: { keys: [...(doc?.keys || []), key] }, result: true }),
          { message: `Create API key ${key.id}` },
        );
        // The only time the secret is ever shown.
        return json({ data: publicView(key), secret }, 201);
      }
      if (name && method === 'DELETE') {
        await store.mutate(
          KEYS,
          (doc) => {
            const keys = doc?.keys || [];
            if (!keys.some((k) => k.id === name)) throw new HttpError(404, 'Key not found.');
            return { data: { keys: keys.filter((k) => k.id !== name) }, result: true };
          },
          { message: `Revoke API key ${name}` },
        );
        return json({ ok: true });
      }
    }

    if (section === 'files') {
      if (method === 'GET') {
        const lists = await Promise.all(['public', 'private'].map((v) => gh.listDir(`files/${v}`)));
        return json({
          data: lists.flat().filter((f) => FILE_PATH.test(f.path)).map((f) => ({ path: f.path, size: f.size })),
          maxBytes: maxUpload,
        });
      }
      if (method === 'DELETE') {
        const path = url.searchParams.get('path') || '';
        if (!FILE_PATH.test(path)) throw new HttpError(400, 'Invalid file path.');
        fileCache.delete(path);
        if (!(await store.remove(path, `Delete ${path}`))) throw new HttpError(404, 'File not found.');
        return json({ ok: true });
      }
    }

    throw new HttpError(404, 'Not found.');
  }

  function corsHeaders(request) {
    const origin = request.headers.get('origin');
    const allow = allowedOrigins.includes('*') ? '*' : allowedOrigins.includes(origin) ? origin : null;
    if (!allow) return {};
    return {
      'Access-Control-Allow-Origin': allow,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-Match, X-API-Key',
      'Access-Control-Expose-Headers': 'Retry-After',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
  }

  return async function handle(request, { ip = 'unknown' } = {}) {
    const url = new URL(request.url);
    const isPublicApi = url.pathname.startsWith('/api/v1/');
    const cors = isPublicApi ? corsHeaders(request) : {};
    let response;
    try {
      if (isPublicApi && request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (url.pathname === '/api/health') return json({ ok: true, configured: missing.length === 0 });
      if (missing.length) throw new HttpError(500, `Server is not configured. Missing: ${missing.join(', ')}`);

      const parts = url.pathname.split('/').filter(Boolean);
      if (isPublicApi) response = await publicApi(request, url, parts.slice(2), ip);
      else if (url.pathname.startsWith('/api/admin/')) response = await adminApi(request, url, parts.slice(2), ip);
      else throw new HttpError(404, 'Not found.');
    } catch (error) {
      const known = error instanceof HttpError;
      if (!known) console.error(error);
      response = json(
        { error: known ? error.message : 'Something went wrong on the server.' },
        known ? error.status : 500,
        error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {},
      );
    }
    for (const [k, v] of Object.entries(cors)) response.headers.set(k, v);
    return response;
  };
}
