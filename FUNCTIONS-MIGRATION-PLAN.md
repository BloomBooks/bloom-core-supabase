# Azure Functions → Supabase Edge Functions Migration Plan

This document is the plan for migrating the Bloom Library API from
[bloom-azure-functions](https://github.com/BloomBooks/bloom-azure-functions) (Azure Functions,
Node/TypeScript) to this repo (Supabase Edge Functions, Deno/TypeScript).

Status as of December 2026: **`fs` and `social` are migrated** and serve production traffic
through the proxying Cloudflare Worker (Phase 0.5, deployed 2026-07-10; `social` moved
2026-12-02). Everything else still runs on Azure. Since October 2026 the `fs` function only redirects to S3 and the
worker carries the file bytes, to stay within the Supabase egress quota (see Phase 0).

---

## 1. Current state

### Public API

All clients call `https://api.bloomlibrary.org/v1/<function>`. Known consumers:

| Consumer | Endpoints used |
| --- | --- |
| BloomLibrary2 (blorg) | `books` (queries), `stats`, `social` (share links), `fs` (book artifacts/thumbnails) |
| Bloom Desktop (`BloomLibraryBookApiClient.cs`) | `books` (`:upload-start` / `:upload-finish`), `status`, `books/{id}:permissions` |
| External OPDS partners (API accounts) | `opds` (which emits links back into `fs`) |
| Social-media scrapers (Facebook, etc.) | `social` (also via `social.bloomlibrary.org/v1/social`) |

### Azure function inventory

| Function | Trigger | Mutating? | External dependencies | Auth |
| --- | --- | --- | --- | --- |
| `fs` ✅ migrated | HTTP GET | No | ParseServer, S3 (public GET) | none |
| `social` | HTTP GET | No | none (pure HTML) | domain allow-list |
| `subscriptions` | HTTP GET (`/v1/subscriptionInfo/{code}`) | No | Google Sheets (service account) | none |
| `opds` | HTTP GET | No | ParseServer (incl. `catalog-service` login) | API-account `key` param |
| `stats` | HTTP GET/POST | No (temp table only) | Postgres analytics DB (read-only user), ParseServer | none |
| `contentfulToCrowdin` | Timer (22:30 daily) | Yes (writes to Crowdin) | Contentful (read), Crowdin (write) | tokens |
| `dailyTimer` ✅ migrated | Timer (10:40 daily) | Yes (refreshes PG materialized views) | Postgres (admin user) | n/a |
| `bookCleanup` | Timer (12:40 daily) | **Yes — deletes** S3 files and Parse records | ParseServer (`book-cleanup` login), S3 | password |
| `status` | HTTP GET | No | Azure Durable Functions state | none |
| `books` | HTTP GET/POST/DELETE | **Yes** (Parse + S3 writes) | ParseServer, S3/STS, Contentful, Durable Functions | Parse session token |
| `longRunningActionOrchestrator` / `longRunningActions` | Durable (internal) | Yes (does the upload work) | ParseServer, S3 | internal |

### This repo (Supabase)

- One deployed edge function: `fs` (`supabase/functions/fs/`), Deno, `verify_jwt = false`.
- Shared code in `supabase/functions/_shared/` — `BloomParseServer.ts` was ported wholesale from
  the Azure repo, so much of the plumbing for future functions (book CRUD, service-user logins,
  S3 link helpers) already exists here, though only a small slice is currently used.
- CI/CD: GitHub Actions. PRs run tests; push to `develop` deploys to the **staging** Supabase
  project; push to `main` deploys to **production** (`.github/workflows/`).
- Secrets so far: `BLOOM_PARSE_APP_ID_{PROD,DEV,UNIT_TEST}` plus deploy credentials.

---

## 2. The Cloudflare situation

> **2026-07-10 update:** the 302 Redirect Rules described below have since been replaced by
> the proxying Worker (Phase 0.5 ✅ — see Appendix A for the current routing). This section is
> kept as background on why the replacement was necessary.

**What we knew (verified by inspecting live traffic, 2026-07-08):**

- All `api.bloomlibrary.org` traffic goes through Cloudflare.
- **The `fs` split is a redirect ("forwarding"), not a proxy.** It is implemented as two
  Cloudflare **Redirect Rules** (confirmed from the dashboard, 2026-07-08):
  - `supabase edge functions`: host `api.bloomlibrary.org` + path starts with `/v1/fs/` →
    302 to `concat("https://sekpsuviwfhzzznzrdgx.supabase.co/functions/v1/fs/", ...)`
  - `supabase edge functions - staging`: host `staging-api.bloomlibrary.org` + path starts with
    `/v1/fs/` → 302 to `concat("https://mwatyhkxsprxgnkcbalq.supabase.co/functions/v1/fs/", ...)`

  So there is a **staging API hostname** (`staging-api.bloomlibrary.org` → the staging Supabase
  project) alongside production. Verified live: `GET https://api.bloomlibrary.org/v1/fs/*`
  returns `302 Found` from Cloudflare with the path rewritten `/v1/` → `/functions/v1/`; the
  client then fetches from Supabase directly.
- **Everything else is reverse-proxied to Azure**: the `api.bloomlibrary.org` DNS record points
  at `bloom-functions.azurewebsites.net` (proxied through Cloudflare). Verified live —
  e.g. `/v1/subscriptionInfo/*` returns the Azure response directly (Azure's `Request-Context`
  App Insights header present, no redirect).
- `social.bloomlibrary.org/v1/social*` goes through the same worker (since 2026-12-02; see
  "Moving `social`" in `cloudflare/README.md`). That host's other paths still go to Azure.

**Why forwarding works for `fs` but not for most other functions:** `fs` is public, GET-only,
and called with no custom headers — a CORS "simple request" that never triggers a preflight, and
every client (browser, curl, `<img>` tags) follows GET redirects transparently. The other
functions break one or more of those assumptions; see §2a below. **The plan assumes we replace
the redirect with a true proxy before migrating anything beyond `fs`.**

The rest of the routing is documented in Appendix A.

