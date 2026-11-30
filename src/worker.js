// Cloudflare entry point. Every API request goes to ONE Durable Object, so there is
// exactly one writer: simultaneous saves are queued instead of colliding on GitHub.
import { createApp } from './core/app.js';

export default {
  fetch(request, env) {
    if (!new URL(request.url).pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const stub = env.STASH.get(env.STASH.idFromName('main'));
    return stub.fetch(request);
  },
};

export class StashObject {
  constructor(ctx, env) {
    this.handle = createApp(env);
  }
  fetch(request) {
    return this.handle(request, { ip: request.headers.get('cf-connecting-ip') || 'unknown' });
  }
}
