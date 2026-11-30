// Turns "files in a repo" into something that behaves like a small data store:
//  * cached reads (cheap revalidation with ETags)
//  * every write goes through ONE queue, because GitHub rejects parallel writes
//  * writes that arrive close together are batched into one commit
//  * if the file changed underneath us, re-read and re-apply, never overwrite blindly
//  * pacing that stays below GitHub's content-creation limits
//  * optional AES-256-GCM encryption
import { HttpError, toBytes, fromBytes, bytesToBase64, base64ToBytes, sleep } from './util.js';

const MAX_BATCH = 50;

export class RepoStore {
  constructor(github, options = {}) {
    this.gh = github;
    this.cacheTtlMs = options.cacheTtlMs ?? 15000;
    this.batchMs = options.batchMs ?? 300;
    this.spacingMs = options.spacingMs ?? 1000;
    this.maxDocBytes = options.maxDocBytes ?? 5_000_000;
    this.encryptionSecret = options.encryptionKey || '';
    this.cache = new Map(); // path -> { data, sha, etag, checkedAt }
    this.versions = new Map(); // bumps on every write, so slow reads can't overwrite newer data
    this.pending = new Map(); // path -> queued operations
    this.chain = Promise.resolve();
    this.writeTimes = [];
  }

  async cryptoKey() {
    if (this.encryptionSecret.length < 32) {
      throw new HttpError(500, 'ENCRYPTION_KEY (at least 32 characters) is required for encrypted collections.');
    }
    this.keyPromise ||= crypto.subtle
      .digest('SHA-256', toBytes(this.encryptionSecret))
      .then((raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']));
    return this.keyPromise;
  }

  async encode(data, encrypt, path) {
    const json = JSON.stringify(data, null, 2) + '\n';
    if (!encrypt) return toBytes(json);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: toBytes(path) },
      await this.cryptoKey(),
      toBytes(json),
    );
    return toBytes(JSON.stringify({ $repostash: 'aes-gcm', iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(sealed)) }) + '\n');
  }

  async decode(bytes, path) {
    let parsed;
    try {
      parsed = JSON.parse(fromBytes(bytes));
    } catch {
      throw new HttpError(500, `${path} is not valid JSON. Fix it on GitHub or restore an earlier version.`);
    }
    if (parsed?.$repostash !== 'aes-gcm') return parsed;
    const key = await this.cryptoKey();
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(parsed.iv), additionalData: toBytes(path) },
        key,
        base64ToBytes(parsed.data),
      );
      return JSON.parse(fromBytes(new Uint8Array(plain)));
    } catch {
      throw new HttpError(500, `Could not decrypt ${path}. Was ENCRYPTION_KEY changed?`);
    }
  }

  // Returns { data, sha }. data is null when the file does not exist.
  // Callers must not mutate data; copy it first.
  async read(path, { revalidate = false } = {}) {
    const hit = this.cache.get(path);
    if (hit && !revalidate && Date.now() - hit.checkedAt < this.cacheTtlMs) return hit;

    const version = this.versions.get(path) || 0;
    const file = await this.gh.readFile(path, { etag: hit?.etag });
    if ((this.versions.get(path) || 0) !== version) return this.read(path);

    let entry;
    if (file?.notModified) entry = { ...hit, checkedAt: Date.now() };
    else if (!file) entry = { data: null, sha: null, etag: null, checkedAt: Date.now() };
    else entry = { data: await this.decode(file.bytes, path), sha: file.sha, etag: file.etag, checkedAt: Date.now() };
    this.cache.set(path, entry);
    return entry;
  }

  remember(path, data, sha) {
    this.versions.set(path, (this.versions.get(path) || 0) + 1);
    this.cache.set(path, { data, sha, etag: null, checkedAt: Date.now() });
  }

  forget(path) {
    this.versions.set(path, (this.versions.get(path) || 0) + 1);
    this.cache.delete(path);
  }

  // Run one GitHub write at a time.
  exclusive(task) {
    const result = this.chain.then(task);
    this.chain = result.catch(() => {});
    return result;
  }

  writesInLast(ms) {
    const since = Date.now() - ms;
    return this.writeTimes.filter((t) => t > since).length;
  }

  async pace() {
    this.writeTimes = this.writeTimes.filter((t) => t > Date.now() - 3_600_000);
    if (this.writeTimes.length >= 450 || this.writesInLast(60_000) >= 70) {
      throw new HttpError(429, 'Write budget used up (GitHub limits how often a repo can change). Try again shortly.', { retryAfter: 60 });
    }
    const last = this.writeTimes.at(-1) || 0;
    const wait = last + this.spacingMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.writeTimes.push(Date.now());
  }

  // change(copyOfData) must return { data, result }. It may be run again after a conflict.
  // The promise resolves only after GitHub has confirmed the commit.
  mutate(path, change, { encrypt = false, message = `Update ${path}` } = {}) {
    return new Promise((resolve, reject) => {
      let queue = this.pending.get(path);
      if (!queue || queue.length >= MAX_BATCH) {
        queue = [];
        this.pending.set(path, queue);
        const mine = queue;
        this.exclusive(() => this.flush(path, mine));
      }
      queue.push({ change, resolve, reject, encrypt, message });
    });
  }

  async flush(path, ops) {
    if (this.batchMs) await sleep(this.batchMs);
    if (this.pending.get(path) === ops) this.pending.delete(path);

    let outcomes = [];
    try {
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0) this.forget(path);
        const { data, sha } = await this.read(path, { revalidate: true });
        let current = data;
        let encrypt = false;
        const applied = [];
        outcomes = [];
        for (const op of ops) {
          try {
            // Record operations replace items and never edit them in place, so copying the list is enough.
            const draft = Array.isArray(current) ? current.slice() : structuredClone(current);
            const out = await op.change(draft);
            current = out.data;
            encrypt = op.encrypt;
            applied.push(op);
            outcomes.push({ op, value: out.result });
          } catch (error) {
            outcomes.push({ op, error });
          }
        }
        if (!applied.length) break;

        const bytes = await this.encode(current, encrypt, path);
        if (bytes.length > this.maxDocBytes) {
          throw new HttpError(413, `This collection would exceed ${this.maxDocBytes} bytes. Split it into more collections.`);
        }
        await this.pace();
        const message = applied.length === 1 ? applied[0].message : `Update ${path} (${applied.length} changes)`;
        try {
          const written = await this.gh.writeFile(path, bytes, sha, message);
          this.remember(path, current, written.sha);
          break;
        } catch (error) {
          if (!error.conflict || attempt >= 3) throw error;
          await sleep(this.spacingMs / 2);
        }
      }
    } catch (error) {
      this.forget(path);
      for (const op of ops) op.reject(outcomes.find((o) => o.op === op)?.error || error);
      return;
    }
    for (const { op, value, error } of outcomes) error ? op.reject(error) : op.resolve(value);
  }

  remove(path, message) {
    return this.exclusive(async () => {
      this.forget(path);
      const file = await this.gh.readFile(path);
      if (!file) return false;
      await this.pace();
      await this.gh.deleteFile(path, file.sha, message);
      this.forget(path);
      return true;
    });
  }

  upload(path, bytes, message) {
    return this.exclusive(async () => {
      await this.pace();
      return this.gh.writeFile(path, bytes, null, message);
    });
  }
}
