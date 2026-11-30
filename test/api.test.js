import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/core/app.js';
import { createFakeGitHub } from '../src/fake-github.js';
import { createClient } from '../public/sdk.js';

const env = {
  GITHUB_TOKEN: 't', GITHUB_OWNER: 'o', GITHUB_REPO: 'r',
  ADMIN_PASSWORD: 'correct-horse-battery', ENCRYPTION_KEY: 'k'.repeat(40),
};

async function setup(overrides = {}, githubOptions) {
  const github = createFakeGitHub(githubOptions);
  const handle = createApp({ ...env, ...overrides }, { fetch: github.fetch, store: { spacingMs: 0, batchMs: 5 } });
  const call = async (method, path, { body, token, raw, headers = {}, ip = '1.1.1.1' } = {}) => {
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await handle(new Request(`http://x${path}`, { method, headers, body: raw ?? (body ? JSON.stringify(body) : undefined) }), { ip });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* binary */ }
    return { status: res.status, body: data, headers: res.headers };
  };
  const login = await call('POST', '/api/admin/login', { body: { password: env.ADMIN_PASSWORD } });
  const admin = login.body.token;
  const makeCollection = (def) => call('POST', '/api/admin/collections', { token: admin, body: def });
  const makeKey = async (access, collections) =>
    (await call('POST', '/api/admin/keys', { token: admin, body: { name: 'k', access, collections } })).body;
  return { github, handle, call, admin, makeCollection, makeKey };
}

const products = {
  name: 'products',
  fields: [
    { name: 'name', type: 'string', required: true },
    { name: 'sku', type: 'string', unique: true },
    { name: 'price', type: 'number' },
  ],
};

test('login rejects wrong passwords and rate-limits guessing', async () => {
  const { call } = await setup();
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/admin/login', { body: { password: 'nope' }, ip: '9.9.9.9' })).status, 401);
  assert.equal((await call('POST', '/api/admin/login', { body: { password: env.ADMIN_PASSWORD }, ip: '9.9.9.9' })).status, 429);
});

test('forged or missing admin tokens are refused', async () => {
  const { call } = await setup();
  assert.equal((await call('GET', '/api/admin/collections')).status, 401);
  assert.equal((await call('GET', '/api/admin/collections', { token: `${Date.now() + 100000}.abc` })).status, 401);
});

test('create, read, update, delete with validation', async () => {
  const { call, admin, makeCollection } = await setup();
  assert.equal((await makeCollection(products)).status, 201);
  const created = await call('POST', '/api/v1/products', { token: admin, body: { name: 'Shoe', sku: 'A', price: 40 } });
  assert.equal(created.status, 201);
  const { id } = created.body.data;
  assert.equal((await call('POST', '/api/v1/products', { token: admin, body: { price: 1 } })).status, 422);
  assert.equal((await call('POST', '/api/v1/products', { token: admin, body: { name: 'x', price: 'cheap' } })).status, 422);
  assert.equal((await call('POST', '/api/v1/products', { token: admin, body: { name: 'x', colour: 'red' } })).status, 422);
  assert.equal((await call('POST', '/api/v1/products', { token: admin, body: { name: 'dup', sku: 'A' } })).status, 409);
  const updated = await call('PATCH', `/api/v1/products/${id}`, { token: admin, body: { price: 35 } });
  assert.equal(updated.body.data.price, 35);
  assert.equal(updated.body.data._rev, 2);
  const stale = await call('PATCH', `/api/v1/products/${id}`, { token: admin, body: { price: 1 }, headers: { 'If-Match': '1' } });
  assert.equal(stale.status, 409);
  assert.equal((await call('DELETE', `/api/v1/products/${id}`, { token: admin })).status, 200);
  assert.equal((await call('GET', `/api/v1/products/${id}`, { token: admin })).status, 404);
});

test('30 simultaneous writes: none lost, batched, never parallel on GitHub', async () => {
  const { call, admin, makeCollection, github } = await setup();
  await makeCollection(products);
  const before = github.stats.writes;
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) => call('POST', '/api/v1/products', { token: admin, body: { name: `p${i}` } })),
  );
  assert.ok(results.every((r) => r.status === 201));
  assert.equal((await call('GET', '/api/v1/products?limit=100', { token: admin })).body.total, 30);
  assert.ok(github.stats.writes - before <= 3, `used ${github.stats.writes - before} commits`);
  assert.equal(github.stats.parallelWrites, 0);
});

test('one invalid write in a batch does not sink the others', async () => {
  const { call, admin, makeCollection } = await setup();
  await makeCollection(products);
  const [a, b, c] = await Promise.all([
    call('POST', '/api/v1/products', { token: admin, body: { name: 'a', sku: 'S' } }),
    call('POST', '/api/v1/products', { token: admin, body: { name: 'b', sku: 'S' } }),
    call('POST', '/api/v1/products', { token: admin, body: { name: 'c', sku: 'T' } }),
  ]);
  assert.deepEqual([a.status, b.status, c.status], [201, 409, 201]);
});

