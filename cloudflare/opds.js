/**
 * /v1/opds in the worker: the API key check, the per-account limit and the
 * shared feed cache in front of the opds function (BL-17460).
 *
 * Key check. OPDS keys are "<username>:<apiAccount objectId>", the same keys
 * Azure accepted; a client sends one as ?key=, and only there (an
 * Authorization header is ignored). The worker looks the key up in Parse as
 * the opds function does (see supabase/functions/opds/apiAccount.ts), so Parse
 * stays the only list of keys, and keeps each answer, valid or not, in KV for
 * KEY_CACHE_SECONDS: a deleted key stops working within that time. A request
 * without a valid key gets the status and text the function gives for that key.
 *
 * Account id. Everything after the key check names the account by its
 * accountId: the Parse environment plus the objectId of the user who owns the
 * apiAccount. The apiAccount's own objectId is the secret half of the key, so
 * it is never used as an id. A later phase replaces keys with sign-in tokens;
 * only checkKey has to change then.
 *
 * Limit. Each account may fetch RATE_LIMIT_PER_MINUTE feed pages a minute,
 * counted by the OPDS_RATE_LIMITER binding (wrangler.toml) under the account
 * id; over that it gets a 429 with a Retry-After. The zone's per-IP rules
 * stay in front of all of this.
 *
 * Feed cache. A page from the function holds nothing of any one account: the
 * worker asks for it without the key or ref and with the account's embargo
 * days, and the function writes placeholders where the account's key and
 * referrer tag go (supabase/functions/opds/placeholders.ts). So one copy of
 * each page serves every account with the same embargo: it is cached for
 * FEED_CACHE_SECONDS under the page's URL (only the catalog's own
 * parameters, never the key) plus the embargo days, and each account's
 * response is made from it as it streams (personalizeStream). Only 200s are
 * cached, and only after the key check and the limit have passed.
 *
 * The cache is the Workers Cache API, not KV: a page can be megabytes (the
 * production page size is 100000 books), the Cache API costs nothing per
 * write and expires entries by their Cache-Control, and a copy per Cloudflare
 * data center is enough to keep crawlers off Supabase. KV would bill every
 * write and replicate pages worldwide that are mostly read in one place.
 *
 * A key is never logged, and never stored: KV holds answers under a SHA-256
 * hash of the key.
 */

import { readKv, sha256Hex, writeKvLater } from "./kv.js";
import { PARSE_SERVERS, parseFetch } from "./parse.js";

// The KV namespace that holds key answers, under KEY_CACHE_PREFIX since it is
// also the gateway's (its searches, logins and blocked users), and the
// rate-limit binding (wrangler.toml). A deploy without either is broken, so we
// throw.
const KEY_CACHE_BINDING = "GATEWAY_CACHE";
const KEY_CACHE_PREFIX = "opds-key:";
const RATE_LIMIT_BINDING = "OPDS_RATE_LIMITER";

// How long an answer about a key stays in KV. KV's shortest TTL is 60.
export const KEY_CACHE_SECONDS = 300;

// How long one copy of a feed page serves every account.
export const FEED_CACHE_SECONDS = 3600;
// The Cache API cache that holds feed pages, apart from the zone's own.
export const FEED_CACHE_NAME = "opds-feed";

// The limit the OPDS_RATE_LIMITER binding enforces each period (wrangler.toml
// sets both); here only for the 429's text and Retry-After.
export const RATE_LIMIT_PER_MINUTE = 30;
const RATE_LIMIT_PERIOD_SECONDS = 60;

// `src=` names a Parse server (PARSE_SERVERS in parse.js); an absent or empty
// src means production. The function also takes src=unit-test, but that
// server's application id is a secret the worker does not hold, so through
// the worker it gets BAD_SRC_TEXT.
const DEFAULT_SRC = "prod";

// The texts the opds function answers with (apiAccount.ts and params.ts).
const MISSING_KEY_TEXT =
  "Please include your API key. Example: https://api.bloomlibrary.org/v1/catalog?key=pat@example.com:1a2b3d4. For key information, please write to admin@bloomlibrary.org";
