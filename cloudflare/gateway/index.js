/**
 * The gateway: /v1/gateway/{service} forwards Desktop's requests to a service
 * we hold a key for, so the key never ships in Desktop.
 *
 * Every request goes through the same pipeline (handleGateway); each service
 * only supplies a module of settings and small functions, in its own file:
 *
 *   name          the {service} in the URL
 *   upstreamUrl   the provider's endpoint; requests can only go to its origin
 *   key           where the key goes: { in: "query", name } or
 *                 { in: "header", name, prefix? }
 *   secretName    the worker secret holding the key
 *   cacheSeconds  how long a 200 stays in KV; 0 = not cached
 *   normalize(extraPath, query)
 *                 turns the caller's request into the provider's parameters:
 *                 returns { params } or { error, notFound? }
 *   buildRequest(module, params, key)   optional; see defaultBuildRequest
 *   retryAfter(response)                optional; the wait in seconds, or
 *                                       null to fall back on defaultRetryAfter
 *
 * A module only returns data and never calls the provider itself, so the
 * pipeline's rules hold for every service: no caller headers forwarded,
 * redirects never followed, provider errors and headers never relayed, the
 * key never in a response or a cache key.
 *
 * Responses: a 200 carries the provider's body unchanged. Errors are JSON
 * { code, retryAfterSeconds? }, which old Desktops depend on. Codes:
 *   busy         429; the provider is rate limiting us; retry after the wait
 *   badRequest   400 (also 405 for a method other than GET)
 *   unavailable  anything else (unknown service, provider failure, ...)
 */

import pixabay from "./pixabay.js";

// The registered services, by the name in the URL.
export const SERVICES = new Map([[pixabay.name, pixabay]]);

// The KV namespace binding that caches provider responses (wrangler.toml).
const CACHE_BINDING = "GATEWAY_CACHE";

// The wait we report when a busy provider doesn't say how long, and the
// longest we ever report.
const DEFAULT_RETRY_AFTER_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 3600;

const CORS_HEADERS = { "Access-Control-Allow-Origin": "*" };

// How the gateway names itself to providers.
export const GATEWAY_USER_AGENT = "Bloom/1.0 (+https://bloomlibrary.org)";

