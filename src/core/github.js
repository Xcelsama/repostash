// The only file that talks to GitHub. The token never leaves the server.
import { HttpError, gitBlobSha, toBytes, base64Into } from './util.js';

const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

export class GitHub {
  constructor({ token, owner, repo, branch = 'main', fetch: fetchImpl, apiBase = 'https://api.github.com' }) {
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.branch = branch;
    this.fetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.base = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    this.rate = null;
  }

  async request(method, path, { body, accept = 'application/vnd.github+json', etag, allow = [] } = {}) {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: accept,
      'User-Agent': 'repostash',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (etag) headers['If-None-Match'] = etag;
    if (body) headers['Content-Type'] = 'application/json';

    let res;
    try {
      res = await this.fetch(this.base + path, {
        method,
        headers,
        body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new HttpError(502, 'Could not reach GitHub.');
    }

    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining !== null) {
      this.rate = { remaining: Number(remaining), reset: Number(res.headers.get('x-ratelimit-reset')) };
    }

    if (res.ok || res.status === 304 || allow.includes(res.status)) return res;

    const text = await res.text().catch(() => '');
    const retryHeader = res.headers.get('retry-after');
    if (res.status === 429 || (res.status === 403 && (retryHeader || remaining === '0' || /rate limit/i.test(text)))) {
      const retryAfter = Number(retryHeader) || Math.max(60, Number(res.headers.get('x-ratelimit-reset')) - Math.floor(Date.now() / 1000) || 60);
      throw new HttpError(503, 'GitHub rate limit reached. Try again later.', { retryAfter });
    }
    if (res.status === 409 || (res.status === 422 && /sha/i.test(text))) {
      const err = new HttpError(409, 'The file changed on GitHub while we were saving.');
      err.conflict = true;
      throw err;
    }
    const hint =
      res.status === 401 ? 'GitHub rejected the token (expired or wrong).'
      : res.status === 403 ? 'The GitHub token lacks permission. It needs Contents: Read and write.'
      : res.status === 404 ? 'GitHub could not find the repository, branch or file. Check the settings and token access.'
      : `GitHub returned an error (${res.status}).`;
    throw new HttpError(502, hint);
  }

  async repoInfo() {
    const res = await this.request('GET', '');
    const info = await res.json();
    return { private: info.private, defaultBranch: info.default_branch, canWrite: info.permissions?.push !== false };
  }

  async branchExists() {
    const res = await this.request('GET', `/branches/${encodeURIComponent(this.branch)}`, { allow: [404] });
    return res.ok;
  }

  // Returns null (missing), { notModified: true }, or { bytes, sha, etag }.
  async readFile(path, { ref = this.branch, etag } = {}) {
    const res = await this.request('GET', `/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, {
      accept: 'application/vnd.github.raw+json',
      etag,
      allow: [404],
    });
    if (res.status === 304) return { notModified: true };
    if (res.status === 404) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, sha: await gitBlobSha(bytes), etag: res.headers.get('etag') };
  }

  // The raw response, so large files can be passed on without holding them in memory.
  async openFile(path) {
    const res = await this.request('GET', `/contents/${encodePath(path)}?ref=${encodeURIComponent(this.branch)}`, {
      accept: 'application/vnd.github.raw+json',
      allow: [404],
    });
    return res.status === 404 ? null : res;
  }

  async writeFile(path, bytes, sha, message) {
    // Build the JSON body as bytes: for big files this avoids several extra copies in memory.
    const head = toBytes(`${JSON.stringify({ message, branch: this.branch, ...(sha ? { sha } : {}) }).slice(0, -1)},"content":"`);
    const encodedLength = Math.ceil(bytes.length / 3) * 4;
    const body = new Uint8Array(head.length + encodedLength + 2);
    body.set(head);
    base64Into(bytes, body, head.length);
    body.set(toBytes('"}'), head.length + encodedLength);
    const res = await this.request('PUT', `/contents/${encodePath(path)}`, {
      body,
    });
    const out = await res.json();
    return { sha: out.content.sha };
  }

  async deleteFile(path, sha, message) {
    await this.request('DELETE', `/contents/${encodePath(path)}`, {
      body: { message, sha, branch: this.branch },
    });
  }

  async listDir(path) {
    const res = await this.request('GET', `/contents/${encodePath(path)}?ref=${encodeURIComponent(this.branch)}`, { allow: [404] });
    if (res.status === 404) return [];
    const items = await res.json();
    return Array.isArray(items) ? items : [];
  }

  async history(path, limit = 30) {
    const res = await this.request(
      'GET',
      `/commits?sha=${encodeURIComponent(this.branch)}&path=${encodeURIComponent(path)}&per_page=${limit}`,
      { allow: [404, 409] }, // 409 = repository is still empty
    );
    if (!res.ok) return [];
    return (await res.json()).map((c) => ({ sha: c.sha, message: c.commit.message, date: c.commit.author.date }));
  }
}
