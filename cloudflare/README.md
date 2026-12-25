# Cloudflare Worker: `bloom-api-router`

**Audience: the ops team (whoever has Workers permission on the `bloomlibrary.org` Cloudflare
zone).** The Bloom dev team maintains this code but has only domain-level permissions, so we
need you to deploy it. Contact: andrew_polk@sil.org.

## What this is and why

Bloom Library is migrating its API (`api.bloomlibrary.org/v1/*`) from Azure Functions to
Supabase Edge Functions, one function at a time (full plan: [`../MIGRATION-PLAN.md`](../MIGRATION-PLAN.md)).

This worker is the routing layer for that migration: requests for migrated functions are
**proxied** server-side to Supabase and the response is returned on the bloomlibrary.org
hostname; everything else passes through to the Azure origin exactly as before.

For `fs` the worker does more: it also **carries the file bytes** — see
[fs: the worker carries the file bodies](#fs-the-worker-carries-the-file-bodies).

`/v1/gateway/{service}` is answered by the worker itself: it calls a service we hold a key for,
so the key never ships in Bloom Desktop — see [The gateway](#the-gateway-v1gatewayservice).

## Deploying: wrangler only

The worker is several files (`worker.js` imports `gateway/*.js`), so **deploy it with Wrangler**,
which bundles them; pasting `worker.js` into the dashboard editor doesn't work. From this
folder:

```bash
npx wrangler deploy --env staging   # bloom-api-router-staging
npx wrangler deploy --env=""        # bloom-api-router (production)
```

`wrangler deploy` also reads and sets the worker's routes, which needs a Cloudflare role that may
edit them. With a role that can't, upload a version and then deploy it; the routes stay as they
are:

```bash
npx wrangler versions upload --env staging
npx wrangler versions deploy --env staging
```

`wrangler.toml` holds the routes, variables, KV bindings, the rate limit of
`aiTranscripts` (which needs Wrangler 4.36 or later) and the Workers logs setting. Secrets are
set separately with `npx wrangler secret put <NAME>` (plus `--env staging`).

## The gateway: `/v1/gateway/{service}`

Desktop calls `https://api.bloomlibrary.org/v1/gateway/{service}?...` instead of the provider, and
the worker adds our key. The only service so far is **Pixabay** image search
(`/v1/gateway/pixabay`). Old Desktops never update, so the URL, the parameters, the response and
the error format are a long-lived contract.

Code: [`gateway/index.js`](gateway/index.js) is the pipeline every request goes through;
[`gateway/pixabay.js`](gateway/pixabay.js) is Pixabay's module (its settings and how it turns
Desktop's query into Pixabay's). Adding a service is a module file, one line in the `SERVICES`
registry, a worker secret, and a sample request in the tests.

How a request goes through the pipeline (the cache, the provider request built from scratch,
the error format `{ code, retryAfterSeconds? }` and the log line) is described in
[`gateway/index.js`](gateway/index.js). Rate limits are a rate-limiting rule on the route in the
Cloudflare dashboard, which runs before the worker; nothing in code.

**The login step** ([`gateway/login.js`](gateway/login.js)). When the var `GATEWAY_REQUIRE_LOGIN`
is `"true"` (as it is in staging and production), every gateway request needs a Bloom Library login
that is not blocked, so that each use of our keys is tied to an account we can limit or block.

- Bloom sends the login's Parse session token in `X-Bloom-Session-Token`, and `X-Bloom-Parse-Env:
  dev` for a login to the sandbox (dev.bloomlibrary.org); anything else means production. Desktop
  sends these from 6.5 on (BL-17414). The CORS preflight allows both headers.
- The worker checks the token with Parse's `users/me` (production, or the sandbox for a `dev`
  login; `PARSE_SERVERS` in `login.js`) and keeps a valid login in the `GATEWAY_CACHE` namespace for an
  hour, under `login:<sha256 of env and token>`, so Parse sees about one call per user per hour.
- No token, or one Parse refuses: 401 `{"code":"loginRequired"}`. A blocked user: 403
  `{"code":"blocked"}`. Parse failing: 502 `{"code":"unavailable"}`, so nobody is told to sign in
  because Parse is down. These codes and both headers join the contract.
- The token is never logged. Each log line names the Parse user (`user`) and the login's KV key
  (`login`), which is not a credential.
- Each new login is a KV write, and the Workers Free plan allows 1,000 a day for the whole account,
  shared with the search cache. Over that, nobody is refused: logins and new searches just aren't
  remembered until the next day, so Parse and Pixabay are asked more often.

**Blocking a user.** The blocked list is read only when the worker asks Parse, so a block reaches a
user whose login is cached within the hour. To block someone (production shown; add
`--env staging` for staging):

```bash
# 1. Find their Parse user id (objectId), and their login keys in the Workers logs ("user" and "login").
# 2. Block them; the value is a note to ourselves.
npx wrangler kv key put "blocked-user:<objectId>" "<why>" --binding GATEWAY_CACHE --remote
# 3. Optional, to block them at once: delete each of their cached logins.
npx wrangler kv key delete "login:<hash>" --binding GATEWAY_CACHE --remote
```

Unblock with `npx wrangler kv key delete "blocked-user:<objectId>" ...`. The blocked list lives in
the same namespace as the search cache, so never clear that namespace wholesale. A Cloudflare
custom rule blocking an IP on the route works at once, but only by IP, which may be shared.

**Pixabay** (`/v1/gateway/pixabay`):

- Takes `q` (trimmed and lowercased; at most 100 characters) and `page` (default 1), or a numeric
  `id` (the lookup behind a pasted Pixabay link), plus an optional `lang`, kept only if it is one
  of the [26 languages Pixabay supports](https://pixabay.com/api/docs/) and otherwise `en`. Other
  parameters are ignored; the worker always sends `safesearch=true` and, for searches,
  `per_page=20`.
- Upstream `https://pixabay.com/api/`, key in the `key` query parameter from the worker secret
  **`PIXABAY_KEY`**.
- 200s are cached in KV for **24 hours** (`PIXABAY_CACHE_SECONDS`), as Pixabay requires.
- A Pixabay 429 becomes `{ "code": "busy", "retryAfterSeconds": N }`, N from Pixabay's
  `X-RateLimit-Reset`, or from `Retry-After` when that is all Pixabay sends.

**Setting it up** (once per worker; staging first):

1. Each worker has its own KV namespace, bound as `GATEWAY_CACHE` in `wrangler.toml`. A new
   worker needs one of its own (`npx wrangler kv namespace create <name>`), with its id in that
   worker's `kv_namespaces` entry.
2. `npx wrangler secret put PIXABAY_KEY` (and `--env staging`).
3. Deploy (above). Workers logs are on in `wrangler.toml` (`[observability]`).

**Verification** (staging shown):

```bash
# Staging requires a login: <token> is the session token of a Bloom Library login (production;
# add -H "X-Bloom-Parse-Env: dev" for a dev.bloomlibrary.org login).
LOGIN=(-H "X-Bloom-Session-Token: <token>")
# 401 {"code":"loginRequired"}
curl -sD - "https://staging-api.bloomlibrary.org/v1/gateway/pixabay?q=cat&page=1"
# 200 with Pixabay's JSON and Access-Control-Allow-Origin: *; run twice, and the logs show a miss then a hit
curl -sD - "${LOGIN[@]}" "https://staging-api.bloomlibrary.org/v1/gateway/pixabay?q=cat&page=1"
# 400 {"code":"badRequest"}
curl -sD - "${LOGIN[@]}" "https://staging-api.bloomlibrary.org/v1/gateway/pixabay?page=1"
# 404 {"code":"unavailable"}
curl -sD - "https://staging-api.bloomlibrary.org/v1/gateway/nosuchservice"
```

## fs: the worker carries the file bodies

**Why:** Edge Function response bytes count as uncached Supabase egress. When the `fs` function
fetched each file from S3 and streamed it back, every thumbnail, `.bloompub`, PDF and audio file
served through `api.bloomlibrary.org/v1/fs` counted, and we exceeded the Supabase egress quota.
Cloudflare has no egress fees, so the bytes now go S3 → Cloudflare → client instead.

**How:** the `fs` function still looks the book up in Parse, but now answers with a tiny **302
to the file's S3 URL**. For `/v1/fs/*` only, the worker calls the function with
`redirect: "manual"`, then follows the 302 **itself**: it fetches the file from S3 and streams
it to the client. The client never sees the redirect or S3 — it gets the file from
`api.bloomlibrary.org` exactly as before. On the way the worker:

- refuses (502) any redirect that isn't `https://s3.amazonaws.com/<one of our four buckets>/...`,
  so it can't be turned into an open proxy;
- forwards only `range`, `if-none-match`, `if-modified-since`, `if-match`,
  `if-unmodified-since` and `accept-encoding` to S3, with the client's method (GET or HEAD);
- passes 304 (and 206) through, and turns any other S3 failure into a 404;
- strips `x-amz-*` response headers;
- sets `Cache-Control: max-age=31536000` on `harvest`/`dev-harvest` thumbnails;
- copies the CORS headers from the function's 302 onto the file response (appending to S3's
  `Vary`), so the function remains the one place CORS is decided.

