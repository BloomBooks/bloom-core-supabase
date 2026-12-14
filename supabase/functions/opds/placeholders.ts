// The placeholders in a feed page that the opds function writes for the
// routing worker (see handler.ts). Such a page leaves out everything that
// belongs to one account, so the worker can cache one copy of it for every
// account with the same embargo; the worker then fills these in for the
// account that asked (placeholderFiller in cloudflare/opds.js, which repeats
// them).
// Each comes in two forms, by whether the link already has a query string:
// "?" starts one, "&" adds to it. The worker removes a placeholder when the
// account has nothing to put there.

// In navigation links: the account's key (when the client sent it as ?key=)
// and its referrer tag.
export const kAccountParams = { first: "{?ACCOUNT}", more: "{&ACCOUNT}" };
// In book links: the account's referrer tag.
export const kRefParam = { first: "{?REF}", more: "{&REF}" };

// What the catalog passes as the referrer tag of a page for the worker.
export const kRefFromWorker = "{REF}";

// The routing worker's request header that carries the verified account's
// embargo days (a whole number, or "default"). It counts only on a request
// that also carries the worker secret.
export const kEmbargoDaysHeader = "x-bloom-opds-embargo-days";
