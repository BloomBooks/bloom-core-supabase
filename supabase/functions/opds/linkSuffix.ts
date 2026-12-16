// What goes on the end of a link's URL, as it is written in the feed's XML:
// `first` when the URL has no query string yet, `added` when it has one.
export type LinkSuffix = { first: string; added: string };

export function addSuffix(url: string, suffix: LinkSuffix | undefined): string {
  if (!suffix) return url;
  return url + (url.includes("?") ? suffix.added : suffix.first);
}

// The suffix that gives a link the account's referrer tag, for analytics.
export function referrerSuffix(
  referrerTag: string | undefined
): LinkSuffix | undefined {
  if (!referrerTag) return undefined;
  const param = `ref=${encodeURIComponent(referrerTag)}`;
  return { first: `?${param}`, added: `&amp;${param}` };
}

// What a page's links carry for the account that asked (handler.ts works it
// out), besides any key and ref among the catalog's parameters.
export type AccountLinks = {
  navigation?: LinkSuffix; // every link to a feed but "up"
  up?: string; // the "up" link, whose URL is the bare feed URL
  book?: LinkSuffix; // the links of the books
};