This routing layer is the cutover/rollback lever for the whole migration: each function migrates
by adding one entry to a worker's `SUPABASE_FUNCTIONS` list, and rolls back by removing it.
Each environment's list is version-controlled in [`cloudflare/wrangler.toml`](cloudflare/wrangler.toml)
and the routing in [`cloudflare/worker.js`](cloudflare/worker.js); keep Appendix A current as
routes change.

### §2a. Why the current redirect approach must change before Phase 1+

Problems with 30x forwarding for the remaining functions:

1. **CORS preflights cannot follow redirects.** Any browser request with a JSON body or a custom
   header (`Authentication-Token`, `Content-Type: application/json`) triggers an `OPTIONS`
   preflight, and the fetch spec treats a redirect response to a preflight as a network error.
   This breaks blorg's calls to `stats` (POST + JSON) and `books` (auth header) outright.
2. **302 converts POST to GET.** Browsers and most clients re-issue a 302'd POST as a bodyless
   GET, breaking `books:upload-start/finish` and `DELETE books/{id}`. A 307/308 preserves the
   method, but only for clients that can replay the body, and it doesn't fix problem 1 or 3.
3. **Auth headers are dropped on cross-origin redirects.** The fetch spec strips `Authorization`
   when following a redirect to a different origin, and .NET's `HttpClient` (Bloom Desktop) does
   the same — risky for any authenticated endpoint even where the redirect is otherwise followed.
4. **Unknown clients may not follow redirects at all** — OPDS partner harvesters, social-media
   scrapers hitting `social`, older Desktop code paths.
5. **It leaks the Supabase project URL** into clients, caches, and logs, and adds a full extra
   round-trip (new TLS connection to `*.supabase.co`) per request.

**Recommendation:** replace the redirect with a **Cloudflare Worker** on
`api.bloomlibrary.org/v1/*` that proxies (`fetch()`) matching paths to
`<project-ref>.supabase.co/functions/v1/...` and passes everything else through to Azure. Workers
are available on any Cloudflare plan (the alternative — Origin Rules with host-header override to
an external origin — is Enterprise-only), keep `api.bloomlibrary.org` as the only origin clients
ever see, preserve method/headers/CORS semantics, and give us a per-path routing table we can
version-control with Wrangler. Migrating `fs` from the 302 rule into that Worker is the proof
step, and becomes **Phase 0.5** — a prerequisite for every later phase.

**The worker is deployed (2026-07-10)**: `bloom-api-router-staging` and `bloom-api-router`
are live on `staging-api.bloomlibrary.org/v1/*` and `api.bloomlibrary.org/v1/*` (production
also on `social.bloomlibrary.org/v1/social*`), routing the functions in their
`SUPABASE_FUNCTIONS` lists to Supabase. Code, Wrangler config, current state, and
verification/rollback instructions are in [`cloudflare/`](cloudflare/README.md). (A developer's
Wrangler login can deploy both workers; each later phase is a one-line change to the worker's
routing list, staging worker first.)

---

## 3. Migration order (lowest risk → highest risk)

Risk here combines: implementation complexity, blast radius if it breaks, whether it mutates
data, and how easily it rolls back (all HTTP functions roll back instantly via the Cloudflare
rule; timers roll back by re-enabling the Azure timer).

**The API contract.** [`api-spec.yml`](api-spec.yml) — the OpenAPI spec for the public API at
`https://api.bloomlibrary.org/v1`, ported from the Azure repo — is landed **first**, ahead of
every phase below, as the reference each migration must preserve. The phases move each endpoint's
*implementation* from Azure to Supabase; the contract they honor does not change. Everything in
`api-spec.yml` is live; planned-but-unimplemented endpoints (currently only `/languages/{tag}`,
never implemented in either repo) live in [`api-spec-next.yml`](api-spec-next.yml) and graduate
to `api-spec.yml` when built.

### Phase 0 — `fs` ✅ done
Serving production. Remaining follow-ups: document the Cloudflare rule (Appendix A), and confirm
Azure `fs` traffic has actually dropped to zero before deleting the Azure function.

