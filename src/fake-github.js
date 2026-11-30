// An in-memory imitation of the few GitHub endpoints we use. For demo mode and tests only.
import { gitBlobSha, base64ToBytes, randomHex } from './core/util.js';

export function createFakeGitHub({ isPrivate = true } = {}) {
  const files = new Map(); // path -> bytes
  const commits = []; // { sha, message, date, path, snapshot }
  const stats = { writes: 0, reads: 0, parallelWrites: 0 };
  let writing = 0;

  const reply = (data, status = 200, headers = {}) =>
    new Response(status === 304 || data === null ? null : data instanceof Uint8Array ? data : JSON.stringify(data), { status, headers });

  function commit(path, message) {
    commits.unshift({ sha: randomHex(20), message, path, date: new Date().toISOString(), snapshot: files.get(path) });
  }

  async function fetch(input, init = {}) {
    const url = new URL(input);
    const method = init.method || 'GET';
    const rest = url.pathname.split('/').slice(4).map(decodeURIComponent);
    if (!rest.length) return reply({ private: isPrivate, default_branch: 'main', permissions: { push: true } });
    if (rest[0] === 'branches') return reply({ name: rest[1] });
    if (rest[0] === 'commits') {
      const path = url.searchParams.get('path');
      return reply(commits.filter((c) => c.path === path).map((c) => ({ sha: c.sha, commit: { message: c.message, author: { date: c.date } } })));
    }
    const path = rest.slice(1).join('/');
    if (method === 'GET') {
      stats.reads++;
      const ref = url.searchParams.get('ref');
      const old = commits.find((c) => c.sha === ref && c.path === path);
      const bytes = old ? old.snapshot : files.get(path);
      if (!bytes) {
        const children = [...files].filter(([p]) => p.startsWith(`${path}/`)).map(([p, b]) => ({ path: p, size: b.length }));
        return children.length ? reply(children) : reply({ message: 'Not Found' }, 404);
      }
      const etag = `"${await gitBlobSha(bytes)}"`;
      if (init.headers?.['If-None-Match'] === etag) return reply(null, 304);
      return reply(bytes, 200, { etag });
    }
    const body = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body));
    writing++;
    if (writing > 1) stats.parallelWrites++;
    try {
      await new Promise((r) => setTimeout(r, 2));
      const current = files.get(path);
      const currentSha = current ? await gitBlobSha(current) : undefined;
      if (currentSha !== body.sha) return reply({ message: `${path} does not match sha` }, 409);
      stats.writes++;
      if (method === 'DELETE') {
        files.delete(path);
        commit(path, body.message);
        return reply({});
      }
      const bytes = base64ToBytes(body.content);
      files.set(path, bytes);
      commit(path, body.message);
      return reply({ content: { sha: await gitBlobSha(bytes) } }, current ? 200 : 201);
    } finally {
      writing--;
    }
  }

  return { fetch, files, commits, stats };
}