test('an edit made directly on GitHub is merged, not overwritten', async () => {
  const { call, admin, makeCollection, github } = await setup();
  await makeCollection(products);
  await call('POST', '/api/v1/products', { token: admin, body: { name: 'one' } });
  const path = 'data/products.json';
  const rows = JSON.parse(new TextDecoder().decode(github.files.get(path)));
  rows.push({ id: 'manual', name: 'hand edit', _rev: 1 });
  github.files.set(path, new TextEncoder().encode(JSON.stringify(rows)));
  await call('POST', '/api/v1/products', { token: admin, body: { name: 'two' } });
  const names = (await call('GET', '/api/v1/products', { token: admin })).body.data.map((r) => r.name);
  assert.deepEqual(names, ['one', 'hand edit', 'two']);
});

test('a conflict during saving is retried', async () => {
  const github = createFakeGitHub();
  let sabotage = false;
  const fetch = async (url, init) => {
    if (sabotage && init.method === 'PUT') {
      sabotage = false;
      return new Response('{"message":"sha does not match"}', { status: 409 });
    }
    return github.fetch(url, init);
  };
  const handle = createApp(env, { fetch, store: { spacingMs: 0, batchMs: 1 } });
  const post = (path, body, token) => handle(new Request(`http://x${path}`, { method: 'POST', body: JSON.stringify(body), headers: token ? { Authorization: `Bearer ${token}` } : {} }));
  const { token } = await (await post('/api/admin/login', { password: env.ADMIN_PASSWORD })).json();
  await post('/api/admin/collections', { name: 'notes', fields: [] }, token);
  sabotage = true;
  assert.equal((await post('/api/v1/notes', { text: 'hi' }, token)).status, 201);
  assert.equal(JSON.parse(new TextDecoder().decode(github.files.get('data/notes.json'))).length, 1);
});

test('keys: scopes, collection limits, revocation, hashed storage', async () => {
  const { call, admin, makeCollection, makeKey, github } = await setup();
  await makeCollection(products);
  await makeCollection({ name: 'secrets', fields: [] });
  const reader = await makeKey('read', ['products']);
  const writer = await makeKey('write', ['products']);
  assert.equal((await call('GET', '/api/v1/products')).status, 401);
  assert.equal((await call('GET', '/api/v1/products', { token: reader.secret })).status, 200);
  assert.equal((await call('POST', '/api/v1/products', { token: reader.secret, body: { name: 'x' } })).status, 403);
  assert.equal((await call('POST', '/api/v1/products', { token: writer.secret, body: { name: 'x' } })).status, 201);
  assert.equal((await call('GET', '/api/v1/secrets', { token: writer.secret })).status, 403);
  assert.equal((await call('GET', '/api/admin/keys', { token: writer.secret })).status, 401);
  const stored = new TextDecoder().decode(github.files.get('_system/keys.json'));
  assert.ok(!stored.includes(writer.secret));
  await call('DELETE', `/api/admin/keys/${writer.data.id}`, { token: admin });
  assert.equal((await call('GET', '/api/v1/products', { token: writer.secret })).status, 401);
});

test('public-read collections can be read by anyone but not written', async () => {
  const { call, makeCollection } = await setup();
  await makeCollection({ name: 'posts', access: 'public-read', fields: [] });
  assert.equal((await call('GET', '/api/v1/posts')).status, 200);
  assert.equal((await call('POST', '/api/v1/posts', { body: { t: 1 } })).status, 401);
});

test('filtering, search, sorting and paging', async () => {
  const { call, admin, makeCollection } = await setup();
  await makeCollection(products);
  await call('POST', '/api/v1/products', { token: admin, body: { records: [
    { name: 'Red shoe', price: 40 }, { name: 'Blue shoe', price: 90 }, { name: 'Hat', price: 15 },
  ] } });
  const get = async (qs) => (await call('GET', `/api/v1/products?${qs}`, { token: admin })).body;
  assert.deepEqual((await get('price[gte]=40&sort=-price')).data.map((r) => r.price), [90, 40]);
  assert.equal((await get('q=shoe&limit=1')).total, 2);
  assert.deepEqual(Object.keys((await get('fields=name&limit=1')).data[0]), ['id', 'name']);
  assert.equal((await call('GET', '/api/v1/products?price[bad]=1', { token: admin })).status, 400);
});