Anything other than a redirect from the function (OPTIONS preflights, 400/401/404/405/500) is
passed through unchanged.

### fs files are cached under their version

The function tells the worker which **version** of the file it found, in an
`X-Bloom-File-Version` header on its 302: the time (epoch milliseconds) the book's files in that
bucket last changed. That is `lastUploaded` for the upload buckets and `harvestStartedAt` for the
harvest buckets, and fs sends it only when those files are final:

- **Uploaded files:** each upload writes a new S3 folder, and the book record moves to it
  (`baseUrl`) in the same write that sets `lastUploaded` (Azure `uploadFinish`), so one
  `lastUploaded` always names one finished folder.
- **Harvested files:** the harvester sets `harvestStartedAt` *before* it rewrites the files in the
  same folder, and `harvestState` to `Done` after. So fs sends no version unless the state is
  `Done`.

When there is a version, the worker fetches the file from S3 through Cloudflare's normal cache
(`cacheEverything`, one year for 2xx, never for errors) with `?v={version}` added to the S3 URL. S3
ignores the parameter, but it is part of the cache key, so each version gets its own entry. (A
custom `cacheKey` would be neater but needs an Enterprise plan.) Tiered Cache, Range requests,
HEAD and conditional requests are handled by Cloudflare; on a miss, Cloudflare fetches the whole
file even for a Range request, and files over the plan's size limit are not cached. This happens
for **every** client, old ones included. Their responses then come with `Cache-Control: no-cache`
(unless the thumbnail rule applies), so browsers check back with the worker rather than keep a
Cache-Control Cloudflare made up, and without `Age`.

