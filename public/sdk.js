// RepoStash client. Works in the browser and in Node 18+.
//   const store = createClient({ url: 'https://your-stash.workers.dev', key: 'rs_...' });
//   const { data } = await store.collection('products').list({ where: { price: { lte: 50 } }, sort: '-price' });
// NEVER put a WRITE key in browser code. Use write keys only on a server.

export class StashError extends Error {
  constructor(message, status, retryAfter) {
    super(message);
    this.name = 'StashError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function createClient({ url, key, fetch: fetchImpl } = {}) {
  const base = `${String(url).replace(/\/+$/, '')}/api/v1`;
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  async function call(method, path, { body, raw, headers = {} } = {}) {
    if (key) headers.Authorization = `Bearer ${key}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await doFetch(base + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new StashError(out.error || `Request failed (${res.status})`, res.status, Number(res.headers.get('retry-after')) || undefined);
    return out;
  }

  function queryString({ where = {}, sort, limit, offset, q, fields } = {}) {
    const params = new URLSearchParams();
    for (const [field, condition] of Object.entries(where)) {
      if (condition !== null && typeof condition === 'object') {
        for (const [op, value] of Object.entries(condition)) params.append(`${field}[${op}]`, String(value));
      } else params.append(field, String(condition));
    }
    if (sort) params.set('sort', sort);
    if (limit !== undefined) params.set('limit', String(limit));
    if (offset !== undefined) params.set('offset', String(offset));
    if (q) params.set('q', q);
    if (fields) params.set('fields', fields.join(','));
    const text = params.toString();
    return text ? `?${text}` : '';
  }

  const ifMatch = (rev) => (rev === undefined ? {} : { 'If-Match': String(rev) });

  return {
    collection(name) {
      const root = `/${encodeURIComponent(name)}`;
      const one = (id) => `${root}/${encodeURIComponent(id)}`;
      return {
        list: (options) => call('GET', root + queryString(options)),
        get: async (id) => (await call('GET', one(id))).data,
        create: async (record) => (await call('POST', root, { body: record })).data,
        createMany: async (records) => (await call('POST', root, { body: { records } })).data,
        update: async (id, changes, { rev } = {}) => (await call('PATCH', one(id), { body: changes, headers: ifMatch(rev) })).data,
        remove: async (id, { rev } = {}) => (await call('DELETE', one(id), { headers: ifMatch(rev) })).data,
      };
    },
    upload: (file, { name = file.name || 'file', visibility = 'private' } = {}) =>
      call('POST', `/files?${new URLSearchParams({ name, visibility })}`, { raw: file, headers: { 'Content-Type': 'application/octet-stream' } }),
  };
}