test('encrypted collections are unreadable inside the repository', async () => {
  const { call, admin, makeCollection, github } = await setup();
  await makeCollection({ name: 'private-notes', encrypted: true, fields: [] });
  await call('POST', '/api/v1/private-notes', { token: admin, body: { text: 'TOPSECRET' } });
  const stored = new TextDecoder().decode(github.files.get('data/private-notes.json'));
  assert.ok(!stored.includes('TOPSECRET'));
  assert.equal((await call('GET', '/api/v1/private-notes', { token: admin })).body.data[0].text, 'TOPSECRET');
});

test('history and restore bring back deleted data', async () => {
  const { call, admin, makeCollection } = await setup();
  await makeCollection({ name: 'notes', fields: [] });
  const made = await call('POST', '/api/v1/notes', { token: admin, body: { text: 'keep me' } });
  await call('DELETE', `/api/v1/notes/${made.body.data.id}`, { token: admin });
  const history = (await call('GET', '/api/admin/collections/notes/history', { token: admin })).body.data;
  const restored = await call('POST', '/api/admin/collections/notes/restore', { token: admin, body: { sha: history[1].sha } });
  assert.equal(restored.body.count, 1);
  assert.equal((await call('GET', '/api/v1/notes', { token: admin })).body.total, 1);
});

test('files: private needs a key, uploaded HTML cannot run, bad paths refused', async () => {
  const { call, admin } = await setup();
  const hidden = await call('POST', '/api/v1/files?name=a.txt', { token: admin, raw: 'hello' });
  const page = await call('POST', '/api/v1/files?name=evil.html&visibility=public', { token: admin, raw: '<script>1</script>' });
  assert.equal((await call('GET', `/api/v1/${hidden.body.path}`)).status, 401);
  assert.equal((await call('GET', `/api/v1/${hidden.body.path}`, { token: admin })).body, 'hello');
  const served = await call('GET', `/api/v1/${page.body.path}`);
  assert.equal(served.headers.get('content-disposition'), 'attachment');
  assert.equal(served.headers.get('content-type'), 'application/octet-stream');
  assert.equal((await call('GET', '/api/v1/files/public/..%2F..%2F_system%2Fkeys.json')).status, 404);
  assert.equal((await call('GET', '/api/admin/files', { token: admin })).body.data.length, 2);
  assert.equal((await call('DELETE', `/api/admin/files?path=${hidden.body.path}`, { token: admin })).status, 200);
});

test('a public repository is refused by default', async () => {
  const { makeCollection } = await setup({}, { isPrivate: false });
  assert.equal((await makeCollection(products)).status, 403);
});

test('dangerous names are rejected and deleting a collection removes its data', async () => {
  const { call, admin, makeCollection, github } = await setup();
  for (const name of ['files', 'constructor', '__proto__', '../x', 'A']) assert.equal((await makeCollection({ name, fields: [] })).status, 400, name);
  assert.equal((await call('GET', '/api/v1/constructor', { token: admin })).status, 404);
  await makeCollection({ name: 'temp', fields: [] });
  await call('POST', '/api/v1/temp', { token: admin, body: { a: 1 } });
  await call('DELETE', '/api/admin/collections/temp', { token: admin });
  assert.equal(github.files.has('data/temp.json'), false);
  assert.equal((await call('POST', '/api/v1/temp', { token: admin, body: { a: 1 } })).status, 404);
});

test('the SDK works end to end', async () => {
  const { handle, makeCollection, makeKey } = await setup();
  await makeCollection(products);
  const { secret } = await makeKey('write', ['products']);
  const store = createClient({ url: 'http://x', key: secret, fetch: (url, init) => handle(new Request(url, init)) });
  const items = store.collection('products');
  const a = await items.create({ name: 'A', price: 5 });
  await items.update(a.id, { price: 6 }, { rev: a._rev });
  await assert.rejects(items.update(a.id, { price: 7 }, { rev: a._rev }), { status: 409 });
  assert.equal((await items.list({ where: { price: { gt: 5 } } })).total, 1);
});

test('a large image survives upload and download byte for byte', async () => {
  const { call, handle, admin, github } = await setup();
  const original = new Uint8Array(12_000_001);
  for (let i = 0; i < original.length; i++) original[i] = (i * 31 + (i >> 9)) & 255;
  const up = await call('POST', '/api/v1/files?name=big.png&visibility=public', { token: admin, raw: original });
  assert.equal(up.status, 201);
  assert.ok(Buffer.from(github.files.get(up.body.path)).equals(Buffer.from(original)));
  const res = await handle(new Request(`http://x/api/v1/${up.body.path}`));
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(original)));
});

test('size limits are enforced and adjustable', async () => {
  const small = await setup({ MAX_FILE_MB: '1' });
  assert.equal((await small.call('POST', '/api/v1/files?name=a.bin', { token: small.admin, raw: new Uint8Array(1_000_001) })).status, 413);
  assert.equal((await small.call('POST', '/api/v1/files?name=a.bin', { token: small.admin, raw: new Uint8Array(999_999) })).status, 201);
});