The function is still asked on **every** request, so a new upload or harvest takes effect at once
(the new version is a new cache entry), and so does a deleted book. The cost of a request is a
Supabase call and a Parse query, as before; the S3 transfer is what the cache saves. The 302
itself carries `Cache-Control: private, no-store` and is never cached: it holds the S3 address.

Without a version the worker adds no caching of its own, though Cloudflare's default caching still keeps
static file types (images, audio, PDF) for a few hours, as it always has.

For this feature the function and the worker can be deployed in either order: the old worker
ignores the header, and the new worker caches nothing until the function sends it. (The worker
secret has its own order; see below.) Clients must not send `{bookId}@{epochMs}` URLs until the
new worker is live: the old one passes `id@version` to fs, which answers 404.

A cached file is never re-read from S3 for its version. If a file is ever fixed in place on S3,
or a harvest state is set to `Done` by hand while the files are still changing, purge the zone's
cache, or give the book a new date (re-upload or re-harvest) so it gets a new version.

**Clients may put the version in the URL** too:

- **query form**, for single files such as downloads: `/v1/fs/{bucket}/{bookId}/{path}?v={epochMs}`
- **path form**, for read online, so the relative links inside the book carry it:
  `/v1/fs/{bucket}/{bookId}@{epochMs}/{path}` (`@` never occurs in a Parse id)

The worker strips it before calling the function. When it equals the function's version, the
response gets `Cache-Control: public, max-age=31536000, immutable`, so browsers keep the file too;
otherwise the request is answered like an unversioned one. A URL's version never decides what is
cached, so a wrong one can't pin stale bytes. An `@` or `v=` that isn't 1–16 digits is left alone
and reaches the function unchanged.

