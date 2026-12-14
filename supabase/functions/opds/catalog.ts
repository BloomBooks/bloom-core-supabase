import BookEntry from "./bookentry.ts";
import BloomParseServer, { ApiAccount } from "../_shared/BloomParseServer.ts";
import {
  DefaultEnvironment,
  Environment,
  escapeMarkup,
} from "../_shared/utils.ts";
import { DefaultApiBaseUrl } from "./fsLinks.ts";
import { parsePageParam } from "./params.ts";
import { placeholder, type PlaceholderStart } from "./placeholders.ts";

const kOpdsNavigationTypeAttribute = `type="application/atom+xml;profile=opds-catalog;kind=navigation"`;

// The most books (Parse records) on one page of an acquisition feed. Paging is
// done in the Parse query (see BloomParseServer.getBooksForCatalog), so this
// bounds the Parse load and the response size of one request. A page can hold
// fewer entries than this, because BookEntry leaves out some of the books that
// the query returns (unharvested, restricted, no ePUB in an ePUB feed...).
// It comes from the OPDS_PAGE_SIZE environment variable, 500 when that is
// unset. Production sets 100000, the limit of Azure's catalog query, so that no
// feed is split and a client that does not follow "next" links sees every
// book, until the api key holders have been told to follow them.
export const kDefaultOpdsPageSize = 500;

// The page size that an OPDS_PAGE_SIZE value gives: a whole number from 1 up,
// else the default (with a warning when the value is set but not a number).
export function readOpdsPageSize(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return kDefaultOpdsPageSize;
  }
  const size = parsePageParam(value);
  if (size === undefined) {
    console.warn(
      `OPDS_PAGE_SIZE "${value}" is not a positive whole number; using ${kDefaultOpdsPageSize}`
    );
    return kDefaultOpdsPageSize;
  }
  return size;
}

export const OPDS_PAGE_SIZE = readOpdsPageSize(Deno.env.get("OPDS_PAGE_SIZE"));
// once per function instance, so that a deploy's page size can be checked in its logs
console.log(`opds: page size ${OPDS_PAGE_SIZE}`);

// The base for the fs links we generate, e.g. "https://api.bloomlibrary.org/v1":
// the feed's URL up to its "/v1" path segment. A request that did not come
// through the routing worker can have no "/v1" in its URL (the edge runtime
// shows the function its path as "/opds"); its links then point at the public API.
export function getApiBaseUrl(feedUrl: string): string {
  const match = /^(.*?\/v1)(\/|$)/.exec(feedUrl);
  return match ? match[1] : DefaultApiBaseUrl;
}

// NB: The OPDS catalogs from Global Digital Library and StoryWeaver both give both ePUB and pdf links,
// with sometimes only one or the other.  They also both provide links to two image files, one marked as
// a thumbnail.

export type CatalogParams = {
  ref?: string; // the referrer tag that comes from apiAccount, used for analytics
  lang?: string; // narrow to this iso code

  // Note: we're not supporting filters, or the ability to query Contentful for a collection id yet.
  // Collection ID, in particular, would be super nice to have. But to go that direction, we should
  // probably factor out the book-finding code in Blorg2 into its own library so that we don't have
  // duplicate code. We are under a time constraint for this feature, so instead we are only going
  // to allow you to find books that have a single tag. This is pretty useful though, as most collections
  // are based on tags like tag: "list:SEL".
  tag?: string; // we find books that contain this tag
  key?: string; // the apiAccount key for using this API
  // Organize by is currently undefined or language. We could add "collection" some day.
  // if undefined, then we're at the root. (Any other value also lists the languages.)
  organizeby?: string;
  // if minimalnavlinks=true, don't:
  // * list "start", "up", and "self"
  // * list all the languages if we've already specified the language we want
  minimalnavlinks?: boolean;
  // epub is singled out here because of the use case of being used by a simple epub reader.
  // This would at a minimum mean that we only show books that have epubs. Ideally languages too.
  // And possibly we wouldn't require an apiAccount key, if we ever implement rate-limiting by IP address.
  epub?: boolean; // only show epubs  (and ideally, languages) with epubs
  src?: Environment; // which Parse server; undefined means the default
  // which page of an acquisition feed (1-based; undefined means the first)
  page?: number;
  // Set when the routing worker asks, having checked the account's key
  // itself: the page then holds placeholders with this nonce where the
  // account's key and referrer tag go (see placeholders.ts), and no account
  // comment, and its books follow these embargo days (undefined means the
  // default).
  forWorker?: { embargoDays?: number; nonce: string };
};

export default class Catalog {
  public static DefaultEmbargoDays = 90; // unit tests will set this to 0 because else everything is just to fragile as things age