const MALFORMED_KEY_TEXT = "Keys are of the form pat@example.com:1a2b3d4";
const REFUSAL_TEXTS = {
  notFound: (objectId) => `Did not find apiAccount for '${objectId}'.`,
  wrongUser: () =>
    "Found the apiAccount, but the userName of the associated user did not match the key username.",
};
const PARSE_FAILED_TEXT =
  "Our apologies: we had an internal problem validating your api key. If this problem persists, please write to admin@bloomlibrary.org.";
const BAD_SRC_TEXT = `src must be one of ${Object.keys(PARSE_SERVERS).join(", ")}`;
const BAD_PAGE_TEXT = "page must be a whole number from 1 up (the first page is 1)";

function textResponse(body, status, extraHeaders) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...extraHeaders },
  });
}

// The last 4 characters of a key, the most of it that may be logged.
function keyHint(key) {
  return `…${key.slice(-4)}`;
}

// A key's two parts, as the function reads them: the user name before the
// first ":" and the apiAccount's objectId after the last. Null for a key
// without a ":".
function splitKey(key) {
  const parts = key.split(":");
  if (parts.length < 2) return null;
  return { username: parts[0], objectId: parts[parts.length - 1] };
}

// The Parse environment a request names with src=, as the function reads it,
// or null for one it doesn't know.
function readSrc(url) {
  const src = (url.searchParams.get("src") ?? "").toLowerCase();
  if (src === "") return DEFAULT_SRC;
  return Object.hasOwn(PARSE_SERVERS, src) ? src : null;
}