**Downloads:** a download button adds `download=1` (with or without a version), which the worker
also strips. The response then gets `Content-Disposition: attachment` with the file's real name
(the S3 object's name, from the URL fs resolved), so the browser saves it, even a PDF that it would
otherwise show, and titles containing `+` or `%` keep them. Browsers ignore a link's `download`
attribute for a file on another host, so this header is what makes a download. Without
`download=1`, S3's own headers decide: harvested files are stored as downloads, the uploaded PDF
displays.

Verification:

```bash
# fs's version: on a 302 from the function (needs the worker secret; staging project shown)
curl -sD - -o /dev/null -H "X-Bloom-Worker-Secret: $SECRET" \
  "https://mwatyhkxsprxgnkcbalq.supabase.co/functions/v1/fs/harvest/VuebFgcL0R/Ososi.bloompub"
# The first request for a file version: CF-Cache-Status MISS; the next: HIT. Unversioned URL.
curl -sD - -o /dev/null "https://staging-api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/Ososi.bloompub"
# path form (read online) with the matching version: 200 text/html, immutable
curl -sD - -o /dev/null "https://staging-api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R@$V/bloomdigital/index.htm"
```

### The worker secret: only the worker may call the functions

A function's own Supabase URL is public and needs no login, so calling it directly would skip
Cloudflare's firewall rules. For fs it would also reveal S3 addresses: its 302 holds one, which
the worker never passes on, and older books' S3 paths contain the uploader's email. So every
function that the worker serves answers only requests carrying a shared secret:

- The worker adds an `X-Bloom-Worker-Secret` header, from its **`BLOOM_WORKER_SECRET` secret**,
  to every request it proxies to Supabase. It replaces any value a client sent, and removes it if
  the secret isn't configured. It never sends it to S3.
- The function compares it in constant time against its project's `BLOOM_WORKER_SECRET` Supabase
  secret and answers **401** to anything else, including when the secret isn't configured. OPTIONS
  preflights don't need it. `supabase/functions/_shared/workerOnly.ts` has the wrapper that does
  this for a function, and the list of functions that go without it.

Use one strong random value (`openssl rand -base64 32`) for **both staging and production**, and
store it as an encrypted secret on all four (both workers, both Supabase projects), never as a
plaintext variable or in `wrangler.toml`. Share it out-of-band. To rotate it, set the new value
on each worker and its Supabase project one right after the other; the functions refuse
requests in between.

### Deploy order: secrets and worker first, then the function

**The worker, its secret and the function must be deployed together, worker first.** The new
worker is backward compatible: if the function still streams the file (a 200), the worker passes
it through untouched, and the old function ignores the secret header. The reverse is not true:
the old worker hands the function's 302 straight to the client (exposing S3 URLs and breaking
cross-origin `fetch()` of fs files from bloomlibrary.org), and a new function without a matching
secret answers every fs request with 401.

The function deploys automatically from GitHub Actions — to the **staging** Supabase project on
every push to `develop`, to **production** on every push to `main`. So:

1. **Dev team:** generate the secret and set it on both Supabase projects (the old function
   ignores it): `supabase secrets set BLOOM_WORKER_SECRET=<value> --project-ref
   mwatyhkxsprxgnkcbalq`, then the same with `--project-ref sekpsuviwfhzzznzrdgx`. Send the value
   to ops out-of-band.
2. **Ops:** on `bloom-api-router-staging`, add `BLOOM_WORKER_SECRET` as an **encrypted secret**
   (Settings → Variables and Secrets → type *Secret*, or `npx wrangler secret put
   BLOOM_WORKER_SECRET --env staging`) and redeploy with the new `worker.js`. Verify (below) that
   fs still works; nothing should change yet, since staging still runs the old function.
3. **Merge the PR to `develop`** (deploys the redirecting function to staging). Run the
   verification below against `staging-api.bloomlibrary.org`, including the direct-call 401.
4. **Ops:** add the same value as an encrypted secret on `bloom-api-router` (production; `npx
   wrangler secret put BLOOM_WORKER_SECRET`) and redeploy with the new `worker.js`. Verify
   production fs is unchanged.
5. **Merge `develop` to `main`** (deploys the function to production). Verify production again,
   then watch the Supabase egress graph drop.

**Verification** (use `staging-api` for staging):