  public static async getCatalog(
    baseUrl: string,
    params: CatalogParams,
    apiAccount?: ApiAccount,
    skipServerElementsForFastTesting?: boolean,
    // for tests, which page with a small size
    pageSize: number = OPDS_PAGE_SIZE
  ): Promise<string> {
    const parseServer = new BloomParseServer(params.src ?? DefaultEnvironment);

    // if there are no filters (language or type of artifact), return our root navigation choices
    if (!params.lang && !params.organizeby && !params.tag)
      return Catalog.makeRootXml(
        baseUrl,
        { ...params, page: undefined }, // the root is not paged
        apiAccount
      );

    const header = this.makeHeaderElements(apiAccount, params);

    // Review: is this true? http://opds-browser-demo.herokuapp.com/ likes to have
    // the list, but the Thorium epub client gets confused by it, such that you end up seeing
    //  "catalogs / bloom / filipino / afrikaans/ arabic".
    //Note, you might expect that if we have a language parameter, then we don't need to list
    // all the language choices. But that is what OPDS calls for, because it allows clients
    // like an epub reader app to let you navigate to other places without having to have a memory
    // of what it has seen previously. The user can avoid the unnecessary computation and
    // bandwidth involved in these links by using the `minimalnavlinks=true` parameter.
    // The language links and the book entries come from separate Parse
    // queries, which run at the same time.
    const page = params.page ?? 1;
    const wantLanguageLinks =
      // not for unit testing, nor if we are already zoomed in on one language AND they don't want extra links
      !skipServerElementsForFastTesting &&
      !((params.tag || params.lang) && params.minimalnavlinks);
    // there are no book entries until they have chosen a language or tag (or if the unit tests don't want us to run the server query)
    const wantBooks =
      !skipServerElementsForFastTesting && !!(params.lang || params.tag);
    const [languageLinks, bookPage] = await Promise.all([
      wantLanguageLinks
        ? Catalog.getLanguageLinks(parseServer, params, baseUrl)
        : "",
      wantBooks
        ? Catalog.getEntries(
            parseServer,
            params,
            page,
            this.getEmbargoDays(apiAccount, params),
            getApiBaseUrl(baseUrl),
            pageSize
          )
        : undefined,
    ]);
    const bookEntries = bookPage?.entries ?? "";
    // Paging links are not navigation, so minimalnavlinks keeps them.
    const pagingLinks = bookPage
      ? this.makePagingLinks(params, page, baseUrl, bookPage.hasMore)
      : "";

    return `<?xml version="1.0" encoding="UTF-8"?>
              <feed  ${this.getNamespaceDeclarations()}  >
                ${header}
                ${
                  params.minimalnavlinks
                    ? ""
                    : this.makeOPDSDirectionLinks(params, baseUrl)
                }
                ${pagingLinks}
                ${languageLinks}
                ${bookEntries}
              </feed>`;
  }

  // Get the content of the top-level catalog.  This merely points to two other catalogs: one for ePUBs only,
  // and the other for all artifacts (including none available).
  private static makeRootXml(
    baseUrl: string,
    params: CatalogParams,
    apiAccount?: ApiAccount
  ): string {
    const header = this.makeHeaderElements(apiAccount, params);
    return `<?xml version="1.0" encoding="UTF-8"?>
            <feed  ${this.getNamespaceDeclarations()}  >
              ${header}
              ${this.makeOPDSDirectionLinks(params, baseUrl)}
              ${this.makeNavigationEntry(
                { ...params, epub: true, organizeby: "language" },
                "ePUB books organized by language",
                baseUrl
              )}
              ${this.makeNavigationEntry(
                { ...params, epub: false, organizeby: "language" },
                "All books organized by language",
                baseUrl
              )}
            </feed>`;
  }

  private static makeNavigationEntry(
    params: CatalogParams,
    title: string,
    baseUrl: string
  ): string {
    const ambientParameters: string = Catalog.GetParamsForHref(params, "?");
    return `<entry>
                <id>${title.split(" ").join("-")}</id>
                <title>${title}</title>
                <updated>${new Date().toISOString()}</updated>
                <link rel="subsection" href="${baseUrl}${ambientParameters}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
              </entry>`;
  }

  private static makeOPDSDirectionLinks(
    params: CatalogParams,
    baseUrl: string
  ): string {
    const selfUrl: string = baseUrl + this.GetParamsForHref(params, "?");
    const firstPageUrl: string =
      baseUrl + this.GetParamsForHref(params, "?", ["page"]);

    return (
      `<link rel="self" href="${selfUrl}" ${kOpdsNavigationTypeAttribute}/>` +
      // TODO: is this "start" really supposed to point to the same url as we're on (less the page)? Shouldn't it point to some notion of the root?
      `<link  rel="start" href="${firstPageUrl}" ${kOpdsNavigationTypeAttribute}/>` +
      // TODO is this "up" really always to the root? My guess is that's true only if you have only two levels?
      // (For the worker, it carries the account's key like the other links:
      // the worker refuses a request without one.)
      `<link rel="up" href="${baseUrl}${this.accountPlaceholder(
        params,
        "?"
      )}" ${kOpdsNavigationTypeAttribute}/>`
    );
  }