**Egress fix (October 2026):** we exceeded the Supabase egress quota because Edge Function
response bytes count as uncached Supabase egress, and `fs` streamed every file (thumbnails,
`.bloompub`, PDFs, audio) from S3 through the function. Now the function only does the Parse
lookup and answers with a 302 to the S3 URL; the worker follows that redirect server-side and
streams the file from S3 to the client, so Cloudflare (no egress fees) carries the bytes and
clients still see only `api.bloomlibrary.org`. The response shaping (header whitelist,
304/404 mapping, `x-amz-*` stripping, thumbnail caching) moved into the worker with it. The
function only answers requests carrying the worker's `BLOOM_WORKER_SECRET` header, since its
302 reveals S3 addresses (which can contain uploader emails). The worker, its secret and the
function must be deployed together, worker first — see
[`cloudflare/README.md`](cloudflare/README.md#fs-the-worker-carries-the-file-bodies).
**For later phases:** a function that returns large bodies should hand the bytes to the worker
the same way rather than stream them itself.

### Phase 0.5 — Replace the 302 redirects with a proxying Worker ✅ done
Stand up the Cloudflare Worker described in §2a in two stages: first replace the **staging**
redirect rule (`staging-api.bloomlibrary.org` → staging Supabase project) and verify proxying
behavior there (headers, range requests, caching, Azure fall-through); then replace the
production rule on `api.bloomlibrary.org`. Every subsequent phase is then "add a path to the
Worker's routing table," rolled out staging-first the same way.

Status: **✅ deployed by ops 2026-07-10** — both workers live, at first routing only `fs`; both
redirect rules disabled (kept for rollback). Verified staging and production: 200 PNG through
the proxy with no 302, 206 on Range requests, and Azure fall-through intact
(`Request-Context` header present). See [`cloudflare/`](cloudflare/README.md) for current
state, verification curls, and the per-function extension process.

### Phase 1 — `social` (trivial, no dependencies)
- Pure HTML generation with a `bloomlibrary.org` domain allow-list; no external services, no
  secrets, read-only.
- Watch-outs: preserve exact OpenGraph output (test with Facebook's sharing debugger);
  `social.bloomlibrary.org` needs its own Cloudflare rule in addition to
  `api.bloomlibrary.org/v1/social`.
- Status: **LIVE (2026-12-02)** on both `api.bloomlibrary.org/v1/social` and
  `social.bloomlibrary.org/v1/social`; the Azure function stays deployed for rollback. Two changes
  from the Azure version: parameters are HTML-escaped (the Azure version interpolated them raw —
  an injection vector), and the public `og:url` is reconstructed from a custom header the worker
  sends (see the `og:url` finding below). No special cutover ordering is needed.

#### The `og:url` / host-rewrite problem (verified on staging 2026-07-17)
When the worker proxies a migrated function it must rewrite the request host to
`<ref>.supabase.co` — you cannot reach Supabase under the `bloomlibrary.org` host. So the
function sees its own URL as the Supabase one and can't build a public `og:url` from `req.url`.
The code tries to carry the original host across in an `X-Forwarded-Host` header the worker
sets — **but that header does not survive.** `X-Forwarded-*` are proxy-managed headers, and the
Cloudflare/gateway layer in front of the Supabase runtime strips or overwrites them before the
Deno function sees them. Verified on staging: a `curl` that set `X-Forwarded-Host` **by hand,
directly at `*.supabase.co` (bypassing the worker entirely), still didn't reach the function** —
so the loss is at the Supabase edge, not in our worker. Result: `og:url` silently falls back to
the `*.supabase.co` URL — exactly the leak §2a-5 warns about.

**Current production behavior (verified 2026-07-17).** Production is unaffected today because it
is still on Azure. Both public entry points — `api.bloomlibrary.org/v1/social` and
`social.bloomlibrary.org/v1/social` — hit the *same* Azure function (identical `Request-Context`
appId) and differ in exactly one way: each **mirrors its own host into `og:url`** (`api.…` →
`https://api.bloomlibrary.org/v1/social?...`, `social.…` →
`https://social.bloomlibrary.org/v1/social?...`). Azure gets this for free because the request
reaches it already bearing the public host. Preserving that per-host mirror is the target
behavior for the migrated version.

Second, latent bug found the same way: `getPublicUrl` strips a `/functions/v1/` path prefix, but
the function's actual `req.url` path is `/social` (no such prefix), so even a surviving header
would rebuild `/social`, not the `/v1/social` Azure emits.

**Resolution (implemented): carry the public URL in a custom header.** `X-Forwarded-*` is
stripped, but a *non-proxy-managed* header rides through the Supabase edge untouched. Verified on
staging 2026-07-17: with `X-Bloom-Public-Url` set to a `social.bloomlibrary.org` URL, `og:url`
came back as that public URL with **no `*.supabase.co`** — both when routed through the existing
worker (which copies client headers) and when sent directly to the Supabase function. So:
- **Function side:** `getPublicUrl` reads a full public URL from `X-Bloom-Public-Url`, validated
  against the `bloomlibrary.org` allowlist, and otherwise falls back to `req.url`. Carrying the
  *full* URL also disposes of the `/functions/v1/` vs `/v1/social` path bug above, since the worker
  sends the already-correct public path. (The dead `X-Forwarded-Host` path has been removed.)
- **Worker side (deployed to staging 2026-07-17; production deploy pending):** the routing worker
  sets `X-Bloom-Public-Url` to the original public request URL (host + `/v1/…` + query) in place of
  `X-Forwarded-Host`.

This supersedes the earlier idea of a DNS/custom-domain switch: **no Supabase custom domain is
needed, and `social` need not be cut over last** — it works correctly through the worker on both
`api.bloomlibrary.org` and `social.bloomlibrary.org` (each mirrors its own host, since the worker
forwards whichever public URL the request arrived on).

**HTML on `*.supabase.co`.** On its own domain, Supabase sends a function's HTML as `text/plain`
with `nosniff`, under `Content-Security-Policy: default-src 'none'; sandbox`, so a browser would
show `social`'s page as text and never run its redirect script. The worker re-serves `social`'s
page as HTML under a policy that allows only its inline script (`asSocialPage` in
`cloudflare/worker.js`).

**End-to-end verified on staging (2026-07-17).** With the worker change deployed, a plain request
through `staging-api.bloomlibrary.org/v1/social` (no client-set header) returned
`og:url = https://staging-api.bloomlibrary.org/v1/social?...` with no `*.supabase.co` and the
redirect intact — the worker injects the header on its own and the function honors it, matching
Azure's current per-host behavior.

Remaining step: deploy the same `cloudflare/worker.js` to **production** at cutover time. Until
then, production stays on Azure; and on staging, any not-yet-wired host simply falls back to
`req.url` (no regression).

### Phase 2 — `subscriptions` (read-only, one simple dependency)
- Route `/v1/subscriptionInfo/{code}`; reads one named range from a Google Sheet.
- Needs the Google service-account secrets moved to Supabase
  (`BLOOM_GOOGLE_SERVICE_ACCOUNT_EMAIL`, `BLOOM_GOOGLE_SERVICE_PRIVATE_KEY`,
  `BLOOM_SUBSCRIPTION_SPREADSHEET_ID`). The `googleapis` npm client works under Deno via `npm:`
  specifiers, or swap for a plain JWT + fetch call to the Sheets REST API.
- Consumed by Bloom Desktop for subscription/branding codes, so verify against a released
  Desktop build before cutover.
- Status: **implemented** (`supabase/functions/subscriptionInfo/` — named for its URL segment,
  not the Azure folder name `subscriptions`). Uses a hand-rolled service-account JWT +
  Sheets REST call instead of the googleapis npm package.

### Phase 3 — `contentfulToCrowdin` (first timer; not user-facing)
- Daily one-way sync: Contentful → three l10n JSON files → Crowdin. No Bloom data touched;
  a failure is visible only to translators and is easy to re-run.
- Supabase Edge Functions have no timer trigger. Options:
  a. **pg_cron + pg_net** in the Supabase Postgres calling the edge function on schedule
     (the standard Supabase pattern), or
  b. a GitHub Actions `schedule:` workflow in this repo that invokes the function (simpler,
     visible in git, one less moving part in the database).
  Pick one and reuse it for the other timers.
- Run both Azure and Supabase versions in parallel for a few days (Crowdin uploads are
  idempotent) before disabling the Azure timer.
- Status: **implemented** (`supabase/functions/contentfulToCrowdin/`). Scheduling mechanism
  chosen: **GitHub Actions cron** (`.github/workflows/cron-contentful-to-crowdin.yml`, daily
  22:30 UTC, same as Azure). The function is gated by an `x-bloom-cron-secret` header matching
  the `BLOOM_CRON_SECRET` secret.
- **Cutover config.** Real Crowdin writes are opt-in (see "Differences from the Azure
  implementation" below): set `BLOOM_CONTENTFUL_TO_CROWDIN_ENABLE_UPLOAD=true` on the
  **production** Supabase project only, and first do a dry run against staging to confirm the
  logged high / low / church counts look sane.
- **Scheduled target is temporarily staging.** The scheduled cron is meant to hit
  **production**, but for now it falls back to staging because the function only exists on the
  staging project. Once `contentfulToCrowdin` is deployed to production, switch the scheduled
  branch of `TARGET_ENV` in `.github/workflows/cron-contentful-to-crowdin.yml` from `'staging'`
  back to `'production'` (this is also flagged in a comment there). Manual `workflow_dispatch`
  runs are unaffected — they still choose the deployment.

#### Differences from the Azure implementation

Same inputs and outputs — the same Contentful space, the same three Crowdin files/ids, and the
same daily 22:30 UTC schedule — but the port changed several things:

- **Trigger.** Azure used a built-in timer trigger. Supabase Edge Functions have none, so a
  GitHub Actions `schedule:` workflow (`cron-contentful-to-crowdin.yml`) POSTs to the deployed
  function. The function runs with `verify_jwt = false` and authenticates the caller itself via an
  `x-bloom-cron-secret` header (matching `BLOOM_CRON_SECRET`); the Azure timer needed no HTTP auth.
- **Contentful access.** Azure used the `contentful` npm SDK (`client.getEntries`). We call the
  Contentful Content Delivery REST API directly (`cdn.contentful.com/.../entries`) since we only
  need flat fields. The query is identical (`content_type`, `fields.localization[ne]=No`,
  `limit=1000`), so the server-side filtering behavior is the same.
- **Crowdin upload — now awaited.** Azure used the Crowdin SDK and did **not** await the upload
  promises (fire-and-forget), so a failed upload could pass silently. We call the Crowdin REST v2
  API directly (the same two calls the SDK made — `storages` POST, then `files/{id}` PUT), `await`
  both via `Promise.all`, check each response, and fail the run (throw → HTTP 500 → the workflow
  job fails) on any error.
- **When it writes — inverted to opt-in.** Azure ran for real unless it detected a local
  environment (`if (!runEvenIfLocal && isLocalEnvironment()) return;`) — i.e. "run unless local",
  which meant Azure *staging* also wrote to the real Crowdin and had to be disabled by hand in the
  portal. We inverted this: uploads happen only when
  `BLOOM_CONTENTFUL_TO_CROWDIN_ENABLE_UPLOAD=true` (production). Local and staging default to a dry
  run that reads Contentful and logs the counts but writes nothing — no manual disabling, and local
  dev can't write by accident.
- **Empty-file guard — new.** Azure had only the upper-bound `>= 1000` guard and uploaded each file
  unconditionally, so a filter matching zero entries would blank a Crowdin file (this never fired
  because production always has entries in every bucket). We added a lower-bound guard
  (`assertNoEmptyFiles`) that throws before uploading if any of the three files would be empty. It
  is all-or-nothing — any empty bucket aborts the whole run — and runs in dry runs too. (A future
  refinement could make it per-file.)
- **Not ported yet.** Azure's `common/contentful.ts` also holds the editor-collection permission
  helpers used by the `books` function; those are deliberately left for the `books` migration.
- **Naming / config.** Env var names were standardized (`BLOOM_CONTENTFUL_READ_ONLY_TOKEN`,
  `BLOOM_CROWDIN_API_TOKEN`, `BLOOM_CRON_SECRET`, `BLOOM_CONTENTFUL_TO_CROWDIN_ENABLE_UPLOAD`) and
  supplied through the Supabase edge-runtime secrets (`config.toml`) instead of Azure app settings.

### Phase 4 — `opds` (read-only, but external contract)
- ParseServer-only dependency, and `_shared/BloomParseServer.ts` already has the
  `catalog-service` login helper ported. Main work is porting the XML catalog generation and its
  tests.
- Risk is the **external contract**: OPDS partners consume this XML with their own parsers.
  Mitigate with byte-level diffing of old vs. new output across a matrix of
  `lang`/`tag`/`epub`/`src` parameters before cutover.
- Needs `BLOOM_PARSE_CATALOG_SERVICE_PASSWORD` (+ unit-test API-account id for tests), and
  `OPDS_PAGE_SIZE=100000` on production only (see the §4 secrets checklist).
- **Egress — a cutover prerequisite** (see [§4 Supabase egress and invocation budget](#supabase-egress-and-invocation-budget)).
  OPDS is the riskiest remaining function for egress. Its responses average **~370 KB**, it
  served 3.8 GB in 30 days (worst day 1.2 GB, a crawl on 2026-10-21), and its traffic is mostly
  automated (headless Chrome, `curl`, crawlers). A crawler at one request per second would add
  ~30 GB/day of Supabase egress, the same shape as the October `fs` overage. Before cutover,
  put at least one of these in place:
  - stop writing the API key into the feed's links, so the worker can cache **one shared copy**
    of each feed at the edge (with the key in every link, the cache has to be per key and only
    helps repeat fetches by the same client);
  - edge caching of feed responses in the worker (short TTL; cache only 200s);
  - rate limiting, and/or requiring an API account for every request.

  The chosen design (not built yet; the "Phase 1 plan" in the BL-17460 discussion doc): the
  function will write each `/v1/fs` download link with a placeholder for a token, the worker
  will cache each feed page in that form for an hour, shared by all accounts, and on each
  response it will put in one token for the requesting account (account id, an expiry at
  midnight UTC 7 days out, and an HMAC with a secret only the worker holds). On each download
  the worker will check the token, count the download against that account, and let a valid
  token past bot rule A. Thumbnail links stay unsigned.
- Status: **implemented, routed on staging only** (`supabase/functions/opds/`, BL-17460). XML generation,
  book filtering, and api-account gating are ported verbatim (the `entities` npm dependency
  replaced by the shared `escapeMarkup`, which leaves non-ASCII characters as UTF-8). Unlike
  Azure, an unknown `src=` gets a 400 instead of silently meaning production, and four Azure
  feed bugs are fixed: a tag-only ePUB feed takes any ePUB (Azure's is always empty), the account
  comments hold no `--`, language facets escape their names, and the root's "All books" link drops
  `epub=true`. Links use the public URL that the worker passes
  in `X-Bloom-Public-Url`. Acquisition feeds can be paged in the Parse query (`page=`, 1-based,
  ordered by title, then `objectId`) with RFC 5005 `first`/`previous`/`next` links. The page size
  comes from the `OPDS_PAGE_SIZE` environment variable, 500 when it is unset; a value that is not a
  positive whole number also gives 500, with a warning in the log. Production sets 100000, the
  limit of Azure's catalog query, so that no feed is split and a client that does not follow
  `next` links sees no change; it will be unset, giving 500, once the api key holders have been
  told to follow `next` links. Staging leaves it unset, so paging can be tested there. Each
  function instance logs `opds: page size <n>` once, as it starts. Staging's
  `SUPABASE_FUNCTIONS` lists `opds`, so `staging-api.bloomlibrary.org/v1/opds` reaches the
  function; production's does not, so production stays on Azure until cutover, which waits for
  the worker's edge cache of feed pages and its per-account rate limits (the egress
  prerequisite below), and the output diff against Azure (`lang`/`tag`/`epub`/`src` matrix)
  still needs to run on staging.
- Cutover steps for `opds`, in order: set `OPDS_PAGE_SIZE=100000` on the production Supabase
  project; request a production feed once through the function, then check its logs (Supabase
  dashboard → Edge Functions → `opds` → Logs) for `opds: page size 100000`. A log line reading
  500 means the variable is missing or bad, and production would split feeds: stop and fix it
  before adding `opds` to production's `SUPABASE_FUNCTIONS`.

### Phase 5 — `stats` (read-only, adds the Postgres dependency)
- Calls stored procedures in the analytics Postgres DB (read-only user), sometimes seeding a
  temp table with book IDs resolved from Parse.
- New for this repo: direct Postgres connections from an edge function to the *analytics* DB
  (not the Supabase DB). Use a Deno Postgres driver; check that the analytics DB accepts
  connections from Supabase egress IPs, and prefer a pooled connection (the Azure version manages
  a `pg` pool; edge functions are short-lived, so verify connection-per-request performance or put
  pgbouncer in front).
- Note: `stats/events.ts` builds some SQL by string interpolation with only a crude injection
  guard — fix that (parameterized queries) during the port rather than copying it.
- Consumed by blorg's book-stats UI; low write risk, moderate visibility.
- **Invocations, not egress, are the budget to watch** (see
  [§4](#supabase-egress-and-invocation-budget)). `stats` is tiny in bytes (0.6 GB in 30 days) but
  is the busiest endpoint: ~742k requests in 30 days, about a third of them CORS preflights
  (`OPTIONS /v1/stats/reading/book`, ~9k/day, from Bloom Player's reading events). Before cutover,
  have the worker answer CORS preflights for migrated functions itself, so they never reach (and
  are never billed by) Supabase.
- Status: **implemented** (`supabase/functions/stats/`, Postgres via `npm:pg`, same libpq env
  vars as Azure, including `PGSSLMODE`). Three deliberate changes:
  1. SQL is parameterized (fixing the injection-prone interpolation flagged above).
  2. The function answers CORS preflights itself — Azure did CORS at the Functions-host level
     (Azure portal → the function app → API → CORS; not in the repo), so blorg's JSON POST
     would otherwise fail once proxied to Supabase. Where Azure's host config enumerated the
     `*.bloomlibrary.org` subdomains individually, `_shared/utils.ts` allows `bloomlibrary.org`
     and any https subdomain of it, so new subdomains don't need a config change; the
     `functions.azure.com` / `portal.azure.com` entries were Azure portal tooling and were not
     carried over.
  3. Absent `branding`/`country` are sent as SQL NULL. Azure interpolated them into the SQL
     string, sending the literal text `'undefined'`; the stored procedures are written as
     `p_branding IS NULL OR ...` (see `analytics-postgreSQL/schemas/common/functions/`), so
     `'undefined'` could only ever match nothing in the no-temp-table branch. NULL is what the
     SQL was designed for; watch for result differences during staging verification.
- Pre-cutover check: the analytics DB firewall (`bloom-analytics.postgres.database.azure.com`)
  must accept connections from Supabase egress IPs; it may currently allowlist only Azure
  services.

### Phase 6 — `dailyTimer` (small, but first *writing* function) ✅ done
- One job: call `common.refresh_materialized_views()` in the analytics Postgres as the admin
  user. **Chosen approach: schedule it inside the analytics Postgres itself with pg_cron** and
  skip porting the function entirely — it's a DB-to-itself operation; the Azure function is just
  a cron wrapper. The analytics DB is Azure Database for PostgreSQL
  (`bloom-analytics.postgres.database.azure.com`); pg_cron is on its supported-extensions list
  (requires adding `pg_cron` to the `azure.extensions` and `shared_preload_libraries` server
  parameters — needs a server restart — and setting `cron.database_name`).
- **Failure reporting** (pg_cron only *records* outcomes, it never pushes alerts):
  1. pg_cron logs every run in `cron.job_run_details` (status, error message, timings) — the
     audit trail, queryable but passive. Schedule a second pg_cron job to prune it
     (e.g. delete rows older than 30 days).
  2. Azure's Postgres flavor does not support `pg_net`/`http` extensions, so the DB cannot call
     a webhook itself. Active alerting therefore comes from a small external **watchdog**: a
     scheduled GitHub Actions workflow in this repo (daily, an hour or two after the refresh)
     that connects with the read-only user and asserts **freshness** — every materialized view
     refreshed within the last ~25 h — rather than looking for failure rows (a freshness check
     also catches "pg_cron never ran at all", which leaves no failure row). A failing workflow
     notifies via GitHub's built-in failure emails (optionally Slack).
  3. To make freshness checkable, extend `common.refresh_mv_in_transaction()` (in
     `analytics-postgreSQL`) to write each view's refresh time + success/error to a small
     `common.refresh_log` table. Worth adding per-view exception handling at the same time so
     one failing view doesn't abort the remaining six (today an error mid-procedure stops the
     rest).
  4. Alternative/adjunct if ops prefers: Azure Monitor log alerts on the Postgres server logs.
- Note this is a *better* story than the status quo: the Azure `dailyTimer` only logs failures
  to App Insights, which nobody is alerted on either.
- Risk: needs the server-parameter change (restart) on the analytics DB. Failure mode is stale
  stats (detectable, recoverable), not data loss.
- Status: **LIVE (2026-07-22).** The DB side is done — pg_cron is enabled and the
  `refresh-materialized-views` job (a `CALL` to the `refresh_materialized_views()` **procedure**)
  is scheduled and has fired successfully. Because pg_cron enforces RLS (`username = current_user`),
  the read-only user can't see the admin-owned job's rows directly and a plain view doesn't help;
  run history is exposed through an admin-owned **SECURITY DEFINER function**
  `common.mv_refresh_status()`. The watchdog
  (`.github/workflows/cron-analytics-freshness-watchdog.yml`) — a pure-`psql` GitHub Actions cron
  (daily, ~2h after the refresh) that asserts the latest run succeeded within 25h and fails
  (→ GitHub failure email) on staleness/failure/never-fired — reads that function and is **passing**
  (green on commit `dcabbd5`; the `BLOOM_ANALYTICS_READONLY_URL` secret is set). Full ops/DBA
  runbook: [`analytics/README.md`](analytics/README.md). The old Azure `dailyTimer` has been
  **disabled** (Azure portal, 2026-07-22), so cutover is complete — **Phase 6 done.**

### Phase 7 — `bookCleanup` (destructive timer)
- Deletes abandoned-upload S3 files and Parse book records older than 24h. First function that
  can *destroy* data if buggy.
- Mitigations: it already has a `runInSafeMode` flag — run the Supabase port in safe/log-only
  mode for a week alongside the Azure version, diff what each *would* delete, then flip.
  Never run both live simultaneously (double-delete races on the same books).
- Needs `BLOOM_PARSE_BOOK_CLEANUP_PASSWORD_{PROD,DEV,UNIT_TEST}` and the
  `BLOOM_UPLOAD_PERMISSION_MANAGER_S3_*` secrets.
- Status: **implemented** (`supabase/functions/bookCleanup/` + the full S3 helper port in
  `_shared/s3.ts`). Invoked by GitHub Actions like the other timer, but the workflow's
  `schedule:` is **deliberately commented out** — enable it only after safe-mode runs are
  verified and the Azure timer is disabled (running both risks double-delete races). Safe mode
  is a `?safeMode=true` query param (and the workflow_dispatch default) instead of Azure's
  hardcoded constant.

### Phase 8 — `books` + `status` + the durable-function machinery (highest risk, do last)
- The core book upload/query/delete API: Parse session-token auth, uploader/collection-editor/
  moderator permission logic (Contentful), S3 copy/delete, STS temporary credentials, and —
  hardest — the **Azure Durable Functions** pattern (`books:upload-start/finish` → orchestrator →
  activity, polled via `status`, 10-minute timeout).
- Supabase edge functions can't replicate durable orchestration directly (CPU/wall-clock limits,
  no built-in orchestration). The 202-Accepted + poll-`status` contract must be re-implemented;
  realistic options, to be decided in a short design doc when we get here:
  - a jobs table in Supabase Postgres + **Supabase Queues (pgmq)**, with a worker triggered by
    cron or `EdgeRuntime.waitUntil` background tasks;
  - restructure upload-finish so the slow parts (S3 copy, hash diffing) shrink or move
    client-side, possibly eliminating the need for orchestration;
  - keep the orchestration piece on Azure last, migrating the simple `books` GET/permissions
    endpoints first (the `books` routes can be split at Cloudflare by method/action if needed).
- `status` migrates *with* this phase — it's meaningless apart from the orchestration store.
- Status: **implemented** (`supabase/functions/books/`, `supabase/functions/status/`).
  Orchestration design chosen: an `operations` table in this project's Postgres (this repo's
  first migration) plus `EdgeRuntime.waitUntil` background work
  (`_shared/longRunningOperations.ts`). The 202 + `Operation-Location` + poll-`status` contract
  and response shapes are preserved exactly. Known differences from Azure Durable Functions,
  accepted for now (fallback plan is Supabase Queues if they bite):
  - background work is bounded by the edge runtime's wall clock (~400s) vs Azure's 10-minute
    `functionTimeout` — could matter for very large book copies in `upload-start`;
  - if the worker dies mid-operation the row stays `Running` forever (no retry), so Desktop
    would poll until its own timeout.
  Contentful editor-collections permission checks are ported with manual link resolution
  (the REST API doesn't resolve entry links the way the SDK did). Requires the
  `BLOOM_PARSE_SUPER_USER_PASSWORD_{PROD,DEV}` secrets and the migration
  (`supabase db push`) before deployment. Cutover should still be staged: `books` GETs
  (blorg queries) can be verified first, uploads exercised from a real Bloom Desktop against
  staging before flipping production.
- Both current Bloom Desktop releases and blorg depend on this; Desktop versions in the field
  can't be patched, so the API contract (including error shapes and `Operation-Location`
  headers) must be preserved exactly.
- Migrate `books` GET (blorg queries) first behind its own Cloudflare rule, then uploads.
- **Egress** (see [§4](#supabase-egress-and-invocation-budget)):
  - `books` GET returned 1.6 GB in 30 days (avg ~10 KB, worst day 0.39 GB), but a query can ask
    for a large result set. Cap the result size in the function, consider a short edge cache for
    common unauthenticated queries, and include it in rate limiting.
  - **Book files must never pass through a function.** Today Bloom Desktop uploads straight to S3
    with STS temporary credentials, and upload-finish uses server-side S3 copies. Whatever replaces
    the durable orchestration must keep it that way: a function that downloads book files (for
    hash diffing, say) and re-uploads or returns them turns every upload into Supabase egress.
    Do any byte-heavy step client-side, in S3 itself, or outside Supabase.

### Decommission
When Azure traffic is zero (verify via Azure metrics/logs over ≥30 days, remembering monthly
timers and long-tail OPDS clients): disable the functions app, retire the Kudu deployment, rotate
any credentials that lived in Azure app settings, archive the repo with a pointer to this one.

**What remains relevant in the Azure repo** (everything else — functions, shared code, tests,
api-spec, host/deploy config, READMEs — has been ported here or superseded):
1. The **secret values** in the Function App's settings (portal → Configuration → Application
   settings; also on dev machines in `local.settings.json`) — the source when provisioning the
   checklist in §4. Never in git.
2. The **running app itself** until cutover completes.
3. The unit-test Parse server (`bloom-parse-server-unittest.azurewebsites.net`) is a separate
   Azure App Service from the `bloom-parse-server` repo — out of scope; it stays.

---

## 4. Cross-cutting concerns

- **Runtime port (Node → Deno):** axios → `fetch`; `@azure/functions` request/response → the
  `Deno.serve` handler pattern already established in `fs`; npm deps via `npm:` specifiers where
  needed. The `?env=dev` environment-selection convention is already ported (`_shared/utils.ts`).
- **Routing convention:** Azure uses `host.json` `routePrefix: "v1"`; Supabase functions live at
  `/functions/v1/<name>`. Follow the `fs` pattern (scan path segments for the function-name
  marker) so functions work both at their native Supabase URL and behind
  `api.bloomlibrary.org/v1/...`.
- **Secrets:** each phase moves its secrets into Supabase project secrets (staging + prod) and
  GitHub Actions secrets for CI. Where a secret already existed in Azure, its *value* is copied from the
  Azure app settings, but the *name* here follows the standardized
  `BLOOM_<SERVICE>_<WHAT>[_<ENV>]` convention instead of the Azure name. Provisioning checklist (all via
  `supabase secrets set` on both projects; also listed per function in `.env.example` and
  `supabase/config.toml`):

  | Phase | Function | Secrets |
  | --- | --- | --- |
  | 2 | `subscriptionInfo` | `BLOOM_GOOGLE_SERVICE_ACCOUNT_EMAIL`, `BLOOM_GOOGLE_SERVICE_PRIVATE_KEY`, `BLOOM_SUBSCRIPTION_SPREADSHEET_ID` |
  | 3 | `contentfulToCrowdin` | `BLOOM_CONTENTFUL_READ_ONLY_TOKEN`, `BLOOM_CROWDIN_API_TOKEN`, `BLOOM_CRON_SECRET` (new — any random string; must also be a **GitHub repo secret** for the cron workflow) |
  | 4 | `opds` | `BLOOM_PARSE_CATALOG_SERVICE_PASSWORD` |
  | 5 | `stats` | `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSSLMODE` (read-only analytics user) |

  Settings that differ between the projects go in the same place:
  - `OPDS_PAGE_SIZE` (not a secret): production `100000`; staging unset (500, so paging can be
    tested there). See Phase 4.
- **JWT:** each new public function needs `verify_jwt = false` in `supabase/config.toml`
  (or an explicit auth design if we ever want Supabase-native auth).
- **Testing:** keep the ported Jest tests as Deno tests (pattern established in
  `supabase/functions/tests/`). The unit-test Parse Server still runs on Azure App Service
  (`bloom-parse-server-unittest.azurewebsites.net`) — out of scope here, but note it's a residual
  Azure dependency even after this migration completes.
- **Staging:** every phase deploys to the staging Supabase project first (auto on `develop`)
  and is exercised there before the Cloudflare rule flips production traffic.
- **Rollback:** for HTTP functions, rollback = revert the Cloudflare rule (leave the Azure
  function running until decommission). For timers, rollback = re-enable the Azure timer. Keep
  the Azure app deployed and warm until the very end.
- **Monitoring:** decide per-phase how we'll know it broke — Supabase function logs/metrics at
  minimum; consider forwarding errors to whatever alerting the team already watches.

### Supabase egress and invocation budget

We exceeded the Supabase egress quota in October 2026 (see Phase 0): every byte an edge function
returns counts as uncached egress, and `fs` streamed book files. Every phase from here moves more
responses onto that same quota, so each one gets an egress check before cutover.

**The quotas are per organization.** The staging and production projects draw on the same egress
and invocation allowances, so traffic to `staging-api.bloomlibrary.org` (or straight to the
staging project) counts too.

**Measured load of what is left to migrate** (Cloudflare zone analytics, 30 days, 2026-10-06 to
11-04; bytes as delivered, i.e. compressed — Supabase compresses function responses and the
worker's requests accept compression, so this approximates what Supabase would bill):

| Function | Requests / 30 d | Bytes / 30 d | Avg response | Worst day | Risk |
| --- | --- | --- | --- | --- | --- |
| `opds` (Phase 4) | 10,388 | 3.8 GB | ~370 KB | 1.2 GB | **High**: large responses, mostly crawled |
| `books` (Phase 8) | 148,195 | 1.6 GB | ~10 KB | 0.39 GB | Medium: unbounded result sets |
| `stats` (Phase 5) | 742,437 | 0.6 GB | <1 KB | 0.04 GB | Low bytes, **high invocations** |
| `status` (Phase 8) | 39,298 | 0.03 GB | <1 KB | — | Low |
| `social`, `subscriptionInfo` (Phases 1–2) | ~16,400 | ~0 | ~1 KB | — | Low |
| `fs` (done) | 108,556 | ~0 from Supabase | — | was 106 GB | Fixed: the worker carries the bytes |

Ordinary use of everything migrated is ~6 GB/month. Crawlers are the risk, not ordinary use.

**Rules for every phase:**
1. **Egress check before cutover:** average response size × the worst plausible request rate
   (a crawler, not today's average). A function whose responses are large or crawlable needs an
   edge cache in the worker, a hand-off of the bytes to the worker (as `fs` does), or rate
   limiting before it goes live.
2. **Never stream files through a function.** Files go from S3 to the client via the worker, and
   from the client to S3 directly (STS). Functions only return small JSON, XML or redirects.
3. **Answer CORS preflights in the worker**, not in the function: they are ~9k requests/day for
   `stats` alone, and each one is a billed invocation.
4. **Watch invocations, not just egress.** With everything migrated we'd run ~1.05M
   invocations/month (`stats` 742k, `books` 148k, `fs` 108k, `status` 39k), about half the
   Pro allowance. Direct calls to a function's Supabase URL are invocations even when they get 401.
5. **Supabase log drains** (a possible follow-up for monitoring) are billed per drain and for the
   data they ship; check the price and filter the drain before enabling one.
6. After each cutover, compare the Supabase usage page's daily egress and invocations with the
   numbers above for a week.

---

## 5. Cutover runbook (the order of operations from here)

All code is implemented (phases 1–5, 7, 8, the worker, and the spec). What remains is
operational, in this order:

1. **Merge the branch stack** bottom-up into `develop` (`api-spec` → `phase2-subscriptions` →
   `phase3-contentful-to-crowdin` → `phase4-opds` → `phase5-stats` → `phase7-book-cleanup` →
   `phase8-books`; `phase1-social` is already on `develop`). Each merge auto-deploys functions
   **and migrations** to the staging project. Before the first merge, provision the secrets
   checklist (§4) on the staging Supabase project and the GitHub repo secrets (`BLOOM_CRON_SECRET`,
   `BLOOM_SUPABASE_{STAGING,PRODUCTION}_DB_PASSWORD`) — the contentfulToCrowdin cron activates on
   merge and will report failures until its secrets exist.
2. **Ops deploys the staging worker** (Stage 1 of [`cloudflare/README.md`](cloudflare/README.md)).
3. **Verify on `staging-api.bloomlibrary.org`**: every function's smoke tests; the OPDS
   byte-diff against Azure output (`lang`/`tag`/`epub`/`src` matrix); a real Bloom Desktop
   upload (upload-start → S3 sync → upload-finish → status polling); `stats` against the
   analytics DB (confirms the firewall accepts Supabase egress); safe-mode `bookCleanup` runs
   compared against what the Azure timer deletes.
4. **Ops deploys the production worker** (Stage 2). Production's `SUPABASE_FUNCTIONS` in
   `cloudflare/wrangler.toml` starts with just `fs` and is extended one function at a time as
   each passes staging verification; each extension is an instant-rollback one-line change.
   `social` needs no special ordering (see Phase 1), but it also needs a route on its own host ("Moving `social`" in `cloudflare/README.md`).
5. **Timers**: uncomment the bookCleanup workflow schedule only after step 3's safe-mode
   comparison and after disabling the Azure timer (never both live). Disable the Azure
   contentfulToCrowdin timer once the GitHub cron has succeeded a few days in a row.
6. **Phase 6** (materialized views): ✅ done (2026-07-22) — pg_cron job + the
   `common.mv_refresh_status()` SECURITY DEFINER function + the freshness watchdog are live and the
   Azure `dailyTimer` is disabled (see Phase 6 above). No `refresh_log` table was needed — the
   watchdog reads pg_cron's own run history through that function.
7. **Provision production secrets** (including `OPDS_PAGE_SIZE=100000`, whose logged value
   Phase 4's cutover steps check) and repeat the per-function worker extension on
   `api.bloomlibrary.org` (step 4's list).
8. **Decommission** Azure per the checklist above.

Note on tests: the suite includes live tests ported from Azure (Google Sheet lookups, prod-Parse
OPDS queries, S3 bucket round-trips, the end-to-end bookCleanup scenario). They skip themselves
unless their credentials are present in the environment — same env-var names as the functions
(see `.env.example`) — so a bare `pnpm test:ci` run only exercises what its secrets allow.

---

## Appendix A — Cloudflare routing rules

Confirmed from the Cloudflare dashboard + live traffic. Updated 2026-07-10, when the Workers
replaced the 302 Redirect Rules (Phase 0.5).

| Hostname / path | Mechanism | Destination | Notes |
| --- | --- | --- | --- |
| `api.bloomlibrary.org/v1/*` | Worker `bloom-api-router` — server-side **proxy** | the functions in production's `SUPABASE_FUNCTIONS` (`fs`, `social`) → `sekpsuviwfhzzznzrdgx.supabase.co` (prod Supabase); everything else falls through to the zone origin (Azure) | each worker's list is in [`cloudflare/wrangler.toml`](cloudflare/wrangler.toml); path rewritten `/v1/<fn>` → `/functions/v1/<fn>` in [`cloudflare/worker.js`](cloudflare/worker.js); for `fs` the worker follows the function's 302 and streams the file from S3 itself |
| `staging-api.bloomlibrary.org/v1/*` | Worker `bloom-api-router-staging` — **proxy** | the functions in staging's `SUPABASE_FUNCTIONS` (`fs`, `social`, `subscriptionInfo`, `opds`) → `mwatyhkxsprxgnkcbalq.supabase.co` (staging Supabase); everything else → Azure via `ORIGIN_HOST` | same script as production |
| `/v1/gateway/*` on both hosts above | answered by the Worker itself | the provider each service module names (Pixabay so far), with a key the worker holds | never reaches Supabase or Azure; see "The gateway" in `cloudflare/README.md` |
| *(disabled)* Redirect Rules `supabase edge functions` / `... - staging` | **302** on `/v1/fs/*` | prod / staging Supabase | disabled 2026-07-10; kept in the dashboard for instant rollback |
| `api.bloomlibrary.org/*` (rest) | proxied DNS record | `bloom-functions.azurewebsites.net` (Azure Functions app) | Azure `Request-Context` header visible in responses; the Worker's fall-through relies on this record |
| `social.bloomlibrary.org/v1/social*` | Worker route on `bloom-api-router` (since 2026-12-02) | prod Supabase `social` | the worker forwards the public URL so `og:url` keeps this host (see "Moving `social`" in `cloudflare/README.md`) |
| `social.bloomlibrary.org/*` (rest) | proxied DNS record | Azure | |