```bash
# 200 PNG, Cache-Control: max-age=31536000, no Location, no x-amz-* headers, no supabase.co
curl -sD - -o /dev/null -H "Origin: https://bloomlibrary.org" "https://api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/thumbnails/thumbnail-256.png"

# 206 with Content-Range
curl -sD - -o /dev/null -H "Range: bytes=0-1023" "https://api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/Ososi.bloompub"

# 304 when revalidating with the ETag from a previous response
curl -sD - -o /dev/null -H 'If-None-Match: "<etag>"' "https://api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/Ososi.bloompub"

# 404 for a missing file, still with Access-Control-Allow-Origin
curl -sD - -o /dev/null -H "Origin: https://bloomlibrary.org" "https://api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/no-such-file.pdf"

# Calling the function directly, without the secret: 401 and no Location
# (staging: mwatyhkxsprxgnkcbalq.supabase.co)
curl -sD - -o /dev/null "https://sekpsuviwfhzzznzrdgx.supabase.co/functions/v1/fs/harvest/VuebFgcL0R/Ososi.bloompub"
```

If fs answers 401 through `api.bloomlibrary.org`, the worker's and the project's
`BLOOM_WORKER_SECRET` don't match (or one is missing).

**Rollback:** revert the function change (on `develop`/`main`, which redeploys it). The new
worker can stay; it passes the old function's 200s through.

### Testing the worker locally

`supabase/functions/tests/cloudflare-worker-test.ts` unit-tests the worker under Deno (part of
`pnpm test`). To run the real worker in `workerd` against a locally served function, copy
this folder to a scratch folder; in the copy change `url.protocol = "https:"`
and `url.port = ""` to `"http:"` and the function's port, and set
`SUPABASE_FUNCTIONS_HOST = "localhost"`; run `npx wrangler dev --var
BLOOM_WORKER_SECRET:<the value in your .env.local>` there and curl
`http://127.0.0.1:8787/v1/fs/...`.

## Current state — deployed 2026-07-10 ✅

Both workers are live:

