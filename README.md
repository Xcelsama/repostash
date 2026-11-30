# RepoStash (working name)

Your private GitHub repository, used as a small backend: dashboard, API, API keys,
validation, history and restore, file uploads and a typed client. No database, no npm packages.

    your website ──> RepoStash (holds the GitHub token) ──> your private repo

## 1. Try it with no accounts (2 minutes)

Install Node.js 22 or newer, open this folder in a terminal, then:

    npm run demo

Open http://localhost:8787, password `demo-password-123`. Demo data disappears when you stop it.
There is nothing to `npm install`.

## 2. Where do I host it?

* **GitHub** stores your *data* (a private repo). You can also keep this *code* in a second repo.
* **GitHub Pages cannot run this.** Pages only serves static files, and RepoStash needs a server to keep your token secret.
* **Cloudflare Workers** (recommended) runs the app. One Durable Object acts as the single writer, so saves queue up instead of colliding.

Use two separate repos: one for this code, one (private, e.g. `my-data`) for data.

## 3. Prepare GitHub

1. Create a new **private** repository called `my-data`. Tick **Add a README** (it must not be empty).
2. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token.
3. Repository access: **Only select repositories** → `my-data`.
4. Permissions → Repository permissions → **Contents: Read and write**.
5. Copy the token. Treat it like a password. Note its expiry date: when it expires, make a new one and update the secret.

## 4. Run it on your computer against real GitHub

    cp .env.example .env        (Windows: copy .env.example .env)
    # fill in .env
    npm start

Do this first. It confirms the token and repo work before you deploy.

## 5. Deploy to Cloudflare

1. Create a free Cloudflare account.
2. In `wrangler.jsonc`, set `GITHUB_OWNER` and `GITHUB_REPO`.
3. Run:

       npx wrangler@4 login
       npm run deploy
       npx wrangler@4 secret put GITHUB_TOKEN
       npx wrangler@4 secret put ADMIN_PASSWORD
       npx wrangler@4 secret put ENCRYPTION_KEY    (optional, 32+ random characters)

4. Open the `https://repostash.<your-subdomain>.workers.dev` address that deploy printed.

`npx` downloads Cloudflare's tool the first time.

### Other hosts

Any host that runs a long-lived Node 22 server works: start command `npm start`, and set the
variables from `.env.example` in the host's settings. Run exactly **one** instance. Behind the
host's proxy, `TRUST_PROXY=true` makes rate limits use the visitor's IP (only if the proxy sets `X-Forwarded-For`).

## 6. Use it from your site

Create a collection, then an API key, then copy code from the collection's **Connect** tab.

**Rule:** a write key never goes in browser code. In Next.js or TanStack Start, call RepoStash from
server code. For content anyone may see, make the collection *Public read* and fetch it without a key.

### API

| Request | Does |
|---|---|
| `GET /api/v1/products` | list. `?price[gte]=10&q=shoe&sort=-price&limit=20&offset=0&fields=name` |
| `GET /api/v1/products/ID` | one record |
| `POST /api/v1/products` | create `{...}` or many `{"records":[...]}` (one commit) |
| `PATCH /api/v1/products/ID` | change. Send `If-Match: <_rev>` to avoid overwriting someone else |
| `DELETE /api/v1/products/ID` | delete |
| `POST /api/v1/files?name=a.png&visibility=public` | upload raw bytes |

Send keys as `Authorization: Bearer rs_...`. Operators: `eq ne gt gte lt lte contains in`.

## 7. How it compares

Based on what each project's own page described on 25 November 2026. "Not described" is not proof it is missing.

| | RepoStash | [GitDB](https://github.com/3x-haust/gitdb) | [GitVault](https://gitvault.dudiver.net/) |
|---|---|---|---|
| What it is | Server + dashboard | A library | Server + dashboard for files |
| Structured records | Yes | Yes | Not described |
| Visual record editor | Yes | Not described | File dashboard |
| GitHub token location | Server only | Your app supplies it | GitHub App |
| Many simultaneous writers | Queued and batched on one server | Assumes a single writer | Not described |
| Per-collection API keys | Yes | Not described | Scoped keys |
| Files and images | Up to 25 MB (adjustable to 40) | Not described | Yes, with de-duplication |
| SQL, joins, indexes, transactions | **No** | **Yes** | No mention |
| Hosted version you just sign up for | **No** | No | **Yes** |

## 8. Honest limits

* **Not for** payments, chat, social feeds, or anything with constant writes.
* GitHub allows about 5,000 token requests an hour and about 500 content-creating requests an hour. RepoStash caps itself at 450 commits an hour and 70 a minute, spaced a second apart. A save usually takes one to a few seconds.
* Files and images: 25 MB each by default. `MAX_FILE_MB` raises it to 40 at most. GitHub itself blocks files over 100 MiB, but
  its API takes uploads as base64 (a third bigger) and a Cloudflare Worker has 128 MB of memory, so 100 MB will not fit.
* Each collection is one file, 5 MB by default (`MAX_COLLECTION_MB`, max 10). Every save rewrites it and queries scan it, so bigger is slower.
* GitHub suggests keeping a repository under 1 GB. Deleted files stay in history and still count.
* One file folder (public or private) lists at most 1,000 files.
* Edits made directly on GitHub show up after about 15 seconds.
* Deleting does **not** erase Git history. Do not store data you may be legally required to erase.
* Encryption covers record data only: not field names, collection names or uploaded files. Lose `ENCRYPTION_KEY` and encrypted data is gone.
* One admin password. There are no end-user accounts, and sign-in with GitHub is not built.
* Rate limits are held in memory and reset on restart. Heavy abuse of public URLs could still use up your GitHub quota.
* Restoring an old version does not re-check it against today's field rules.
* GitHub's terms and repository limits apply. Do not use a repo as bulk file hosting.

## 9. What has and has not been tested

Tested: `npm test` (18 tests against an imitation of GitHub's API) and a click-through of the dashboard in a browser in demo mode.

**Not yet tested:** against the real GitHub API, and deployment on Cloudflare. Do step 4 before step 5 and expect the possibility of a fix or two.

## Code map

    src/core/github.js    talks to GitHub
    src/core/store.js     caching, write queue, retries, encryption
    src/core/records.js   validation and querying
    src/core/app.js       API routes and permissions
    src/worker.js         Cloudflare entry     src/node.js   Node entry
    public/               dashboard and SDK
    test/api.test.js      tests
