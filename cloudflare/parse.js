/**
 * How the worker talks to Bloom Library's Parse servers: the gateway's login
 * step (gateway/login.js) and the OPDS key check (opds.js) both call Parse
 * through parseFetch.
 *
 * Only the servers whose application ids are public are here: production
 * and the sandbox behind dev.bloomlibrary.org (Bloom Library's web pages send
 * these ids). The unit-test server's id is a secret, so the worker does not
 * talk to it.
 */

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

/**
 * Sends a request to the Parse server `server` (a key of PARSE_SERVERS) at
 * `path` (e.g. "users/me" or "classes/apiAccount"), with the server's
 * application id, and returns the response. Redirects are never followed.
 *   sessionToken  sent as X-Parse-Session-Token, when given
 *   query         search parameters, as an object of strings
 *   body          a value to POST as JSON
 * Throws when the request can't be made.
 */
export function parseFetch(server, path, { sessionToken, query, body } = {}) {
  const { url, appId } = PARSE_SERVERS[server];
  const target = new URL(`${url}/${path}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    target.searchParams.set(name, value);
  }
  const headers = {
    Accept: "application/json",
    "X-Parse-Application-Id": appId,
  };
  if (sessionToken) headers["X-Parse-Session-Token"] = sessionToken;
  const init = { headers, redirect: "manual" };
  if (body !== undefined) {
    init.method = "POST";
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return fetch(target.toString(), init);
}