| Worker | Route | `SUPABASE_FUNCTIONS_HOST` | `ORIGIN_HOST` |
| --- | --- | --- | --- |
| `bloom-api-router-staging` | `staging-api.bloomlibrary.org/v1/*` | `mwatyhkxsprxgnkcbalq.supabase.co` (staging project) | `bloom-functions.azurewebsites.net` |
| `bloom-api-router` | `api.bloomlibrary.org/v1/*`, `social.bloomlibrary.org/v1/social*` | `sekpsuviwfhzzznzrdgx.supabase.co` (production project) | (not set — falls through to the zone's origin) |

Each worker routes the functions in its own `SUPABASE_FUNCTIONS` variable in `wrangler.toml` to
Supabase: production **`fs`, `social` and `opds`** (`opds` from the first deploy after
it joined the list), staging every function migrated so far. All other
`/v1/*` traffic still goes to the Azure Functions app. Each function we migrate is a one-line addition — see
[Ongoing changes](#ongoing-changes-adding-a-function) below.

The workers replaced two 302 **Redirect Rules** (`supabase edge functions` and
`supabase edge functions - staging`, now disabled but kept in the dashboard for rollback).
The 302 approach happened to work for `fs` (public, GET-only) but would have broken the
functions migrating next: CORS preflights can't follow redirects, 302 turns POST into GET, and
auth headers get dropped on cross-origin redirects.

## Files

- [`worker.js`](worker.js) — the worker's entry point and router (ES module, no dependencies)
- [`gateway/`](gateway/) — the gateway pipeline, its login step and one module per service
- [`wrangler.toml`](wrangler.toml) — the deployment config: routes, variables, KV bindings, the rate limit, logs

## How they were deployed (reference)

Completed 2026-07-10; kept for reference (e.g. re-creating a worker from scratch). The worker was
a single file then. The same script is deployed twice. **Stage 1** replaced the staging redirect rule on
`staging-api.bloomlibrary.org` with the worker, pointed at our *staging* Supabase project, where
we verified the proxying behavior without touching live traffic; **Stage 2** then did the same
on `api.bloomlibrary.org`. The verification curls remain useful any time a worker changes.

All values are pre-filled in `wrangler.toml`; the Azure Functions app is
`bloom-functions.azurewebsites.net` (the DNS target of `api.bloomlibrary.org`).

### Stage 1 — staging worker (no live traffic affected)

1. **Create the worker**. Worker scripts live at the *account* level, not the zone — from
   inside the `bloomlibrary.org` zone, click the account name in the breadcrumb (or the
   "Manage Workers" button on the zone's Workers Routes page). Then: **Workers & Pages →
   Create application → Workers tab → Create Worker** → name it `bloom-api-router-staging` →
   **Deploy** the starter, then deploy the worker's code with Wrangler (see
   [Deploying](#deploying-wrangler-only)).
2. **Variables** (worker → Settings → Variables and Secrets, plaintext):
   - `SUPABASE_FUNCTIONS_HOST` = `mwatyhkxsprxgnkcbalq.supabase.co` (staging Supabase project)
   - `ORIGIN_HOST` = `bloom-functions.azurewebsites.net`
3. **Route**: add `staging-api.bloomlibrary.org/v1/*` on zone `bloomlibrary.org`
   (zone sidebar → **Workers Routes** → Add route, or the worker's Settings → Domains & Routes).
   (The DNS record for that hostname already exists — the staging redirect rule uses it.)
4. **Disable or delete the Redirect Rule named `supabase edge functions - staging`.** This is
   required: Redirect Rules execute before Workers in Cloudflare's traffic sequence, so while
   the rule is active the worker never sees the `fs` traffic.
5. Tell the Bloom dev team it's live; we will run the verification below and confirm before
   Stage 2. Nothing about `api.bloomlibrary.org` changes in this stage.

**Staging verification** (run by the dev team, listed here for completeness):

```bash
# fs proxied to staging Supabase: expect HTTP 200 PNG, no 302, no supabase.co in headers
# (dev-harvest serves *dev* data; if this returns 400, the example book was deleted from the
# dev site — substitute any book id from dev.bloomlibrary.org)
curl -sD - -o /dev/null "https://staging-api.bloomlibrary.org/v1/fs/dev-harvest/ZWI7FUQnDd/thumbnails/thumbnail-256.png"

# Range request through the proxy: expect HTTP 206
curl -sD - -o /dev/null -H "Range: bytes=0-1023" "https://staging-api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/Ososi.bloompub"

# Azure fall-through via ORIGIN_HOST: expect a 404 that includes a
# "Request-Context: appId=..." header (that header comes from Azure)
curl -sD - -o /dev/null "https://staging-api.bloomlibrary.org/v1/subscriptionInfo/not-a-real-code"
```

### Stage 2 — production worker (after staging is confirmed)

> Production's `SUPABASE_FUNCTIONS` (in `wrangler.toml`) lists only the functions moved so
> far, starting with `fs`; it grows one function at a time as each passes staging
> verification (each is an instant rollback if needed).

1. **Create the worker**: same steps as Stage 1, same script, named `bloom-api-router`.
2. **Variable**: `SUPABASE_FUNCTIONS_HOST` = `sekpsuviwfhzzznzrdgx.supabase.co`
   (the production Supabase project; same host the current production redirect rule points at).
   **Do NOT set `ORIGIN_HOST` on production** — non-migrated paths must fall through to the
   zone's existing origin config for `api.bloomlibrary.org`, unchanged.
3. **Route**: add `api.bloomlibrary.org/v1/*` on zone `bloomlibrary.org`.
4. **Disable or delete the Redirect Rule named `supabase edge functions`** (same reason as
   Stage 1 step 4). **Do not touch** the DNS record pointing `api.bloomlibrary.org` at
   `bloom-functions.azurewebsites.net` — the worker relies on it as the fall-through origin.

**Production verification:**

```bash
# fs now proxies: expect HTTP 200 PNG, and NO 302 / no supabase.co in any header
curl -sD - -o /dev/null "https://api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/thumbnails/thumbnail-256.png"

# Range requests still work: expect HTTP 206
curl -sD - -o /dev/null -H "Range: bytes=0-1023" "https://api.bloomlibrary.org/v1/fs/harvest/VuebFgcL0R/Ososi.bloompub"

# Azure passthrough unchanged: expect a 404 with a "Request-Context: appId=..." header
curl -sD - -o /dev/null "https://api.bloomlibrary.org/v1/subscriptionInfo/not-a-real-code"
```

Also load https://bloomlibrary.org and confirm book thumbnails render (they come through
`/v1/fs/`).

## Rollback

- **Production**: remove the route `api.bloomlibrary.org/v1/*` from `bloom-api-router` (or
  delete the worker) and re-enable the `supabase edge functions` Redirect Rule. All traffic
  then behaves exactly as before this change.
- **Staging**: remove the route and re-enable the `supabase edge functions - staging` rule.
  No live traffic either way.

## Ongoing changes: adding a function

Each migration phase adds the function's name to a worker's `SUPABASE_FUNCTIONS` variable in
`wrangler.toml` and redeploys it: staging's first, production's after we verify. The
function must answer only the worker (see "The worker secret" above).

A developer's Wrangler login can deploy without the dashboard. Run Wrangler from a scratch
folder holding a copy of `worker.js`, `gateway/` and `wrangler.toml`, with the `routes` lines
deleted from the copy, so every other setting deploys as checked in. Then `wrangler versions upload` and
`wrangler versions deploy <id>@100%`; secrets carry over. Before deploying, note the live
version (`wrangler deployments status`) for rollback, and check that staging isn't running
another branch's work. The dashboard's "Add route" button may be disabled for a developer; the
Cloudflare API (`POST /zones/<zone>/workers/routes`) with the same login adds one route without
touching the others. Avoid `wrangler triggers deploy`, which rewrites all of a worker's routes.

### `aiTranscripts`: its rate limit, and putting it live

Anybody can send a file to `aiTranscripts`, because Bloom sends transcripts without a login. So the
worker lets one IP address send 30 a minute, and answers any more with a 429. The limit is the
`TRANSCRIPT_LIMIT` binding in [`wrangler.toml`](wrangler.toml), and `refuseTooManyTranscripts` in
[`worker.js`](worker.js) applies it to `PUT` requests to `/v1/aiTranscripts/...` alone. It is
[Cloudflare's rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/),
so there is nothing to set up in the dashboard. It counts in each Cloudflare location separately, and
the count is approximate. If the binding is missing or fails, the worker lets the upload through and
logs an error.

**Staging.** The function and its Storage bucket are on the staging Supabase project. The address will
work once somebody with Workers permission has published the staging worker, from this folder on an
up-to-date `develop`:

```bash
npx wrangler@latest versions upload --env staging
npx wrangler@latest versions deploy --env staging    # choose the version just uploaded, at 100%
```

Then check it. The loop sends 40 uploads, and the last ones should answer 429:

```bash
URL=https://staging-api.bloomlibrary.org/v1/aiTranscripts/11111111-2222-3333-4444-555555555555
# 400 "The body must be a zip"; a 404 means that the worker is not live yet
curl -s -w ' %{http_code}\n' -X PUT -H "X-Bloom-Transcript-Secret: $(openssl rand -hex 32)" -d x "$URL"
for i in $(seq 40); do curl -s -o /dev/null -w '%{http_code} ' -X PUT -d x "$URL"; done
```

**Production, later:**

1. Apply the `ai_transcripts` migration to the production Supabase project, and merge `develop` to
   `main`, which deploys the function.
2. Add `"aiTranscripts"` to production's `SUPABASE_FUNCTIONS` in `wrangler.toml`. The limit is there
   already.
3. Publish the worker with the two commands above, with `--env=""` in place of `--env staging`, and
   check it in the same way at `api.bloomlibrary.org`.

### Moving `social`

Done 2026-12-02. Kept for reference and rollback.

`social` is served on two hosts, so it needs a route as well as the list entry:

1. Add `social` to production's `SUPABASE_FUNCTIONS`.
2. Add the route `social.bloomlibrary.org/v1/social*` (as in `wrangler.toml`). Only `social`
   moves on that host; its other paths keep going to Azure.

Check both hosts. Each should answer 200 with `x-served-by: supabase-edge-runtime`,
`Content-Type: text/html; charset=utf-8` and a CSP containing `script-src 'unsafe-inline'`,
and the page should name its own host in `og:url` and send the visitor to the link:

```bash
for host in api social; do
  curl -s -D - "https://$host.bloomlibrary.org/v1/social?link=https://bloomlibrary.org/book/test&title=t" \
    | grep -iE '^HTTP|x-served-by|content-type|content-security-policy|og:url|content="https|window.location'
done
```

Then open one of those URLs in a browser: it should land on the book page.

Rollback: remove `"social"` from the list and the `social.bloomlibrary.org` route.