  // The RFC 5005 paging links of an acquisition feed: "first" always,
  // "previous" after the first page, "next" when more books remain. Each
  // carries the feed's other parameters and the type of the feed's self link.
  private static makePagingLinks(
    params: CatalogParams,
    page: number,
    baseUrl: string,
    hasMore: boolean
  ): string {
    const hrefForPage = (n: number) =>
      baseUrl + this.GetParamsForHref({ ...params, page: n }, "?");
    let links = `<link rel="first" href="${hrefForPage(1)}" ${kOpdsNavigationTypeAttribute}/>`;
    if (page > 1) {
      links += `<link rel="previous" href="${hrefForPage(page - 1)}" ${kOpdsNavigationTypeAttribute}/>`;
    }
    if (hasMore) {
      links += `<link rel="next" href="${hrefForPage(page + 1)}" ${kOpdsNavigationTypeAttribute}/>`;
    }
    return links;
  }

  private static getEmbargoDays(
    apiAccount: ApiAccount | undefined,
    params: CatalogParams
  ): number {
    const embargoDays = params.forWorker
      ? params.forWorker.embargoDays
      : apiAccount?.embargoDays;
    return embargoDays ?? Catalog.DefaultEmbargoDays;
  }

  static getNamespaceDeclarations(): string {
    return neglectXmlNamespaces
      ? ""
      : 'xmlns="http://www.w3.org/2005/Atom" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:bloom="https://bloomlibrary.org/opds" xmlns:opds="http://opds-spec.org/2010/catalog"';
  }

  private static makeHeaderElements(
    apiAccount: ApiAccount | undefined,
    params: CatalogParams
  ): string {
    return `${this.getXmlCommentsAboutAccount(apiAccount, params)}
        <id>https://bloomlibrary.org</id>
        <title>Bloom Library Books</title>
        <updated>${new Date().toISOString()}</updated>
      `;
  }

  private static getXmlCommentsAboutAccount(
    apiAccount: ApiAccount | undefined,
    params: CatalogParams
  ): string {
    const embargoComment = `<!-- Embargo days: ${this.getEmbargoDays(
      apiAccount,
      params
    )} days -->`;
    // A page for the worker is shared by every account with its embargo, so
    // it names none of them.
    if (params.forWorker) {
      return ` ${embargoComment}`;
    }
    if (!apiAccount) {
      return "<!-- We are discontinuing anonymous API access soon. YOU SHOULD GET A KEY FROM US ASAP -->";
    }
    return ` <!-- username: ${xmlCommentText(
      apiAccount.user.username
    )}  --> <!-- ReferrerTag: ${xmlCommentText(
      apiAccount.referrerTag || "(missing)"
    )}  -->  ${embargoComment}`;
  }

  // give the parameter portion of the url to use in hrefs, in a way
  // that preserves our current parameters and also is concise
  private static GetParamsForHref(
    params: CatalogParams,
    startWith: "?" | "&",
    omitParams?: string[]
  ): string {
    const paramSpecs = [
      {
        name: "lang",
        default: undefined,
      },
      {
        name: "tag",
        default: undefined,
      },
      {
        name: "src",
        default: DefaultEnvironment,
      },
      {
        name: "epub",
        default: undefined,
      },
      {
        name: "organizeby",
        default: "",
      },
      {
        name: "key",
        default: undefined,
      },
      {
        // this is the referrer tag that comes from an apiAccount
        name: "ref",
        default: undefined,
      },
      {
        // skip navigation links if they aren't needed
        name: "minimalnavlinks",
        default: undefined,
      },
      {
        name: "page",
        default: 1,
      },
    ];
    const r = paramSpecs
      .filter((p) => !omitParams || !omitParams.includes(p.name)) // e.g., we skip the `lang` parameter when creating a list of all the other languages
      .filter(
        (p) =>
          (params as Record<string, unknown>)[p.name] != p.default &&
          !!(params as Record<string, unknown>)[p.name]
      ) // don't list it if it's the default value or missing
      .map(
        (p) =>
          `${p.name}=${encodeURIComponent(
            String((params as Record<string, unknown>)[p.name])
          )}`
      )
      .join("&amp;");
    const start = startWith === "&" ? "&amp;" : startWith;
    const query = r ? start + r : "";
    // For the worker, the account's key and referrer tag go last.
    return query + this.accountPlaceholder(params, r ? "&" : startWith);
  }

