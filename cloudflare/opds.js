/**
 * /v1/opds in the worker: the API key check, the per-account limit and the
 * shared feed cache in front of the opds function (BL-17460).
 *
 * Key check. OPDS keys are "<username>:<apiAccount objectId>", the same keys
 * Azure accepts; a client sends one as ?key= or as HTTP Basic credentials
 * (user name and password, which decode to the same "<username>:<id>"). The
 * worker looks the key up in Parse as the opds function does (see
 * supabase/functions/opds/apiAccount.ts), so Parse stays the only list of
 * keys, and keeps each answer, valid or not, in KV for KEY_CACHE_SECONDS: a
 * deleted key stops working within that time. A request without a valid key
 * gets the status and text the function gives for that key.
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
 * response is made from it as it streams (personalizeStream). Only 200s are cached, and only
 * after the key check and the limit have passed.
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

import { sha256Hex } from "./sha256.js";

// The KV namespace that holds key answers, and the rate-limit binding
// (wrangler.toml). A deploy without either is broken, so we throw.
const KEY_CACHE_BINDING = "OPDS_KEYS";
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

// The Parse servers that `src=` can name, as in BloomParseServer.ts, and the
// worker secrets holding each one's application id. An absent or empty src
// means production.
const PARSE_SERVERS = {
  "unit-test": {
    url: "https://bloom-parse-server-unittest.azurewebsites.net/parse",
    appIdSecret: "BLOOM_PARSE_APP_ID_UNIT_TEST",
  },
  dev: {
    url: "https://dev-server.bloomlibrary.org/parse",
    appIdSecret: "BLOOM_PARSE_APP_ID_DEV",
  },
  prod: {
    url: "https://server.bloomlibrary.org/parse",
    appIdSecret: "BLOOM_PARSE_APP_ID_PROD",
  },
};
const DEFAULT_SRC = "prod";

// The texts the opds function answers with (apiAccount.ts and params.ts).
const MISSING_KEY_TEXT =
  "Please include your API key. Example: https://api.bloomlibrary.org/v1/catalog?key=pat@example.com:1a2b3d4. For key information, please write to admin@bloomlibrary.org";
// Sent with the 401, so that a reader app that waits to be challenged asks
// for the key as a username and password.
const BASIC_CHALLENGE = 'Basic realm="Bloom Library OPDS", charset="UTF-8"';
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

// The key a request carries: ?key= if it has one, otherwise the user name and
// password of an HTTP Basic Authorization header joined with ":" (which is
// how Basic encodes them). Returns { key, from: "query" | "basic" }, or null
// when there is neither. A Basic header that isn't valid base64 is ignored.
function readKey(request, url) {
  const queryKey = url.searchParams.get("key");
  if (queryKey !== null && queryKey.trim() !== "") {
    return { key: queryKey, from: "query" };
  }
  const auth = request.headers.get("authorization") ?? "";
  const basic = /^basic\s+(\S+)\s*$/i.exec(auth);
  if (basic) {
    try {
      const bytes = Uint8Array.from(atob(basic[1]), (c) => c.charCodeAt(0));
      const key = new TextDecoder().decode(bytes);
      if (key.trim() !== "" && key !== ":") {
        return { key, from: "basic" };
      }
    } catch {
      // not base64: as if there were no header
    }
  }
  return null;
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

function parseAppId(env, src) {
  const secret = PARSE_SERVERS[src].appIdSecret;
  const appId = env[secret];
  if (!appId) throw new Error(`the worker secret ${secret} is not set`);
  return appId;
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
  const response = await fetch(`${PARSE_SERVERS[src].url}/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Parse-Application-Id": parseAppId(env, src),
    },
    body: JSON.stringify({ username: "catalog-service", password }),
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
  const url = new URL(`${PARSE_SERVERS[src].url}/classes/apiAccount`);
  url.searchParams.set("include", "user");
  url.searchParams.set("where", JSON.stringify({ objectId: { $eq: objectId } }));
  return await fetch(url.toString(), {
    headers: {
      "X-Parse-Application-Id": parseAppId(env, src),
      "X-Parse-Session-Token": sessionTokens.get(src),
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
  if (!account.user?.objectId) {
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
// { account, queryKey } when the key is valid, where account is the answer
// askParse gave and queryKey the key when it came as ?key= (else null), or
// { response } to send instead of the feed.
async function checkKey(request, url, env, ctx) {
  // The function refuses bad parameters before it looks at the key.
  const src = readSrc(url);
  if (src === null) {
    return { response: textResponse(BAD_SRC_TEXT, 400) };
  }
  const page = url.searchParams.get("page");
  if (page !== null && !isValidPage(page)) {
    return { response: textResponse(BAD_PAGE_TEXT, 400) };
  }
  const found = readKey(request, url);
  if (!found) {
    return {
      response: textResponse(MISSING_KEY_TEXT, 401, {
        "WWW-Authenticate": BASIC_CHALLENGE,
      }),
    };
  }
  const parts = splitKey(found.key);
  if (!parts) {
    return { response: textResponse(MALFORMED_KEY_TEXT, 403) };
  }

  const kv = env[KEY_CACHE_BINDING];
  if (!kv) {
    throw new Error(`The ${KEY_CACHE_BINDING} KV binding is missing (wrangler.toml)`);
  }
  const cacheKey = `key:${await sha256Hex(`${src}\n${found.key}`)}`;
  let answer = null;
  try {
    const cached = await kv.get(cacheKey);
    answer = cached ? JSON.parse(cached) : null;
  } catch (err) {
    console.error(`OPDS key cache read failed: ${err.message}`);
  }
  if (!answer) {
    try {
      answer = await askParse(env, src, parts);
    } catch (err) {
      console.error(
        `OPDS key check for ${keyHint(found.key)} on ${src} failed: ${err.message}`
      );
      return { response: textResponse(PARSE_FAILED_TEXT, 503) };
    }
    ctx.waitUntil(
      kv
        .put(cacheKey, JSON.stringify(answer), {
          expirationTtl: KEY_CACHE_SECONDS,
        })
        .catch((err) =>
          console.error(`OPDS key cache write failed: ${err.message}`)
        )
    );
  }
  if (!answer.accountId) {
    const text = REFUSAL_TEXTS[answer.reason](parts.objectId);
    return { response: textResponse(text, 403) };
  }
  return {
    account: answer,
    queryKey: found.from === "query" ? found.key : null,
  };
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
const NONCE_LENGTH = 16;
const NONCE_PATTERN = new RegExp(`^[0-9a-f]{${NONCE_LENGTH}}$`);
const placeholderPattern = (nonce) =>
  new RegExp(`\\{([?&])(ACCOUNT|REF):${nonce}\\}`, "g");
// The longest of them, "{&ACCOUNT:<nonce>}".
const LONGEST_PLACEHOLDER = "{&ACCOUNT:}".length + NONCE_LENGTH;

// The placeholder nonce of a page the function wrote, or null when there is
// nothing to fill in: an error page, or a page from a function that predates
// the worker's cache (the anonymous page, with nothing of any account in it).
function pageNonce(response) {
  if (response.status !== 200) return null;
  const nonce = response.headers.get(NONCE_HEADER) ?? "";
  return NONCE_PATTERN.test(nonce) ? nonce : null;
}

// What fills each placeholder in one account's copy of a page: the
// account's parameters, or nothing when it has none. ACCOUNT (navigation
// links) is the key, when the client sent it as ?key= (a client using Basic
// credentials keeps sending those), and the referrer tag; REF (book links)
// is the referrer tag. Values are URL-encoded, which also makes them safe in
// an XML attribute. Every per-account change to a page belongs here.
// `account` is { key: string | null, referrerTag: string | null }.
function placeholderFiller({ key, referrerTag }) {
  const ref = referrerTag === null ? [] : [`ref=${encodeURIComponent(referrerTag)}`];
  const params = {
    ACCOUNT: [...(key === null ? [] : [`key=${encodeURIComponent(key)}`]), ...ref],
    REF: ref,
  };
  const fills = {};
  for (const [name, list] of Object.entries(params)) {
    const joined = list.join("&amp;");
    fills[`?${name}`] = joined && `?${joined}`;
    fills[`&${name}`] = joined && `&amp;${joined}`;
  }
  return (_, start, name) => fills[start + name];
}

// `body` (a stream of the page's UTF-8 bytes, whose placeholders carry
// `nonce`) made into one account's copy as it streams: each placeholder
// filled by placeholderFiller. A production
// page can hold a whole language (OPDS_PAGE_SIZE 100000), too big to hold in
// a worker's memory several times over. Text that might be the start of a
// placeholder split between chunks waits for the next chunk.
export function personalizeStream(body, nonce, account) {
  const placeholders = placeholderPattern(nonce);
  const fill = placeholderFiller(account);
  let carry = "";
  const transform = new TransformStream({
    transform(chunk, controller) {
      const text = carry + chunk;
      let cut = text.length;
      const open = text.lastIndexOf("{");
      if (
        open >= 0 &&
        open > text.length - LONGEST_PLACEHOLDER &&
        text.indexOf("}", open) === -1
      ) {
        cut = open;
      }
      carry = text.slice(cut);
      controller.enqueue(text.slice(0, cut).replace(placeholders, fill));
    },
    flush(controller) {
      if (carry) controller.enqueue(carry.replace(placeholders, fill));
    },
  });
  return body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(transform)
    .pipeThrough(new TextEncoderStream());
}

// ---------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------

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

// Handles one /v1/opds request. `publicUrl` is the URL the client used.
// `forward(search, headers)` sends the request on to the opds function with
// that query string (also in the public URL it passes the function, which
// writes the feed's links from it) and these extra headers.
export async function handleOpds(request, env, ctx, publicUrl, forward) {
  const checked = await checkKey(request, new URL(publicUrl), env, ctx);
  if (checked.response) return checked.response;
  const { account, queryKey } = checked;

  const limited = await overLimit(env, account.accountId);
  if (limited) return limited;

  const embargoDays =
    account.embargoDays === null ? "default" : String(account.embargoDays);
  const search = feedSearch(publicUrl);
  const askFunction = () =>
    forward(search, {
      "X-Bloom-Opds-Embargo-Days": embargoDays,
      // The key's own Basic credentials stay here.
      Authorization: null,
    });

  // The page streams through, never held whole: from the cache, or from the
  // function by way of the cache (filling it first, so a slow client can't
  // make the worker hold the part the cache has taken and it hasn't).
  let page;
  let cacheState = "none";
  if (request.method === "GET") {
    const cache = await caches.open(FEED_CACHE_NAME);
    const cacheKey = new URL(publicUrl);
    cacheKey.search = search;
    cacheKey.searchParams.set("embargo-days", embargoDays);
    page = await cache.match(cacheKey.toString());
    cacheState = page ? "hit" : "miss";
    if (!page) {
      const fnResponse = await askFunction();
      // Errors (a failed Parse query, say) go out as the function wrote
      // them; they hold nothing of the account and are never cached.
      if (fnResponse.status !== 200) return fnResponse;
      const nonce = pageNonce(fnResponse);
      if (!nonce) {
        console.error("OPDS function sent no placeholder nonce; page not cached");
        return fnResponse;
      }
      const headers = {
        "Cache-Control": `public, max-age=${FEED_CACHE_SECONDS}`,
        [NONCE_HEADER]: nonce,
      };
      const type = fnResponse.headers.get("content-type");
      if (type) headers["Content-Type"] = type;
      try {
        await cache.put(
          cacheKey.toString(),
          new Response(fnResponse.body, { headers })
        );
        page = await cache.match(cacheKey.toString());
      } catch (err) {
        console.error(`OPDS feed cache write failed: ${err.message}`);
      }
    }
  }
  // Not a GET, or the cache didn't keep the page: straight from the function.
  page ??= await askFunction();
  const nonce = pageNonce(page);
  if (!nonce) return page;

  const headers = {
    // This copy carries the account's key and referrer tag.
    "Cache-Control": "private, no-cache",
    "X-Bloom-Opds-Cache": cacheState,
  };
  const type = page.headers.get("content-type");
  if (type) headers["Content-Type"] = type;
  const body =
    request.method === "HEAD" || !page.body
      ? null
      : personalizeStream(page.body, nonce, {
          key: queryKey,
          referrerTag: account.referrerTag,
        });
  return new Response(body, { status: 200, headers });
}
