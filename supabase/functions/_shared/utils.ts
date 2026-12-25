export enum Environment {
  UNITTEST = "unit-test",
  DEVELOPMENT = "dev", 
  PRODUCTION = "prod",
}

export let DefaultEnvironment: Environment = Environment.PRODUCTION;

export function setDefaultEnvironment(env: Environment) {
  DefaultEnvironment = env;
}

export function getEnvironment(request?: Request): Environment {
  if (!request) {
    return DefaultEnvironment;
  }
  
  const url = new URL(request.url);
  // Anything but a known environment (or nothing) means the default.
  return parseEnvironment(url.searchParams.get("env")) ?? DefaultEnvironment;
}

// The environment that `value` names, or undefined when it names none.
// Without this check an arbitrary string would flow through and be treated
// as production by downstream switch statements.
export function parseEnvironment(
  value: string | null | undefined
): Environment | undefined {
  return value && (Object.values(Environment) as string[]).includes(value)
    ? (value as Environment)
    : undefined;
}

// Escapes text for XML or HTML, as element content or as an attribute value
// in either kind of quotes. Characters outside ASCII are left as they are,
// which is valid under the UTF-8 encoding that our pages and feeds declare.
export function escapeMarkup(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&apos;")
    .replace(/"/g, "&quot;");
}

export function getNumberFromQuery(
  searchParams: URLSearchParams,
  key: string
): number | undefined {
  const value = searchParams.get(key);
  if (!value) return undefined;
  const num = parseInt(value);
  return isNaN(num) ? undefined : num;
}

export function getBooleanFromQueryAsOneOrZero(
  searchParams: URLSearchParams,
  key: string
): number | undefined {
  const value = searchParams.get(key);
  if (value === "true") {
    return 1;
  } else if (value === "false") {
    return 0;
  } else {
    return undefined;
  }
}

// Query-string values always arrive as strings, so a param typed as a boolean
// (e.g. opds `epub`, `minimalnavlinks`) needs its text interpreted: the literal
// strings "false", "0", "no", and "" mean false; any other present value means
// true. Without this, `epub=false` would be a truthy non-empty string and turn
// the option ON. Returns undefined when the param is absent so callers can leave
// it unset rather than injecting a default.
export function parseBooleanQueryParam(
  value: string | null | undefined
): boolean | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const v = value.trim().toLowerCase();
  return !(v === "" || v === "false" || v === "0" || v === "no");
}

// Browsers on https://bloomlibrary.org or any https subdomain of it may call
// our APIs. (The Azure Functions host CORS config enumerated the subdomains
// individually; since they are all ours and new ones appear over time, we
// allow the whole domain instead of maintaining a list.)
export function isAllowedCorsOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return false;
    const hostname = url.hostname.toLowerCase();
    return (
      hostname === "bloomlibrary.org" ||
      hostname.endsWith(".bloomlibrary.org")
    );
  } catch {
    return false; // malformed Origin header
  }
}

// For functions that browsers call cross-origin (from bloomlibrary.org) with a
// JSON body or custom headers, which triggers a CORS preflight. The function must
// answer OPTIONS itself and include these headers on every response.
// Allowed origins are echoed back (the CORS spec has no way to send a pattern).
export function getCorsHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, authentication-token",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    // the CORS response headers vary by requesting origin, so caches must key on it
    Vary: "Origin",
  };
  const origin = request.headers.get("origin");
  if (origin && isAllowedCorsOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

// Hostnames we are willing to present as our own public URL (see getPublicUrl).
function isAllowedPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "bloomlibrary.org" || host.endsWith(".bloomlibrary.org");
}

// Recovers the original public URL a client used, for links we generate (og:url, OPDS links,
// etc.). Requests reach the function bearing the internal Supabase URL because the routing
// worker rewrites the host; the worker passes the real public URL alongside, which we prefer
// here so those links don't leak the *.supabase.co project URL. Details inline below.
export function getPublicUrl(request: Request): URL {
  // The routing worker forwards the original public request URL in this custom
  // header. A non-standard name is used (not X-Forwarded-*) because Supabase's
  // edge strips proxy-managed forwarding headers before the function sees them
  // (verified on staging; see FUNCTIONS-MIGRATION-PLAN.md). Only bloomlibrary.org
  // hosts are honored, so a caller that sets the header itself cannot spoof an
  // arbitrary domain into the URLs we generate; if it is absent or untrusted we
  // fall back to the request's own URL.
  const publicUrl = request.headers.get("x-bloom-public-url");
  if (publicUrl) {
    try {
      const parsed = new URL(publicUrl);
      if (isAllowedPublicHost(parsed.hostname)) {
        return parsed;
      }
    } catch {
      // malformed header; fall through to the request URL
    }
  }
  return new URL(request.url);
}

export function checkForRequiredEnvVars(envVars: string[]): void {
  const missing = envVars.filter((envVar) => !Deno.env.get(envVar));
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
}

// Whether `request` came through the routing worker: it carries the
// BLOOM_WORKER_SECRET that the worker shares with us (see
// cloudflare/worker.js). If the secret isn't configured, nothing matches.
export async function isFromWorker(request: Request): Promise<boolean> {
  return await secretsMatch(
    request.headers.get("x-bloom-worker-secret"),
    Deno.env.get("BLOOM_WORKER_SECRET")
  );
}

// Compares a secret a caller supplied against the expected one in constant
// time, so response timing can't reveal how much of a guess was right. Both
// are hashed first so the comparison doesn't depend on their lengths either.
// A missing or empty value never matches.
export async function secretsMatch(
  provided: string | null,
  expected: string | undefined
): Promise<boolean> {
  if (!provided || !expected) {
    return false;
  }
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all(
    [provided, expected].map(async (value) =>
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", encoder.encode(value))
      )
    )
  );
  let difference = 0;
  for (let i = 0; i < a.length; i++) {
    difference |= a[i] ^ b[i];
  }
  return difference === 0;
}

// Two lowercase hex digits for each byte. Bytes can be megabytes, so this avoids making an array
// element for each of them.
export function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
