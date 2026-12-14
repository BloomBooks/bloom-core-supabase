/**
 * The gateway's login step: every gateway request must carry the session
 * token of a Bloom Library login, and the account must not be blocked.
 *
 * Bloom sends two headers on its gateway searches (the gallery never sees
 * the token):
 *   X-Bloom-Session-Token  the login's Parse session token
 *   X-Bloom-Parse-Env      "dev" for a login to the sandbox
 *                          (dev.bloomlibrary.org); anything else is production
 *
 * A token is checked against Parse's users/me. A valid answer is kept in KV
 * for LOGIN_CACHE_SECONDS under `login:<sha256 of env and token>`, so Parse
 * sees about one call per user per hour. The blocked list is read only on
 * that Parse call: a user is blocked by the KV key `blocked-user:<Parse user
 * id>`, and a blocked user's login is never cached. A block therefore takes
 * effect within LOGIN_CACHE_SECONDS, or at once if the user's `login:` keys
 * (which the gateway logs beside the user id) are deleted too.
 *
 * Everything that knows about Parse is in this file, so that it can be
 * replaced when Parse is retired.
 *
 * The token can upload as the user. It must never be logged, put in a
 * response, or used as a KV key; only its hash is.
 */

import { readKv, sha256Hex, writeKvLater } from "./kv.js";

export const SESSION_TOKEN_HEADER = "X-Bloom-Session-Token";
export const PARSE_ENV_HEADER = "X-Bloom-Parse-Env";
// The request headers the login step reads, for the CORS preflight.
export const LOGIN_HEADERS = [SESSION_TOKEN_HEADER, PARSE_ENV_HEADER];

// How long a valid login stays in KV.
const LOGIN_CACHE_SECONDS = 60 * 60;

// Parse's error code for a session token it doesn't accept.
const PARSE_INVALID_SESSION_TOKEN = 209;

// The Parse servers: production, and the sandbox behind dev.bloomlibrary.org.
// The app ids are public; Bloom Library's web pages send them.
export const PARSE_SERVERS = {
  prod: {
    url: "https://server.bloomlibrary.org/parse",
    appId: "R6qNTeumQXjJCMutAJYAwPtip1qBulkFyLefkCE5",
  },
  dev: {
    url: "https://dev-server.bloomlibrary.org/parse",
    appId: "yrXftBF6mbAuVu3fO6LnhCJiHxZPIdE7gl1DUVGR",
  },
};

// Asks Parse who the token belongs to. Returns { userId }, { invalid: true }
// when Parse refuses the token, or { error } when Parse can't answer.
async function askParse(parseEnv, token) {
  const server = PARSE_SERVERS[parseEnv];
  let response;
  try {
    response = await fetch(`${server.url}/users/me`, {
      headers: {
        Accept: "application/json",
        "X-Parse-Application-Id": server.appId,
        "X-Parse-Session-Token": token,
      },
      redirect: "manual",
    });
  } catch (err) {
    return { error: `Parse request failed: ${err?.name}` };
  }
  const body = await response.json().catch(() => undefined);
  // Parse refuses an unknown or expired session token with code 209. Any
  // other failure (a rate limit, a wrong app id or URL, Parse down) is ours,
  // not the caller's, so it must not tell them to sign in.
  if (body?.code === PARSE_INVALID_SESSION_TOKEN) {
    return { invalid: true };
  }
  if (response.status !== 200) {
    return { error: `Parse ${response.status}` };
  }
  if (typeof body?.objectId !== "string" || body.objectId === "") {
    return { error: "Parse answer has no user id" };
  }
  return { userId: body.objectId };
}

/**
 * Checks the request's login. `kv` is the gateway's KV namespace; `ctx`
 * takes the background write of a new login.
 *
 * Returns { userId, loginKey } for a login that may use the gateway, or
 * { status, code, reason, userId?, loginKey? } for a refusal:
 *   401 loginRequired  no token, or one Parse refuses
 *   403 blocked        the user is on the blocked list
 *   502 unavailable    Parse failed
 * `loginKey` is the KV key of the login, which is safe to log: it can't be
 * used as a token or turned back into one.
 */
export async function checkLogin(request, kv, ctx) {
  const token = (request.headers.get(SESSION_TOKEN_HEADER) ?? "").trim();
  if (token === "") {
    return { status: 401, code: "loginRequired", reason: "no login" };
  }
  const parseEnv =
    (request.headers.get(PARSE_ENV_HEADER) ?? "").trim().toLowerCase() === "dev"
      ? "dev"
      : "prod";
  const loginKey = "login:" + (await sha256Hex(`${parseEnv}:${token}`));

  const cachedUserId = await readKv(kv, loginKey);
  if (typeof cachedUserId === "string") {
    return { userId: cachedUserId, loginKey };
  }

  const answer = await askParse(parseEnv, token);
  if (answer.error) {
    return { status: 502, code: "unavailable", reason: answer.error, loginKey };
  }
  if (answer.invalid) {
    return { status: 401, code: "loginRequired", reason: "bad login", loginKey };
  }
  const { userId } = answer;

  const blocked = await readKv(kv, `blocked-user:${userId}`);
  if (typeof blocked === "string") {
    return { status: 403, code: "blocked", reason: "blocked user", userId, loginKey };
  }
  // A blocked list that couldn't be read lets the search through but leaves
  // the login uncached, so the next search reads the list again.
  if (blocked === null) {
    writeKvLater(kv, ctx, loginKey, userId, LOGIN_CACHE_SECONDS);
  }
  return { userId, loginKey };
}