// Whether a page= value is one the function accepts (parsePageParam in
// params.ts): a whole number from 1 up.
function isValidPage(value) {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return false;
  const page = Number(text);
  return Number.isSafeInteger(page) && page >= 1;
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

// A catalog-service session token per Parse environment, kept for the life of
// the isolate so that a run of unknown keys does not log in to Parse (and
// leave a new Parse session) on every request.
const sessionTokens = new Map();

// Test hook: forget the session tokens.
export function forgetParseSessions() {
  sessionTokens.clear();
}

// Logs in as "catalog-service", the Parse user whose role may read the
// apiAccount and user tables, as BloomParseServer.loginAsCatalogService does.
async function loginAsCatalogService(env, src) {
  const password = env.BLOOM_PARSE_CATALOG_SERVICE_PASSWORD;
  if (!password) {
    throw new Error(
      "the worker secret BLOOM_PARSE_CATALOG_SERVICE_PASSWORD is not set"
    );
  }
  const response = await parseFetch(src, "login", {
    body: { username: "catalog-service", password },
  });
  if (!response.ok) {
    throw new Error(`Parse login failed: status ${response.status}`);
  }
  const { sessionToken } = await response.json();
  if (!sessionToken) throw new Error("Parse login gave no session token");
  return sessionToken;
}

// Asks Parse for the apiAccount `objectId` with the session token kept for
// `src`, logging in first when there is none.
async function queryApiAccount(env, src, objectId) {
  if (!sessionTokens.has(src)) {
    sessionTokens.set(src, await loginAsCatalogService(env, src));
  }
  return await parseFetch(src, "classes/apiAccount", {
    sessionToken: sessionTokens.get(src),
    query: {
      include: "user",
      where: JSON.stringify({ objectId: { $eq: objectId } }),
    },
  });
}

// The apiAccount whose objectId is `objectId` (with its user), or null when
// there is none. Throws when Parse can't be asked. A session token that Parse
// refuses (it may have expired) is replaced, once.
async function getApiAccount(env, src, objectId) {
  let response = await queryApiAccount(env, src, objectId);
  if ([400, 401, 403].includes(response.status)) {
    sessionTokens.delete(src);
    response = await queryApiAccount(env, src, objectId);
  }
  if (!response.ok) {
    sessionTokens.delete(src);
    throw new Error(`Parse apiAccount query failed: status ${response.status}`);
  }
  const data = await response.json();
  return data?.results?.length === 1 ? data.results[0] : null;
}

// ---------------------------------------------------------------------------
// The key check
// ---------------------------------------------------------------------------

// Asks Parse about a key (its splitKey parts), as the function's
// getApiAccount does. Returns the answer to keep in KV: { accountId,
// embargoDays, referrerTag } for a valid key, or { reason } (a key of
// REFUSAL_TEXTS) for an invalid one. The answer never holds the key or any
// part of it. Throws when Parse can't be asked; that is not an answer about
// the key.
async function askParse(env, src, { username, objectId }) {
  const account = await getApiAccount(env, src, objectId);
  if (!account) {
    return { reason: "notFound" };
  }
  if (account.user?.username !== username) {
    return { reason: "wrongUser" };
  }
  if (!account.user.objectId) {
    throw new Error("Parse gave an apiAccount without its user's objectId");
  }
  const { embargoDays, referrerTag } = account;
  return {
    accountId: `${src}:${account.user.objectId}`,
    // The account's own embargo, or null for the function's default.
    embargoDays:
      Number.isSafeInteger(embargoDays) && embargoDays >= 0 ? embargoDays : null,
    referrerTag: typeof referrerTag === "string" && referrerTag ? referrerTag : null,
  };
}

// Checks the parameters and the key of a request to `url`. Returns
// { account, key } when the key is valid, where account is the answer askParse
// gave, or { response } to send instead of the feed.
async function checkKey(url, env, ctx) {
  // The function refuses bad parameters before it looks at the key.
  const src = readSrc(url);
  if (src === null) {
    return { response: textResponse(BAD_SRC_TEXT, 400) };
  }
  const page = url.searchParams.get("page");
  if (page !== null && !isValidPage(page)) {
    return { response: textResponse(BAD_PAGE_TEXT, 400) };
  }
  const key = url.searchParams.get("key") ?? "";
  if (key.trim() === "") {
    return { response: textResponse(MISSING_KEY_TEXT, 401) };
  }
  const parts = splitKey(key);
  if (!parts) {
    return { response: textResponse(MALFORMED_KEY_TEXT, 403) };
  }

  const kv = env[KEY_CACHE_BINDING];
  if (!kv) {
    throw new Error(`The ${KEY_CACHE_BINDING} KV binding is missing (wrangler.toml)`);
  }
  const cacheKey = KEY_CACHE_PREFIX + (await sha256Hex(`${src}\n${key}`));
  const cached = await readKv(kv, cacheKey);
  let answer = typeof cached === "string" ? JSON.parse(cached) : null;
  if (!answer) {
    try {
      answer = await askParse(env, src, parts);
    } catch (err) {
      console.error(
        `OPDS key check for ${keyHint(key)} on ${src} failed: ${err.message}`
      );
      return { response: textResponse(PARSE_FAILED_TEXT, 503) };
    }
    writeKvLater(kv, ctx, cacheKey, JSON.stringify(answer), KEY_CACHE_SECONDS);
  }
  if (!answer.accountId) {
    const text = REFUSAL_TEXTS[answer.reason](parts.objectId);
    return { response: textResponse(text, 403) };
  }
  return { account: answer, key };
}

// ---------------------------------------------------------------------------
// The limit
// ---------------------------------------------------------------------------

// Counts one feed page against `accountId`. Returns a 429 response when the
// account is over its limit, otherwise null.
async function overLimit(env, accountId) {
  const limiter = env[RATE_LIMIT_BINDING];
  if (!limiter) {
    throw new Error(`The ${RATE_LIMIT_BINDING} binding is missing (wrangler.toml)`);
  }
  const { success } = await limiter.limit({ key: accountId });
  if (success) return null;
  return textResponse(
    `Too many requests: an account may fetch ${RATE_LIMIT_PER_MINUTE} feed pages a minute. Please wait and try again.`,
    429,
    { "Retry-After": String(RATE_LIMIT_PERIOD_SECONDS) }
  );
}

// ---------------------------------------------------------------------------
// One account's page
// ---------------------------------------------------------------------------

// The placeholders the function writes (supabase/functions/opds/
// placeholders.ts): "{" + "?" (starts a query string) or "&" (adds to one) +
// the name + ":" + the page's nonce + "}". The nonce, 16 hex digits new for
// each page, comes in NONCE_HEADER; only placeholders with it are filled, so
// text in a book can never pass for one.
const NONCE_HEADER = "x-bloom-opds-placeholder-nonce";
const NONCE_PATTERN = /^[0-9a-f]{16}$/;

// The placeholder nonce of a page the function wrote, or null when there is
// nothing to fill in: an error page, or a page from a function that predates
// the worker's cache (the anonymous page, with nothing of any account in it).
function pageNonce(response) {
  if (response.status !== 200) return null;
  const nonce = response.headers.get(NONCE_HEADER) ?? "";
  return NONCE_PATTERN.test(nonce) ? nonce : null;
}

// The placeholders of a page with `nonce`, each with what fills it in one
// account's copy, as UTF-8 bytes. ACCOUNT (navigation links) is the key and the
// referrer tag; REF (book links) is the referrer tag. An account without a
// referrer tag has nothing in its place. Values are URL-encoded, which also
// makes them safe in an XML attribute. Every per-account change to a page
// belongs here. `account` is { key: string, referrerTag: string | null }.
function placeholderFills({ key, referrerTag }, nonce) {
  const ref = referrerTag === null ? [] : [`ref=${encodeURIComponent(referrerTag)}`];
  const params = {
    ACCOUNT: [`key=${encodeURIComponent(key)}`, ...ref],
    REF: ref,
  };
  const encoder = new TextEncoder();
  const fills = [];
  for (const [name, list] of Object.entries(params)) {
    const joined = list.join("&amp;");
    for (const [start, startInXml] of [["?", "?"], ["&", "&amp;"]]) {
      fills.push({
        placeholder: encoder.encode(`{${start}${name}:${nonce}}`),
        fill: encoder.encode(joined && startInXml + joined),
      });
    }
  }
  return fills;
}

// Whether `bytes` holds `wanted` at `at`, or the part of it that fits before
// `bytes` ends.
function matchesAt(bytes, at, wanted) {
  const length = Math.min(wanted.length, bytes.length - at);
  for (let i = 0; i < length; i++) {
    if (bytes[at + i] !== wanted[i]) return false;
  }
  return true;
}

// `parts` (byte arrays) as one.
function joinBytes(parts) {
  const joined = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

const OPEN_BRACE = "{".charCodeAt(0);

// `body` (a stream of the page's UTF-8 bytes, whose placeholders carry
// `nonce`) made into one account's copy as it streams: each placeholder
// filled as placeholderFills says. A production page can hold a whole language
// (OPDS_PAGE_SIZE 100000, about 25 MB for English), and a worker has 128 MB
// for all the requests it is answering, so the page is never held whole and
// its bytes are never made into strings, which would take several times the
// memory and CPU. Bytes that might start a placeholder split between chunks
// wait for the next chunk.
export function personalizeStream(body, nonce, account) {
  const fills = placeholderFills(account, nonce);
  let carry = new Uint8Array(0);
  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        const bytes = carry.length ? joinBytes([carry, chunk]) : chunk;
        const parts = [];
        let done = 0; // where the bytes that are not in `parts` yet start
        let end = bytes.length; // where the bytes that have to wait start
        let at = bytes.indexOf(OPEN_BRACE);
        while (at !== -1) {
          const found = fills.find((f) => matchesAt(bytes, at, f.placeholder));
          let next = at + 1;
          if (found) {
            next = at + found.placeholder.length;
            if (next > bytes.length) {
              end = at;
              break;
            }
            parts.push(bytes.subarray(done, at), found.fill);
            done = next;
          }
          at = bytes.indexOf(OPEN_BRACE, next);
        }
        parts.push(bytes.subarray(done, end));
        carry = bytes.slice(end);
        const filled = joinBytes(parts);
        if (filled.length) controller.enqueue(filled);
      },
      flush(controller) {
        if (carry.length) controller.enqueue(carry);
      },
    })
  );
}

