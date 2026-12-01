/**
 * Gateway module for Pixabay image search (https://pixabay.com/api/docs/).
 *
 * Desktop's image gallery calls /v1/gateway/pixabay with the query it used to
 * send to Pixabay itself, minus the key. Old Desktops never update, so the
 * parameters accepted here and the response (Pixabay's JSON, unchanged) are a
 * long-lived contract.
 */

// How long a successful search stays in the gateway cache. Pixabay asks for
// 24 hours, but the webformatURL links in a result stop working after 24
// hours, so an entry must expire well before they do.
export const PIXABAY_CACHE_SECONDS = 12 * 60 * 60;

// The languages Pixabay can search in (the `lang` parameter in its API docs).
// Anything else is searched in English, Pixabay's default.
const PIXABAY_LANGUAGES = new Set([
  "cs", "da", "de", "en", "es", "fr", "id", "it", "hu", "nl", "no", "pl", "pt",
  "ro", "sk", "fi", "sv", "tr", "vi", "th", "bg", "ru", "el", "ja", "ko", "zh",
]);
const DEFAULT_LANGUAGE = "en";

// Pixabay's limit on the length of a search term.
const MAX_QUERY_LENGTH = 100;

// Every search asks for this many results a page; Desktop shows 20 at a time.
const PER_PAGE = 20;

// Pixabay serves at most 500 hits for a search, so with PER_PAGE results a
// page, later pages don't exist; Pixabay answers them with an error.
const MAX_PAGE = 500 / PER_PAGE;

// Digits only, as in the id at the end of a Pixabay image link.
const IMAGE_ID_PATTERN = /^\d{1,20}$/;
const PAGE_PATTERN = /^\d{1,4}$/;

// Turns Desktop's query into the parameters we send Pixabay, or rejects it.
// `extraPath` is whatever followed /v1/gateway/pixabay; `query` is the
// request's URLSearchParams. Returns { params } (a plain object of strings,
// never the key) or { error } with a short reason for the log. Parameters we
// don't use (Desktop also sends safesearch and per_page) are ignored, since
// we set those ourselves.
function normalize(extraPath, query) {
  if (extraPath !== "") {
    return { error: "unexpected path", notFound: true };
  }
  const lang = (query.get("lang") ?? "").trim().toLowerCase();
  const common = {
    lang: PIXABAY_LANGUAGES.has(lang) ? lang : DEFAULT_LANGUAGE,
    safesearch: "true",
  };

  // A pasted Pixabay link: look up one image by its id.
  const id = query.get("id");
  if (id !== null) {
    if (!IMAGE_ID_PATTERN.test(id)) {
      return { error: "id is not a number" };
    }
    return { params: { ...common, id: String(BigInt(id)) } };
  }

  // A search: one page of results for a term.
  const q = (query.get("q") ?? "").trim().toLowerCase();
  if (q === "") {
    return { error: "q or id is required" };
  }
  if (q.length > MAX_QUERY_LENGTH) {
    return { error: "q is too long" };
  }
  const pageText = query.get("page") ?? "1";
  if (!PAGE_PATTERN.test(pageText)) {
    return { error: "page is not a number" };
  }
  const page = Number(pageText);
  if (page < 1 || page > MAX_PAGE) {
    return { error: "page is out of range" };
  }
  return {
    params: { ...common, q, page: String(page), per_page: String(PER_PAGE) },
  };
}

// The number of seconds Pixabay says to wait after a 429, or null when it
// doesn't say. Its API's own limiter sends X-RateLimit-Reset; the rate limiting
// in front of pixabay.com answers instead with a plain Retry-After.
function retryAfter(response) {
  for (const name of ["x-ratelimit-reset", "retry-after"]) {
    const seconds = Number.parseInt(response.headers.get(name) ?? "", 10);
    if (Number.isFinite(seconds)) {
      return seconds;
    }
  }
  return null;
}

export default {
  name: "pixabay",
  upstreamUrl: "https://pixabay.com/api/",
  // Pixabay takes the key as the `key` query parameter.
  key: { in: "query", name: "key" },
  secretName: "PIXABAY_KEY",
  cacheSeconds: PIXABAY_CACHE_SECONDS,
  normalize,
  retryAfter,
};