  // Where the worker fills in the account's key and referrer tag, or "" when
  // the page isn't for the worker.
  private static accountPlaceholder(
    params: CatalogParams,
    start: PlaceholderStart
  ): string {
    return params.forWorker
      ? placeholder(start, "ACCOUNT", params.forWorker.nonce)
      : "";
  }

  // Get all the language links for the given type of catalog and desired language.
  private static async getLanguageLinks(
    parseServer: BloomParseServer,
    params: CatalogParams,
    baseUrl: string
  ): Promise<string> {
    const languages = await parseServer.getLanguages();
    const collator = new Intl.Collator("en-US", { sensitivity: "base" });
    const sortedByName = languages.sort((a: any, b: any) => {
      // enhance: need some way to sort by lang.usageCount and then below, when we drop all but
      // the 1st occurrence of the iso, choose the spelling that is most common
      return collator.compare(
        a.name.toLocaleLowerCase("en-US"),
        b.name.toLocaleLowerCase("en-US")
      );
    });

    // the Parse Server `languages` table has duplicate language entries (I think every time someone writes out a new way to spell the language name?)
    // A Map keeps the languages in the order each isoCode is first seen.
    const consolidatedLanguages = new Map<string, any>();
    sortedByName.forEach((l: any) => {
      let consolidated = consolidatedLanguages.get(l.isoCode);
      if (!consolidated) {
        // first time we've seen a language with this isoCode
        l.largestUsageFoundSoFar = l.usageCount;
        consolidated = l;
        consolidatedLanguages.set(l.isoCode, l);
      } else {
        // we've seen this before, so add our usage Count
        consolidated.usageCount = consolidated.usageCount + l.usageCount;
      }
      // For the title of the link, we pick the name that has the most books.
      // E.g., for better or worse, we end up with "French" instead of "Français" or "français".
      if (consolidated.largestUsageFoundSoFar < l.usageCount) {
        consolidated.largestUsageFoundSoFar = l.usageCount;
        consolidated.name = l.name;
      }
    });

    const links = [...consolidatedLanguages.values()]
      .map(
        // NB count="${lang.usageCount}" is tempting, but it will confuse people because that count is
        // the total number of book records, which will be greater than the number of entries we actually
        // provide. Books can be excluded for a number of reasons (wrong format, not harvested, etc).
        // We *are* providing this data as "atMost", largely because it is good for unit tests and debugging.
        (lang) => `<link rel="http://opds-spec.org/facet"
                      iso="${escapeMarkup(lang.isoCode)}"
                      href="${
                        // a facet starts a different feed at its first page; it also drops the tag, as it always has
                        baseUrl +
                        this.GetParamsForHref(
                          { ...params, lang: lang.isoCode },
                          "?",
                          ["tag", "page"]
                        )
                      }"
                      atMost="${lang.usageCount}"
                      title="${escapeMarkup(lang.name)}"
                      opds:facetGroup="Languages"
                      ${
                        // activeFacet should be set only if true according to the OPDS standard
                        lang.isoCode === params["lang"]
                          ? ' opds:activeFacet="true"'
                          : ""
                      }/>`
      )
      .join("");
    return links;
  }

  // Get all the entries for the given type of catalog and desired language.
  private static async getEntries(
    parseServer: BloomParseServer,
    params: CatalogParams,
    page: number,
    embargoDays: number,
    apiBaseUrl: string,
    pageSize: number
  ): Promise<{ entries: string; hasMore: boolean }> {
    // Ask for one book more than a page holds: if it comes back, there is a next page.
    const books = await parseServer.getBooksForCatalog(
      params.lang,
      params.tag,
      embargoDays,
      (page - 1) * pageSize,
      pageSize + 1
    );
    const hasMore = books.length > pageSize;
    const entries = books
      .slice(0, pageSize)
      .map((book) =>
        BookEntry.getOpdsEntryForBook(
          book,
          !!params.epub,
          params.lang || "",
          params.forWorker
            ? { placeholderNonce: params.forWorker.nonce }
            : params.ref || "",
          parseServer.getEnvironment(),
          apiBaseUrl
        )
      )
      .join("");
    return { entries, hasMore };
  }
}

// Text that is safe inside an XML comment, which may not contain "--".
export function xmlCommentText(value: string): string {
  return value.replace(/-{2,}/g, "-");
}

// I've never achieved the magic of xpaths with namespaces, so, to my shame, the unit test just uses this to turn them off.
let neglectXmlNamespaces: boolean;
export function setNeglectXmlNamespaces() {
  neglectXmlNamespaces = true;
}
export function getNeglectXmlNamespaces() {
  return neglectXmlNamespaces;
}