// A response carrying `body` (a JSON string) with the gateway's headers.
function jsonResponse(body, status, extraHeaders) {
  return new Response(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

// An error in the gateway's own format, { code, retryAfterSeconds? }.
// JSON.stringify leaves retryAfterSeconds out when it is undefined.
function errorResponse(status, code, retryAfterSeconds) {
  const headers = retryAfterSeconds === undefined
    ? undefined
    : { "Retry-After": String(retryAfterSeconds) };
  return jsonResponse(
    JSON.stringify({ code, retryAfterSeconds }),
    status,
    headers
  );
}

// One log line per request: the service, whether the cache answered
// ("hit"), was asked and missed ("miss") or wasn't reached ("none"), the
// status we answered with and, for failures, why. Workers logs index it.
function logRequest(service, cache, status, reason) {
  console.log(JSON.stringify({ gateway: service, cache, status, reason }));
}

// The KV key for a request: a hash of the service and its normalized
// parameters (sorted, so their order doesn't matter). The provider key is
// never among the parameters, so it can't end up in KV.
export async function cacheKeyFor(service, params) {
  const canonical = JSON.stringify([
    service,
    Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical)
  );
  const hex = Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
  return `${service}:${hex}`;
}

// Reads a cached body, or null. A missing binding or a KV error is a miss:
// the provider can still answer.
async function readCache(env, cacheKey) {
  const kv = env[CACHE_BINDING];
  if (!kv) {
    return null;
  }
  try {
    return await kv.get(cacheKey);
  } catch (err) {
    console.error(`Gateway cache read failed: ${err.message}`);
    return null;
  }
}

// Stores a body in the background, after the response has gone. A failed
// write is logged and otherwise ignored.
function writeCache(env, ctx, cacheKey, body, seconds) {
  const kv = env[CACHE_BINDING];
  if (!kv) {
    return;
  }
  const write = (async () => {
    try {
      await kv.put(cacheKey, body, { expirationTtl: seconds });
    } catch (err) {
      console.error(`Gateway cache write failed: ${err.message}`);
    }
  })();
  ctx?.waitUntil?.(write);
}

// The provider request a module gets unless it brings its own: a GET to its
// upstreamUrl with the parameters in the query, the key placed as the module
// says, and only Accept and User-Agent headers. Providers' security layers may
// treat a request with no User-Agent as a bot (Pixabay asked us to send one).
// Returns { url, method?, headers?, body? }.
function defaultBuildRequest(module, params, key) {
  const url = new URL(module.upstreamUrl);
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  const headers = { Accept: "application/json", "User-Agent": GATEWAY_USER_AGENT };
  if (module.key.in === "query") {
    url.searchParams.set(module.key.name, key);
  } else {
    headers[module.key.name] = `${module.key.prefix ?? ""}${key}`;
  }
  return { url: url.toString(), method: "GET", headers };
}

// The wait a busy provider asks for, from the standard Retry-After header in
// seconds, or null when it doesn't say.
function defaultRetryAfter(response) {
  const seconds = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
  return Number.isFinite(seconds) ? seconds : null;
}

// Keeps a reported wait sensible: a whole number of seconds from 1 to the
// maximum, or the default when the provider didn't give one.
function clampRetryAfter(seconds) {
  if (seconds === null || !Number.isFinite(seconds)) {
    return DEFAULT_RETRY_AFTER_SECONDS;
  }
  return Math.min(Math.max(Math.ceil(seconds), 1), MAX_RETRY_AFTER_SECONDS);
}

// Handles /v1/gateway/{service}{extraPath}. `gatewayPath` is the part of the
// path after /v1/gateway ("/pixabay"). `services` is the registry, replaceable
// in tests.
export async function handleGateway(
  request,
  env,
  ctx,
  gatewayPath,
  services = SERVICES
) {
  // 1. Find the service's module.
  const match = /^\/([^/]+)(.*)$/.exec(gatewayPath);
  const module = match ? services.get(match[1]) : undefined;
  if (!module) {
    logRequest(match?.[1] ?? "", "none", 404, "unknown service");
    return errorResponse(404, "unavailable");
  }
  const service = module.name;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS_HEADERS,
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  if (request.method !== "GET") {
    logRequest(service, "none", 405, "method");
    return errorResponse(405, "badRequest");
  }

  // 2. Limits: the per-IP rule is a Cloudflare rate-limiting rule on the
  //    route, which runs before the worker.

  // 3. The module turns the request into the provider's parameters.
  const normalized = module.normalize(
    match[2],
    new URL(request.url).searchParams
  );
  if (normalized.error) {
    const status = normalized.notFound ? 404 : 400;
    logRequest(service, "none", status, normalized.error);
    return errorResponse(status, normalized.notFound ? "unavailable" : "badRequest");
  }
  const params = normalized.params;

  // 4. The cache.
  const caching = module.cacheSeconds > 0;
  const cacheKey = caching ? await cacheKeyFor(service, params) : null;
  if (caching) {
    const cached = await readCache(env, cacheKey);
    if (cached !== null) {
      logRequest(service, "hit", 200);
      return jsonResponse(cached, 200);
    }
  }
  const cache = caching ? "miss" : "none";

  // 5. The provider request, built from scratch.
  const key = env[module.secretName];
  if (!key) {
    logRequest(service, cache, 502, `${module.secretName} is not set`);
    return errorResponse(502, "unavailable");
  }
  const built = (module.buildRequest ?? defaultBuildRequest)(module, params, key);
  let upstreamUrl;
  try {
    upstreamUrl = new URL(built.url);
  } catch {
    upstreamUrl = null;
  }
  if (!upstreamUrl || upstreamUrl.origin !== new URL(module.upstreamUrl).origin) {
    logRequest(service, cache, 502, "request outside the upstream origin");
    return errorResponse(502, "unavailable");
  }

  let upstream;
  try {
    upstream = await fetch(upstreamUrl.toString(), {
      method: built.method ?? "GET",
      headers: built.headers ?? {},
      body: built.body,
      redirect: "manual",
    });
  } catch (err) {
    logRequest(service, cache, 502, `fetch failed: ${err.message}`);
    return errorResponse(502, "unavailable");
  }

  // 6. The response. An error's body is never read, so it is released.
  if (upstream.status === 429) {
    await upstream.body?.cancel();
    const wait = clampRetryAfter(
      module.retryAfter?.(upstream) ?? defaultRetryAfter(upstream)
    );
    logRequest(service, cache, 429);
    return errorResponse(429, "busy", wait);
  }
  if (upstream.status !== 200) {
    await upstream.body?.cancel();
    logRequest(service, cache, 502, `upstream ${upstream.status}`);
    return errorResponse(502, "unavailable");
  }
  let body;
  try {
    body = await upstream.text();
  } catch (err) {
    logRequest(service, cache, 502, `reading the response failed: ${err.message}`);
    return errorResponse(502, "unavailable");
  }
  if (body.includes(key)) {
    logRequest(service, cache, 502, "upstream response contains the key");
    return errorResponse(502, "unavailable");
  }
  try {
    JSON.parse(body);
  } catch {
    logRequest(service, cache, 502, "upstream response is not JSON");
    return errorResponse(502, "unavailable");
  }
  if (caching) {
    writeCache(env, ctx, cacheKey, body, module.cacheSeconds);
  }
  logRequest(service, cache, 200);
  return jsonResponse(body, 200);
}