// ---------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------

// The path under which the worker handles opds, however the client spelled it.
export const OPDS_PATH = "/v1/opds";

// Whether `pathname` is one that Azure would take for /v1/opds (or a path
// under it). Azure ignores case, decodes %XX once, takes "\" for "/", merges
// repeated slashes and then resolves "..". A spelling the worker missed would
// go to Azure, whose own opds function answers without a key whenever it is
// enabled (for a rollback, say).
export function isOpdsPath(pathname) {
  const path = pathname
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\\/]+/g, "/")
    // The URL parser below would drop or cut the path at some characters.
    .replace(/[^\w./-]/g, encodeURIComponent);
  const resolved = new URL(`https://azure.invalid${path}`).pathname;
  return /^\/v1\/opds(\/|$)/i.test(resolved);
}

// The query parameters the catalog reads (supabase/functions/opds/params.ts),
// except key and ref, which belong to the account. Only these go to the
// function and into the cache key, in this order, so the same page always
// has the same URL and other parameters can't split the cache.
const FEED_PARAMS = [
  "lang",
  "tag",
  "src",
  "epub",
  "organizeby",
  "minimalnavlinks",
  "page",
];

// The query string of `url` with only the catalog's own parameters.
export function feedSearch(url) {
  const original = new URL(url).searchParams;
  const kept = new URLSearchParams();
  for (const name of FEED_PARAMS) {
    const value = original.get(name);
    if (value !== null) kept.set(name, value);
  }
  const search = kept.toString();
  return search ? `?${search}` : "";
}

