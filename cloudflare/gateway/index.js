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
 *   retryAfterHeader  optional; a header in which the provider gives the wait
 *                     after a 429, in seconds, read before Retry-After
 *
 * A module only returns data and never calls the provider itself, so the
 * pipeline's rules hold for every service: no caller headers forwarded,
 * redirects never followed, provider errors and headers never relayed, the
 * key never in a response or a cache key.
 *
 * When the worker var GATEWAY_REQUIRE_LOGIN is "true", every request must
 * also carry a Bloom Library login that is not blocked (see login.js); that
 * step runs before the module sees the request.
 *
 * Responses: a 200 carries the provider's body unchanged. Errors are JSON
 * { code, retryAfterSeconds? }, which old Desktops depend on. Codes:
 *   busy           429; the provider is rate limiting us; retry after the wait
 *   badRequest     400 (also 405 for a method other than GET)
 *   loginRequired  401; no Bloom Library login, or one that is not valid
 *   blocked        403; the login's account may not use the gateway
 *   unavailable    anything else (unknown service, provider failure, ...)
 * These codes, the request headers in login.js and the URL are a contract
 * that installed Desktops rely on: never rename or reuse them.
 */

import pixabay from "./pixabay.js";
import { readKv, sha256Hex, writeKvLater } from "../kv.js";
import { checkLogin, LOGIN_HEADERS } from "./login.js";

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
// status we answered with and, for failures, why. With the login step on, it
// also names the Parse user and the login's KV key (never the token), so a
// blocked user's cached logins can be found and deleted. Workers logs index
// it.
function logRequest(service, cache, status, reason, login) {
  console.log(
    JSON.stringify({
      gateway: service,
      cache,
      status,
      reason,
      user: login?.userId,
      login: login?.loginKey,
    })
  );
}

// The KV key for a request: a hash of the service and its normalized
// parameters. A module builds its parameters in a fixed order, so equal
// requests give equal keys. The provider key is never among the parameters,
// so it can't end up in KV.
async function cacheKeyFor(service, params) {
  const canonical = JSON.stringify([service, Object.entries(params)]);
  return `${service}:${await sha256Hex(canonical)}`;
}

// The provider request a module gets unless it brings its own: a GET to its
// upstreamUrl with the parameters in the query, the key placed as the module
// says, and only Accept and User-Agent headers. Providers' security layers may
// treat a request with no User-Agent as a bot (Pixabay asked us to send one).
// Returns { url, method?, headers?, body? }; method defaults to GET.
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
  return { url: url.toString(), headers };
}

// The wait in seconds to report after a provider's 429: from the module's own
// header if it has one, then the standard Retry-After, then the default; kept
// between 1 and the maximum.
function retryAfterSeconds(module, response) {
  for (const header of [module.retryAfterHeader, "retry-after"].filter(Boolean)) {
    const seconds = Number.parseInt(response.headers.get(header), 10);
    if (Number.isFinite(seconds)) {
      return Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_SECONDS);
    }
  }
  return DEFAULT_RETRY_AFTER_SECONDS;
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
        "Access-Control-Allow-Headers": LOGIN_HEADERS.join(", "),
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  if (request.method !== "GET") {
    logRequest(service, "none", 405, "method");
    return errorResponse(405, "badRequest");
  }

  // Every log line from here on names the login, once there is one.
  let login;
  const log = (cache, status, reason) =>
    logRequest(service, cache, status, reason, login);

  // 2. The caller's login, when the switch requires one.
  if (env.GATEWAY_REQUIRE_LOGIN === "true") {
    login = await checkLogin(request, env[CACHE_BINDING], ctx);
    if (login.status) {
      log("none", login.status, login.reason);
      return errorResponse(login.status, login.code);
    }
  }

  // 3. The module turns the request into the provider's parameters.
  const normalized = module.normalize(
    match[2],
    new URL(request.url).searchParams
  );
  if (normalized.error) {
    const status = normalized.notFound ? 404 : 400;
    log("none", status, normalized.error);
    return errorResponse(status, normalized.notFound ? "unavailable" : "badRequest");
  }
  const params = normalized.params;

  // 4. The cache. cacheKey is null when the module doesn't cache.
  const cacheKey = module.cacheSeconds > 0
    ? await cacheKeyFor(service, params)
    : null;
  if (cacheKey) {
    // A missing binding or a KV error is a miss: the provider can still answer.
    const cached = await readKv(env[CACHE_BINDING], cacheKey);
    if (typeof cached === "string") {
      log("hit", 200);
      return jsonResponse(cached, 200);
    }
  }
  const cache = cacheKey ? "miss" : "none";

  // 5. The provider request, built from scratch.
  const key = env[module.secretName];
  if (!key) {
    log(cache, 502, `${module.secretName} is not set`);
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
    log(cache, 502, "request outside the upstream origin");
    return errorResponse(502, "unavailable");
  }

  // 6. The response. Only a 200's body is read; an error's is released.
  //    A runtime error's message can quote the request URL, which may hold
  //    the key, so the key is replaced before the message is logged.
  let upstream;
  let body;
  try {
    upstream = await fetch(upstreamUrl.toString(), {
      method: built.method ?? "GET",
      headers: built.headers ?? {},
      body: built.body,
      redirect: "manual",
    });
    if (upstream.status === 200) {
      body = await upstream.text();
    } else {
      // Releasing the unread body is only cleanup; a failure there mustn't
      // turn a 429 into "unavailable".
      await upstream.body?.cancel().catch(() => {});
    }
  } catch (err) {
    const message = String(err?.message)
      .replaceAll(key, "[key]")
      .replaceAll(encodeURIComponent(key), "[key]");
    log(cache, 502, `upstream request failed: ${err?.name}: ${message}`);
    return errorResponse(502, "unavailable");
  }
  if (upstream.status === 429) {
    log(cache, 429);
    return errorResponse(429, "busy", retryAfterSeconds(module, upstream));
  }
  if (upstream.status !== 200) {
    log(cache, 502, `upstream ${upstream.status}`);
    return errorResponse(502, "unavailable");
  }
  if (body.includes(key)) {
    log(cache, 502, "upstream response contains the key");
    return errorResponse(502, "unavailable");
  }
  try {
    JSON.parse(body);
  } catch {
    log(cache, 502, "upstream response is not JSON");
    return errorResponse(502, "unavailable");
  }
  if (cacheKey) {
    writeKvLater(env[CACHE_BINDING], ctx, cacheKey, body, module.cacheSeconds);
  }
  log(cache, 200);
  return jsonResponse(body, 200);
}
