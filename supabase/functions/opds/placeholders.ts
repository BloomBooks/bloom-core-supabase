// The placeholders in a feed page that the opds function writes for the
// routing worker (see handler.ts). Such a page leaves out everything that
// belongs to one account, so the worker can cache one copy of it for every
// account with the same embargo; the worker then fills these in for the
// account that asked (placeholderFiller in cloudflare/opds.js, which repeats
// their form).
//
// A placeholder is "{" + "?" or "&" + its name + ":" + the page's nonce + "}".
// "?" starts a link's query string and "&" adds to one; the worker removes a
// placeholder when the account has nothing to put there. The nonce is new for
// each page and goes to the worker in the kNonceHeader response header, so
// text in a book (a title, a summary) can never pass for a placeholder.
//
//   ACCOUNT  in navigation links: the account's key (when the client sent it
//            as ?key=) and its referrer tag
//   REF      in book links: the account's referrer tag

export type PlaceholderName = "ACCOUNT" | "REF";
export type PlaceholderStart = "?" | "&";

export function placeholder(
  start: PlaceholderStart,
  name: PlaceholderName,
  nonce: string
): string {
  return `{${start}${name}:${nonce}}`;
}

// A page's nonce: 16 random hex digits.
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// The response header that gives the worker a page's nonce.
export const kNonceHeader = "x-bloom-opds-placeholder-nonce";

// The routing worker's request header that carries the verified account's
// embargo days (a whole number, or "default"). It counts only on a request
// that also carries the worker secret.
export const kEmbargoDaysHeader = "x-bloom-opds-embargo-days";