// The shared copy of the page at `pageUrl` (with only the catalog's own
// parameters) for accounts with `embargoDays`: { page, cacheState }, where
// cacheState is what the X-Bloom-Opds-Cache header says. `askFunction` gets the
// page from the function. A page that nothing may be cached of (an error, say)
// comes back as the function sent it.
//
// A page goes from the function into the cache and comes back out of it, never
// held whole: were it sent to the client while the cache takes it, a slow
// client would make the worker hold the part that only the cache has taken.
async function sharedPage(pageUrl, embargoDays, askFunction) {
  const cache = await caches.open(FEED_CACHE_NAME);
  const keyUrl = new URL(pageUrl);
  keyUrl.searchParams.set("embargo-days", embargoDays);
  const cacheKey = keyUrl.toString();

  const cached = await cache.match(cacheKey);
  if (cached) return { page: cached, cacheState: "hit" };

  const page = await askFunction();
  const nonce = pageNonce(page);
  if (!nonce) {
    if (page.status === 200) {
      console.error("OPDS function sent no placeholder nonce; page not cached");
    }
    return { page, cacheState: "miss" };
  }
  // No content type: the worker sets a feed's (asOpdsFeed in worker.js).
  const headers = {
    "Cache-Control": `public, max-age=${FEED_CACHE_SECONDS}`,
    [NONCE_HEADER]: nonce,
  };
  let kept;
  try {
    await cache.put(cacheKey, new Response(page.body, { headers }));
    kept = await cache.match(cacheKey);
  } catch (err) {
    console.error(`OPDS feed cache write failed: ${err.message}`);
  }
  // When the cache didn't keep the page, its body is used up: ask again.
  return { page: kept ?? (await askFunction()), cacheState: "miss" };
}

// Handles one /v1/opds request. `publicUrl` is the URL the client used.
// `forward(search, headers)` sends the request on to the opds function with
// that query string (also in the public URL it passes the function, which
// writes the feed's links from it) and these extra headers. The caller sets the
// content type of a feed (a 200).
export async function handleOpds(request, env, ctx, publicUrl, forward) {
  const checked = await checkKey(new URL(publicUrl), env, ctx);
  if (checked.response) return checked.response;
  const { account, key } = checked;

  const limited = await overLimit(env, account.accountId);
  if (limited) return limited;

  const embargoDays = String(account.embargoDays ?? "default");
  const search = feedSearch(publicUrl);
  const askFunction = () =>
    forward(search, {
      "X-Bloom-Opds-Embargo-Days": embargoDays,
      // The worker ignores this header, and a password that someone typed
      // into a reader app must not be passed on to Supabase.
      Authorization: null,
    });

  const pageUrl = new URL(publicUrl);
  pageUrl.search = search;
  const { page, cacheState } =
    request.method === "GET"
      ? await sharedPage(pageUrl, embargoDays, askFunction)
      : { page: await askFunction(), cacheState: "none" };
  // Without a nonce (an error, say), the page holds nothing of the account and
  // goes out as the function wrote it.
  const nonce = pageNonce(page);
  if (!nonce) return page;

  const body =
    request.method === "HEAD" || !page.body
      ? null
      : personalizeStream(page.body, nonce, {
          key,
          referrerTag: account.referrerTag,
        });
  return new Response(body, {
    status: 200,
    headers: {
      // This copy carries the account's key and referrer tag.
      "Cache-Control": "private, no-cache",
      "X-Bloom-Opds-Cache": cacheState,
    },
  });
}
