// Small helpers used everywhere. Only Web-standard APIs, so this runs on
// Cloudflare Workers and on Node 20+ without any packages.

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.retryAfter = extra.retryAfter;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const toBytes = (text) => encoder.encode(text);
export const fromBytes = (bytes) => decoder.decode(bytes);

export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const B64 = toBytes('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/');

// Write the base64 form of `bytes` straight into `out`, starting at `at`.
export function base64Into(bytes, out, at) {
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out[at++] = B64[n >> 18];
    out[at++] = B64[(n >> 12) & 63];
    out[at++] = i + 1 < bytes.length ? B64[(n >> 6) & 63] : 61; // 61 is "="
    out[at++] = i + 2 < bytes.length ? B64[n & 63] : 61;
  }
}

export const base64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

export const randomHex = (byteCount) => hex(crypto.getRandomValues(new Uint8Array(byteCount)));
export const sha256Hex = async (text) => hex(await crypto.subtle.digest('SHA-256', toBytes(text)));

// Git's own file id: sha1("blob <length>\0<content>"). GitHub needs it to update a file.
export async function gitBlobSha(bytes) {
  const head = toBytes(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  return hex(await crypto.subtle.digest('SHA-1', all));
}

// Compare two strings without leaking where they differ through timing.
export function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Fixed-window counter kept in memory.
export class Limiter {
  constructor() {
    this.windows = new Map();
  }
  entry(key, windowMs) {
    const now = Date.now();
    let e = this.windows.get(key);
    if (!e || e.reset <= now) {
      if (this.windows.size > 5000) this.windows.clear();
      e = { count: 0, reset: now + windowMs };
      this.windows.set(key, e);
    }
    return e;
  }
  check(key, max, windowMs) {
    const e = this.entry(key, windowMs);
    if (e.count >= max) {
      throw new HttpError(429, 'Too many requests. Slow down and try again.', {
        retryAfter: Math.ceil((e.reset - Date.now()) / 1000),
      });
    }
  }
  add(key, windowMs) {
    this.entry(key, windowMs).count++;
  }
  hit(key, max, windowMs) {
    this.check(key, max, windowMs);
    this.add(key, windowMs);
  }
}
