// Run:  STASH_URL=http://localhost:8787 STASH_KEY=rs_... node examples/read-products.mjs
import { createClient } from '../public/sdk.js';

const store = createClient({ url: process.env.STASH_URL, key: process.env.STASH_KEY });
const { data, total } = await store.collection('products').list({ sort: '-_createdAt', limit: 10 });
console.log(`${total} product(s)`, data);
