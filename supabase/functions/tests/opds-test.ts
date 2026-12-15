import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import Catalog, {
  setNeglectXmlNamespaces,
  xmlCommentText,
} from "../opds/catalog.ts";
import BookEntry, {
  getLevelText,
  getNumberValueFromTags,
  kBookFieldsForEntry,
} from "../opds/bookentry.ts";
import { referrerSuffix } from "../opds/linkSuffix.ts";

// Match the Azure unit tests: ignore XML namespaces so elements are plain tags.
setNeglectXmlNamespaces();

const kTestBookId = "abcdef";
// It appears we extract the title from the baseUrl and then use that in totally different urls (bloomd)
const titleInTheBaseUrl = "titleFromTheBaseUrl";
const kTestBookBaseUrl = `https://s3.amazonaws.com/BloomLibraryBooks/uploader/${titleInTheBaseUrl}`;

// The same fixture book used by the Azure bookEntry.test.ts.
function makeTestBook(): any {
  return {
    objectId: kTestBookId,
    tags: ["topic:Story Book", "computedLevel:3"],
    langPointers: [
      { objectId: "i6YEieQEDU", isoCode: "fil", name: "Filipino", usageCount: 10 },
      { objectId: "vTo23jVYzz", isoCode: "en", name: "English", usageCount: 3607 },
    ],
    bookInstanceId: "e62e76e7-da4d-4e6c-9c67-473f13272133",
    title: "my main title",
    allTitles:
      '{"en":"The Moon and the Cap","fil":"Ang Buwan at ang Sombrero","fr":"La lune et la casquette"}',
    baseUrl: kTestBookBaseUrl,
    license: "cc-by",
    copyright: "Copyright © 2018, Joselito B. Ucag",
    pageCount: 17,
    uploader: { objectId: "0YpcRpEw66", username: "joe@example.com" },
    createdAt: "2018-11-14T09:41:02.365Z",
    updatedAt: "2020-11-19T15:36:27.921Z",
    harvestStartedAt: { __type: "Date", iso: "2020-11-19T15:36:07.716Z" },
    harvestState: "Done",
    draft: false,
    inCirculation: true,
    show: {
      pdf: {},
      epub: { harvester: true },
      bloomReader: { harvester: true },
      readOnline: { harvester: true },
    },
    originalPublisher: "Pratham Books",
  };
}

Deno.test("opds - getReasonToLeaveOut: which books a feed leaves out", () => {
  const cases: [string, (book: any) => void, boolean, string | undefined][] = [
    ["listed", () => {}, false, undefined],
    ["draft", (book) => (book.draft = true), false, "it is in DRAFT"],
    ["no draft field", (book) => delete book.draft, false, "it is in DRAFT"],
    ["out of circulation", (book) => (book.inCirculation = false), false, "it is out of circulation"],
    ["no inCirculation field", (book) => delete book.inCirculation, false, "it is out of circulation"],
    ["restricted", (book) => (book.internetLimits = { countries: ["xx"] }), false, "it has country restrictions"],
    ["awaiting review", (book) => book.tags.push("system:Incoming"), false, "it is awaiting site policy review"],
    ["unharvested", (book) => (book.harvestState = "New"), false, "its harvest is not done"],
    ["unknown bucket", (book) => (book.baseUrl = "https://s3.amazonaws.com/Other/x/"), false, "its files are in no known bucket"],
    ["ePUB hidden, all books", (book) => (book.show.epub = false), false, undefined],
    ["ePUB hidden, ePUB feed", (book) => (book.show.epub = false), true, "its ePUB is not to be shown"],
  ];
  for (const [name, change, epubOnly, reason] of cases) {
    const book = makeTestBook();
    change(book);
    assertEquals(BookEntry.getReasonToLeaveOut(book, epubOnly, ""), reason, name);
  }
});

// What `fn` returns, and the messages it logs with console[method].
function withLogged<T>(method: "error" | "warn", fn: () => T): [T, string[]] {
  const messages: string[] = [];
  const real = console[method];
  console[method] = (message: string) => messages.push(message);
  try {
    return [fn(), messages];
  } finally {
    console[method] = real;
  }
}

Deno.test("opds - a book the feed should leave out still gets its entry, with an error in the log", () => {
  const book = makeTestBook();
  book.harvestState = "New";
  const [xml, errors] = withLogged("error", () =>
    BookEntry.getOpdsEntryForBook(book, false, "", undefined)
  );
  assert(xml.startsWith("<entry>"));
  assertEquals(errors.length, 1);
  assertStringIncludes(errors[0], kTestBookId);
  assertStringIncludes(errors[0], "its harvest is not done");
});

Deno.test("opds - a book the feed lists logs no error", () => {
  const [, errors] = withLogged("error", () =>
    BookEntry.getOpdsEntryForBook(makeTestBook(), true, "fil", undefined)
  );
  assertEquals(errors, []);
});

Deno.test("opds - entry contains expected artifact links", () => {
  const xml = BookEntry.getOpdsEntryForBook(makeTestBook(), false, "", undefined);
  assertStringIncludes(
    xml,
    `href="https://api.bloomlibrary.org/v1/fs/upload/${kTestBookId}/${titleInTheBaseUrl}.pdf"`
  );
  assertStringIncludes(
    xml,
    `href="https://api.bloomlibrary.org/v1/fs/harvest/${kTestBookId}/epub/${titleInTheBaseUrl}.epub"`
  );
  // no bloomPUBVersion on the fixture, so the old .bloomd extension
  assertStringIncludes(
    xml,
    `href="https://api.bloomlibrary.org/v1/fs/harvest/${kTestBookId}/${titleInTheBaseUrl}.bloomd"`
  );
  assertStringIncludes(
    xml,
    `href="https://bloomlibrary.org/player/${kTestBookId}"`
  );
  assertStringIncludes(
    xml,
    `href="https://bloomlibrary.org/book/${kTestBookId}"`
  );
  // harvester-produced thumbnail (harvested after Feb 2020)
  assertStringIncludes(
    xml,
    `href="https://api.bloomlibrary.org/v1/fs/harvest/${kTestBookId}/thumbnails/thumbnail-256.png?version=`
  );
});

Deno.test("opds - filename survives a baseUrl ending in an encoded slash", () => {
  // Real book records' baseUrl typically ends in %2f (an encoded trailing
  // slash). getBookFileName decodes it to a real "/", so the filename
  // extraction must strip the trailing slash before taking the last segment,
  // or the generated links get an empty filename (e.g. ".../uploader/.pdf").
  const book = makeTestBook();
  book.baseUrl = `https://s3.amazonaws.com/BloomLibraryBooks/uploader/${titleInTheBaseUrl}%2f`;
  const xml = BookEntry.getOpdsEntryForBook(book, false, "", undefined);
  assertStringIncludes(
    xml,
    `href="https://api.bloomlibrary.org/v1/fs/upload/${kTestBookId}/${titleInTheBaseUrl}.pdf"`
  );
  assertStringIncludes(
    xml,
    `href="https://api.bloomlibrary.org/v1/fs/harvest/${kTestBookId}/epub/${titleInTheBaseUrl}.epub"`
  );
});

Deno.test("opds - referrer tag is propagated to links", () => {
  const xml = BookEntry.getOpdsEntryForBook(
    makeTestBook(),
    false,
    "",
    referrerSuffix("example tag")
  );
  assertStringIncludes(xml, "ref=example%20tag");
});

Deno.test("opds - no PDF link when the artifact does not exist", () => {
  const book = makeTestBook();
  book.show.pdf.exists = false;
  const xml = BookEntry.getOpdsEntryForBook(book, false, "", undefined);
  assert(!xml.includes(`title="PDF"`));
});

Deno.test("opds - user opinion beats harvester opinion", () => {
  const book = makeTestBook();
  book.show.epub = { harvester: true, user: false };
  const xml = BookEntry.getOpdsEntryForBook(book, false, "", undefined);
  assert(!xml.includes(`title="ePUB"`));
});

Deno.test("opds - title selection honors desiredLang via allTitles", () => {
  const xml = BookEntry.getOpdsEntryForBook(makeTestBook(), false, "fil", undefined);
  assertStringIncludes(xml, "<title>Ang Buwan at ang Sombrero</title>");
  const xmlNoLang = BookEntry.getOpdsEntryForBook(makeTestBook(), false, "", undefined);
  assertStringIncludes(xmlNoLang, "<title>my main title</title>");
});

Deno.test("opds - topic tag becomes a lowercased subject element", () => {
  const book = makeTestBook();
  book.tags = ["topic:Dogs", "computedLevel:3"];
  const xml = BookEntry.getOpdsEntryForBook(book, false, "", undefined);
  assertStringIncludes(xml, "<subject>dogs</subject>");
});

Deno.test("opds - level element uses level: tag, falling back to computedLevel:", () => {
  const book = makeTestBook();
  book.tags = ["level:1"];
  assertStringIncludes(
    BookEntry.getOpdsEntryForBook(book, false, "", undefined),
    `<level>${getLevelText(1)}</level>`
  );

  book.tags = ["computedLevel:2"];
  assertStringIncludes(
    BookEntry.getOpdsEntryForBook(book, false, "", undefined),
    `<level>${getLevelText(2)}</level>`
  );

  // level wins over computedLevel
  book.tags = ["level:3", "computedLevel:4"];
  assertStringIncludes(
    BookEntry.getOpdsEntryForBook(book, false, "", undefined),
    `<level>${getLevelText(3)}</level>`
  );

  // if there's no level or computedLevel, don't include the entry
  book.tags = ["topic:Dogs"];
  assert(!BookEntry.getOpdsEntryForBook(book, false, "", undefined).includes("<level>"));
});

Deno.test("opds - hreflang attributes appear only when langTag is known", () => {
  const book = makeTestBook();
  let xml = BookEntry.getOpdsEntryForBook(book, false, "", undefined);
  assert(!xml.includes("hreflang"));

  book.show.pdf.langTag = "fr";
  book.show.epub.langTag = "fr";
  xml = BookEntry.getOpdsEntryForBook(book, false, "", undefined);
  assertStringIncludes(xml, `hreflang="fr"`);
});

Deno.test("opds - getNumberValueFromTags parses numbers, non-numbers, and missing tags", () => {
  const tags = ["level:1", "computedLevel:0", "topic:Dogs"];
  assertEquals(getNumberValueFromTags(tags, "level:"), 1);
  assertEquals(getNumberValueFromTags(tags, "computedLevel:"), 0);
  assert(Number.isNaN(getNumberValueFromTags(tags, "topic:")));
  assertEquals(getNumberValueFromTags(tags, "prefixNotPresent:"), undefined);
});

Deno.test("opds - root catalog offers epub and all-books subsections", async () => {
  const xml = await Catalog.getCatalog(
    "https://api.bloomlibrary.org/v1/opds",
    {},
    undefined,
    true // skipServerElementsForFastTesting
  );
  assertStringIncludes(xml, "<title>ePUB books organized by language</title>");
  assertStringIncludes(xml, "<title>All books organized by language</title>");
  assertStringIncludes(xml, "YOU SHOULD GET A KEY FROM US ASAP");
  assertStringIncludes(
    xml,
    `href="https://api.bloomlibrary.org/v1/opds?epub=true&amp;organizeby=language"`
  );
});

Deno.test("opds - language catalog without a key still renders (fast test mode)", async () => {
  const xml = await Catalog.getCatalog(
    "https://api.bloomlibrary.org/v1/opds",
    { lang: "fr", minimalnavlinks: true },
    undefined,
    true // skipServerElementsForFastTesting
  );
  assertStringIncludes(xml, "<feed");
  assertStringIncludes(xml, "<title>Bloom Library Books</title>");
  // minimalnavlinks: no self/start/up links
  assert(!xml.includes(`rel="self"`));
});

// --- ported from the Azure catalog.test.ts / apiAccount.test.ts ---

import { getApiAccount } from "../opds/apiAccount.ts";
import BloomParseServer from "../_shared/BloomParseServer.ts";
import { Environment } from "../_shared/utils.ts";
import { testRequiringSecrets } from "./testSecrets.ts";

// offline: getCatalog with skipServerElementsForFastTesting
async function makeCatalog(params: Record<string, unknown>, requiresServer = false) {
  return await Catalog.getCatalog(
    "https://example.org",
    params as any,
    undefined,
    !requiresServer
  );
}

// the href of the feed's rel="self" link (the equivalent of the Azure tests'
// feed/link[@rel="self"]/@href xpath)
function selfHref(xml: string): string {
  const match = /<link rel="self" href="([^"]*)"/.exec(xml);
  return match ? match[1] : "";
}

Deno.test("opds - self link carries the epub param only when set", async () => {
  assertStringIncludes(selfHref(await makeCatalog({ epub: true })), "epub=true");
  // since "all" artifact types is the default, we don't want to list it when it is chosen
  assert(!selfHref(await makeCatalog({ epub: false })).includes("epub="));
  assert(!selfHref(await makeCatalog({})).includes("epub="));
});

Deno.test("opds - self link carries the organizeby param", async () => {
  assertStringIncludes(
    selfHref(await makeCatalog({ epub: true, organizeby: "language" })),
    "organizeby=language"
  );
});

Deno.test("opds - self link carries the apiAccount key param only when present", async () => {
  assertStringIncludes(
    selfHref(await makeCatalog({ key: "pat@example.com:123abcd" })),
    "key=pat%40example.com%3A123abcd"
  );
  assert(!selfHref(await makeCatalog({})).includes("key="));
});

Deno.test("opds - self link carries the lang param", async () => {
  assertStringIncludes(
    selfHref(await makeCatalog({ organizeby: "language", lang: "fr" })),
    "lang=fr"
  );
});

Deno.test("opds - api key: 401 if no key at all", async () => {
  assertEquals((await getApiAccount("")).resultCode, 401);
});

Deno.test("opds - api key: 403 with format hint for a key with no colon", async () => {
  // A colon-less key is malformed; the guard should short-circuit to the
  // format-hint 403 without ever reaching the parse server.
  const result = await getApiAccount("nocolon");
  assertEquals(result.resultCode, 403);
  assertStringIncludes(result.errorMessage ?? "", "Keys are of the form");
});

Deno.test("opds - api key: 503 if parse server cannot be reached", async () => {
  const unreachable = {
    getApiAccount: () =>
      Promise.reject(new Error("pretend problem talking to Parse Server")),
  };
  const result = await getApiAccount("pat@example.com:123abcd", unreachable);
  assertEquals(result.resultCode, 503);
  assertStringIncludes(result.errorMessage ?? "", "pretend problem");
});

// --- live tests; skipped unless the relevant env vars are present ---

const kProdParseSecrets = ["BLOOM_PARSE_APP_ID_PROD"];
const kDevCatalogServiceSecrets = [
  "BLOOM_PARSE_APP_ID_DEV",
  "BLOOM_PARSE_CATALOG_SERVICE_PASSWORD",
];

testRequiringSecrets({
  name: "opds - live: language facets are consolidated by isoCode",
  secrets: kProdParseSecrets,
  fn: async () => {
    Catalog.DefaultEmbargoDays = 0;
    const xml = await Catalog.getCatalog("https://base-url-for-unit-test", {
      organizeby: "language",
    });
    // does not list the same language (by isoCode) twice
    assertEquals((xml.match(/iso="fr"/g) ?? []).length, 1);
    // uses the name that is most commonly used among duplicates
    assertStringIncludes(xml, 'title="français"');
    // adds up the usages of the duplicate languages
    const atMost = /iso="fr"[\s\S]*?atMost="(\d+)"/.exec(xml);
    assert(atMost && parseInt(atMost[1]) > 800, "fr atMost should be > 800");
    // has a reasonable number of language facets overall
    const facetCount = (xml.match(/opds:facetGroup="Languages"/g) ?? []).length;
    assert(facetCount >= 500, `only ${facetCount} language facets`);
  },
});

testRequiringSecrets({
  name: "opds - live: the first page of the Tok Pisin ePUB feed is a full page of Tok Pisin ePUBs",
  secrets: kProdParseSecrets,
  fn: async () => {
    // Most Tok Pisin books have no Tok Pisin ePUB, so a page of Tok Pisin
    // books would hold few or none. Production Parse has 17 Tok Pisin ePUBs
    // (December 2026), so a page of 5 can be full.
    Catalog.DefaultEmbargoDays = 0;
    const xml = await Catalog.getCatalog(
      "https://base-url-for-unit-test/v1/opds",
      { lang: "tpi", epub: true, minimalnavlinks: true },
      undefined,
      false,
      5
    );
    assertEquals((xml.match(/<entry>/g) ?? []).length, 5);
    assertEquals((xml.match(/\/epub\//g) ?? []).length, 5);
    assertStringIncludes(xml, `rel="next"`);
  },
});

testRequiringSecrets({
  name: "opds - live: the query keeps exactly the books getReasonToLeaveOut keeps",
  secrets: kProdParseSecrets,
  fn: async () => {
    // Every French book past the embargo, filtered once by Parse with the feed's conditions and
    // once by getReasonToLeaveOut, one by one. French has ePUBs with no langTag whose
    // book's first language is French (17 in December 2026), which only the
    // "langPointers.0" condition keeps.
    const parseServer = new BloomParseServer(Environment.PRODUCTION);
    const ids = (books: any[]) => books.map((book) => book.objectId).sort();
    const all = await parseServer.getBooksForCatalog("fr", undefined, 0, 0, 100000, []);
    for (const epub of [false, true]) {
      const kept = await parseServer.getBooksForCatalog(
        "fr", undefined, 0, 0, 100000,
        BookEntry.getCatalogConditions(epub, "fr")
      );
      const listed = booksTheFeedLists(all, "fr", epub);
      assert(listed.length > 0, `epub=${epub}`);
      assert(listed.length < all.length, `epub=${epub}`);
      assertEquals(ids(kept), ids(listed), `epub=${epub}`);
    }
  },
});

testRequiringSecrets({
  name: "opds - live: tag query returns a bounded set of books",
  secrets: kProdParseSecrets,
  fn: async () => {
    Catalog.DefaultEmbargoDays = 0;
    const xml = await Catalog.getCatalog("https://base-url-for-unit-test", {
      tag: "list:SEL",
      minimalnavlinks: true,
    } as any);
    const entryCount = (xml.match(/<entry>/g) ?? []).length;
    assert(entryCount >= 59, `only ${entryCount} entries`);
    assert(entryCount <= 300, `${entryCount} entries; are we getting ALL books?`);
  },
});

testRequiringSecrets({
  name: "opds - live: bogus api key gives 403",
  secrets: kDevCatalogServiceSecrets,
  fn: async () => {
    assertEquals(
      (
        await getApiAccount(
          "bogus",
          new BloomParseServer(Environment.DEVELOPMENT)
        )
      ).resultCode,
      403
    );
  },
});

testRequiringSecrets({
  name: "opds - live: finds the unit-test account on dev server",
  secrets: [
    ...kDevCatalogServiceSecrets,
    "BLOOM_PARSE_API_ACCOUNT_OBJECT_ID_UNIT_TEST",
  ],
  fn: async () => {
    const answer = await getApiAccount(
      `unit-test@example.com:${Deno.env.get(
        "BLOOM_PARSE_API_ACCOUNT_OBJECT_ID_UNIT_TEST"
      )}`,
      new BloomParseServer(Environment.DEVELOPMENT)
    );
    assertEquals(answer.errorMessage, undefined);
    assertEquals(answer.resultCode, 0);
    assert(answer.account);
    // undefined means default. This is different from 0, which means no embargo.
    assertEquals(answer.account!.embargoDays, undefined);
    assertEquals(answer.account!.user.username, "unit-test@example.com");
    assertEquals(answer.account!.referrerTag, "unit-test-account");
  },
});

// --- paging (offline: a fake Parse server answers the catalog's queries) ---

import {
  getApiBaseUrl,
  kBooksPerQuery,
  kDefaultOpdsPageSize,
  OPDS_PAGE_SIZE,
  readOpdsPageSize,
} from "../opds/catalog.ts";
import { parsePageParam, readCatalogParams } from "../opds/params.ts";
import {
  fsBucketForBook,
  kUploadBucketBaseUrlPattern,
} from "../_shared/buckets.ts";
import {
  getHarvesterBaseUrl,
  getThumbnailUrl,
  getUploadBaseUrl,
} from "../opds/fsLinks.ts";

// Enough books for two full pages and a partial third. Titles repeat (every
// tenth book shares one), so an order by title alone would leave ties.
// The paging tests page with this size; production uses OPDS_PAGE_SIZE.
const kTestPageSize = 50;

const kFakeBookCount = kTestPageSize * 2 + 7;
const kFakeBooks = Array.from({ length: kFakeBookCount }, (_, i) => {
  const book = makeTestBook();
  // objectIds that do not sort the same way as the books were made
  book.objectId = `id${String((i * 7919) % 100000).padStart(5, "0")}`;
  book.bookInstanceId = `instance-${book.objectId}`;
  book.title = `title ${String(i % (kFakeBookCount / 10)).padStart(4, "0")}`;
  book.allTitles = undefined;
  return book;
});

// Whether `book` meets the conditions that a catalog query passes in its
// `where.$and` (from BookEntry.getCatalogConditions), the way Parse's MongoDB
// evaluates them: a dotted key reaches into objects and array elements, a
// condition on an array is met by any of its elements, and a null in $in
// matches a missing value too. The conditions getBooksForCatalog adds itself
// (the embargo, the feed's language or tag) are not modelled: the fake books
// all meet them.
function meetsCatalogConditions(book: any, where: Record<string, any>): boolean {
  return meetsConditions(book, { $and: where.$and ?? [] });
}

function meetsConditions(book: any, where: Record<string, any>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "$or") {
      return condition.some((c: any) => meetsConditions(book, c));
    }
    if (key === "$and") {
      return condition.every((c: any) => meetsConditions(book, c));
    }
    const value = key.split(".").reduce((v: any, part) => v?.[part], book);
    // the value, or each element of an array value, as MongoDB matches them
    const values = Array.isArray(value) ? value : [value ?? null];
    if (condition === null || typeof condition !== "object") {
      return values.includes(condition);
    }
    return Object.entries(condition).every(([op, operand]: [string, any]) => {
      switch (op) {
        case "$ne":
          return !values.includes(operand);
        case "$exists":
          return (value !== undefined) === operand;
        case "$in":
          return values.some((v) => operand.includes(v));
        case "$nin":
          return !values.some((v) => operand.includes(v));
        case "$regex":
          return values.some(
            (v) => typeof v === "string" && new RegExp(operand).test(v)
          );
        case "$inQuery":
          // the fake books' languages are inline, not pointers
          if (operand.className !== "language") {
            throw new Error(`the fake Parse does not know ${operand.className}`);
          }
          return values.some(
            (v) => v !== null && meetsConditions(v, operand.where)
          );
        default:
          throw new Error(`the fake Parse does not know ${op}`);
      }
    });
  });
}

// `book` as Parse sends it when a query names the fields it wants in `keys`:
// those fields, a dotted one reaching into the elements of an array, and the
// few that Parse always sends. Without `keys`, the whole book.
function withOnlyKeys(book: any, keys: string | undefined): any {
  if (keys === undefined) return book;
  const kept: any = {};
  for (const key of ["objectId", "createdAt", "updatedAt", ...keys.split(",")]) {
    const [field, subfield] = key.split(".");
    if (book[field] === undefined) continue;
    kept[field] = subfield
      ? book[field].map((item: any) => ({ [subfield]: item[subfield] }))
      : book[field];
  }
  return kept;
}

// Stands in for Parse's books and language queries while `fn` runs, with
// `options.books` as the books table (by default kFakeBooks). The books query
// keeps the books that meet the feed's conditions (see
// meetsCatalogConditions), with the fields it asks for. The language
// query finds no languages unless `options.languages` answers it instead, and
// the books query answers after `options.booksDelayMs`, if given. Like
// MongoDB, it sorts by the keys in `order` and breaks remaining ties in an
// arbitrary order that differs from one query to the next, so a page order
// that is not unique shows up as repeated or missing books. Returns the
// parameters of the books queries it answered (Parse's POST-as-GET body).
async function withFakeParse(
  fn: () => Promise<void>,
  options: {
    books?: any[];
    languages?: () => Response;
    booksDelayMs?: number;
  } = {}
): Promise<Record<string, any>[]> {
  const books = options.books ?? kFakeBooks;
  const bookQueries: Record<string, any>[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/classes/language")) {
      return Promise.resolve(
        options.languages?.() ?? Response.json({ results: [] })
      );
    }
    if (!url.pathname.endsWith("/classes/books")) {
      throw new Error(`unexpected fetch in a paging test: ${url}`);
    }
    const query = JSON.parse(String(init?.body));
    bookQueries.push(query);
    const where = JSON.parse(query.where);
    const keys = String(query.order ?? "")
      .split(",")
      .filter((k: string) => k);
    const shuffled = books
      .filter((book) => meetsCatalogConditions(book, where))
      .map((book) => ({ book, tieBreak: Math.random() }))
      .sort((a, b) => a.tieBreak - b.tieBreak)
      .map((x) => x.book);
    const sorted = shuffled.sort((a, b) => {
      for (const key of keys) {
        if (a[key] < b[key]) return -1;
        if (a[key] > b[key]) return 1;
      }
      return 0;
    });
    const skip = Number(query.skip ?? 0);
    const limit = Number(query.limit ?? 100);
    const response = Response.json({
      results: sorted
        .slice(skip, skip + limit)
        .map((book) => withOnlyKeys(book, query.keys)),
    });
    return options.booksDelayMs === undefined
      ? Promise.resolve(response)
      : new Promise((resolve) =>
          setTimeout(() => resolve(response), options.booksDelayMs)
        );
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
  return bookQueries;
}

async function getPage(
  params: Record<string, unknown>,
  pageSize = kTestPageSize
): Promise<string> {
  return await Catalog.getCatalog(
    "https://example.org/v1/opds",
    params as any,
    undefined,
    false,
    pageSize
  );
}

function entryIds(xml: string): string[] {
  return [...xml.matchAll(/<id>(instance-[^<]*)<\/id>/g)].map((m) => m[1]);
}

function linkHref(xml: string, rel: string): string | undefined {
  const match = new RegExp(`<link rel="${rel}" href="([^"]*)"`).exec(xml);
  return match ? match[1] : undefined;
}

Deno.test("opds - paging: pages hold at most the page size of books, in order, each book once", async () => {
  const pages: string[] = [];
  const queries = await withFakeParse(async () => {
    for (let page = 1; page <= 3; page++) {
      pages.push(await getPage({ lang: "en", page }));
    }
  });

  assertEquals(
    pages.map((xml) => entryIds(xml).length),
    [kTestPageSize, kTestPageSize, 7]
  );
  // Page 2 starts where page 1 ended, and the pages together are every
  // book exactly once, in title-then-objectId order.
  const expected = [...kFakeBooks]
    .sort((a, b) =>
      a.title === b.title
        ? a.objectId < b.objectId ? -1 : 1
        : a.title < b.title ? -1 : 1
    )
    .map((book) => book.bookInstanceId);
  assertEquals(pages.flatMap(entryIds), expected);

  // The paging is done in the Parse query, never by loading every book.
  assertEquals(
    queries.map((q) => [q.skip, q.limit, q.order]),
    [1, 2, 3].map((page) => [
      (page - 1) * kTestPageSize,
      kTestPageSize + 1,
      "title,objectId",
    ])
  );
});

Deno.test("opds - paging: next only while more remain, previous after the first page", async () => {
  let page1 = "", page2 = "", page3 = "", page4 = "";
  await withFakeParse(async () => {
    page1 = await getPage({ lang: "en" }); // no page param means page 1
    page2 = await getPage({ lang: "en", page: 2 });
    page3 = await getPage({ lang: "en", page: 3 });
    page4 = await getPage({ lang: "en", page: 4 }); // past the end
  });
  const base = "https://example.org/v1/opds?lang=en";

  assertEquals(linkHref(page1, "first"), base);
  assertEquals(linkHref(page1, "previous"), undefined);
  assertEquals(linkHref(page1, "next"), `${base}&amp;page=2`);

  assertEquals(linkHref(page2, "first"), base);
  assertEquals(linkHref(page2, "previous"), base);
  assertEquals(linkHref(page2, "next"), `${base}&amp;page=3`);

  // the last page has no next
  assertEquals(linkHref(page3, "previous"), `${base}&amp;page=2`);
  assertEquals(linkHref(page3, "next"), undefined);

  assertEquals(entryIds(page4).length, 0);
  assertEquals(linkHref(page4, "next"), undefined);
  assertEquals(linkHref(page4, "previous"), `${base}&amp;page=3`);
});

Deno.test("opds - paging: a feed that fits on one page has no next or previous", async () => {
  let xml = "";
  await withFakeParse(async () => {
    xml = await getPage({ lang: "en" });
  }, { books: kFakeBooks.slice(0, kTestPageSize) }); // exactly one full page
  assertEquals(entryIds(xml).length, kTestPageSize);
  assertEquals(linkHref(xml, "next"), undefined);
  assertEquals(linkHref(xml, "previous"), undefined);
  assertEquals(linkHref(xml, "first"), "https://example.org/v1/opds?lang=en");
});

Deno.test("opds - paging: links carry every other parameter and the self link's type", async () => {
  let xml = "";
  await withFakeParse(async () => {
    xml = await getPage({
      lang: "fr",
      tag: "list:SEL",
      src: "dev",
      epub: false, // the default, so it is left out like on the self link
      organizeby: "language",
      key: "pat@example.com:123abcd",
      ref: "partner tag",
      page: 2,
    });
  });
  const params =
    "lang=fr&amp;tag=list%3ASEL&amp;src=dev&amp;organizeby=language" +
    "&amp;key=pat%40example.com%3A123abcd&amp;ref=partner%20tag";
  const base = `https://example.org/v1/opds?${params}`;
  assertEquals(linkHref(xml, "self"), `${base}&amp;page=2`);
  assertEquals(linkHref(xml, "first"), base);
  assertEquals(linkHref(xml, "previous"), base);
  assertEquals(linkHref(xml, "next"), `${base}&amp;page=3`);

  const selfType = /<link rel="self" href="[^"]*" (type="[^"]*")/.exec(xml)![1];
  for (const rel of ["first", "previous", "next"]) {
    assertStringIncludes(
      xml,
      `<link rel="${rel}" href="${linkHref(xml, rel)}" ${selfType}/>`
    );
  }
});

Deno.test("opds - paging: minimalnavlinks keeps the paging links", async () => {
  let xml = "";
  await withFakeParse(async () => {
    xml = await getPage({ tag: "list:SEL", minimalnavlinks: true });
  });
  assertEquals(linkHref(xml, "self"), undefined);
  assertEquals(
    linkHref(xml, "next"),
    "https://example.org/v1/opds?tag=list%3ASEL&amp;minimalnavlinks=true&amp;page=2"
  );
});

Deno.test("opds - paging: the root and the language list are not paged", async () => {
  const root = await makeCatalog({ page: 3 });
  assert(!root.includes("page="));
  assert(!root.includes(`rel="next"`));

  let languages = "";
  const queries = await withFakeParse(async () => {
    languages = await getPage({ organizeby: "language", page: 2 });
  });
  assertEquals(queries.length, 0); // no books queried
  assert(!languages.includes(`rel="next"`));
});

// --- paging: the feed's conditions are in the Parse query ---

// Fake books, one for each [show.epub, first language] pair in `shapes`, in
// that order of title. Each book's languages are that language and "en".
function makeEpubBooks(shapes: [unknown, string][]): any[] {
  return shapes.map(([epub, firstLang], i) => {
    const book = makeTestBook();
    book.objectId = `ep${String(i).padStart(8, "0")}`;
    book.bookInstanceId = `instance-${book.objectId}`;
    book.title = `title ${String(i).padStart(4, "0")}`;
    book.allTitles = undefined;
    book.show = { ...book.show, epub };
    book.langPointers = [firstLang, "en"].map((isoCode) => ({ isoCode }));
    return book;
  });
}

// The books that a feed in `lang` (ePUB-only or not) lists, as getReasonToLeaveOut
// decides them one by one, in the feed's order.
function booksTheFeedLists(books: any[], lang: string, epub: boolean): any[] {
  return books.filter(
    (book) => BookEntry.getReasonToLeaveOut(book, epub, lang) === undefined
  );
}

function instanceIds(books: any[]): string[] {
  return books.map((book) => book.bookInstanceId);
}

// Every page of a feed, following its next links from page 1.
async function getAllPages(
  params: Record<string, unknown>,
  pageSize: number
): Promise<string[]> {
  const pages: string[] = [];
  do {
    pages.push(await getPage({ ...params, page: pages.length + 1 }, pageSize));
  } while (linkHref(pages[pages.length - 1], "next"));
  return pages;
}

Deno.test("opds - paging: an ePUB feed's query keeps every book that getReasonToLeaveOut keeps", async () => {
  // Each way the ePUB checks of getReasonToLeaveOut can decide, so that the
  // query neither loses a book the feed should list nor keeps one it should not.
  const shapes: [unknown, string][] = [
    [{ harvester: true, langTag: "tpi" }, "en"], // shown: its ePUB is in tpi
    [{ harvester: true, langTag: "en" }, "tpi"], // not: its ePUB is in en
    [{ harvester: false, langTag: "tpi" }, "tpi"], // not: the harvester hid it
    [{ harvester: false, librarian: true, langTag: "tpi" }, "tpi"], // shown: the librarian outranks the harvester
    [{ harvester: true, librarian: false, langTag: "tpi" }, "tpi"], // not
    [{ harvester: false, librarian: false, user: true, langTag: "tpi" }, "tpi"], // shown: the user outranks both
    [{ harvester: true, librarian: true, user: false, langTag: "tpi" }, "tpi"], // not
    [{ exists: false, harvester: true, user: true, langTag: "tpi" }, "tpi"], // not: there is no ePUB
    [{ langTag: "tpi" }, "tpi"], // not: nobody has said to show it
    [undefined, "tpi"], // not: no ePUB settings at all
    [false, "tpi"], // not
    [{ harvester: true }, "tpi"], // shown: no langTag, and the book's first language is tpi
    [{ harvester: true }, "en"], // not: no langTag, and the book's first language is en
    [{ harvester: true, langTag: "" }, "tpi"], // shown: an empty langTag counts as none
    [{ harvester: true, langTag: null }, "tpi"], // shown: so does a null one
    [{ harvester: true, langTag: null }, "en"], // not
  ];
  const books = makeEpubBooks(shapes);
  const expected = instanceIds(booksTheFeedLists(books, "tpi", true));
  assertEquals(expected, [0, 3, 5, 11, 13, 14].map((i) => books[i].bookInstanceId));

  for (const pageSize of [2, 100]) {
    let pages: string[] = [];
    await withFakeParse(async () => {
      pages = await getAllPages({ lang: "tpi", epub: true }, pageSize);
    }, { books });
    assertEquals(pages.flatMap(entryIds), expected, `page size ${pageSize}`);
  }
});

Deno.test("opds - paging: every page but the last is full when the feed leaves books out (lang=tpi, and lang=tpi&epub=true)", async () => {
  // Each way getReasonToLeaveOut can leave a book out, interleaved with books
  // it keeps. The query must leave each kind out: a book it let through would
  // be listed (with an error in the log), and one in no known bucket would
  // make a short page.
  const kinds: [string, (book: any) => void][] = [
    ["listed", () => {}],
    ["draft", (book) => (book.draft = true)],
    ["unharvested", (book) => (book.harvestState = "New")],
    ["listed: internetLimits null", (book) => (book.internetLimits = null)],
    ["restricted", (book) => (book.internetLimits = { countries: ["xx"] })],
    ["listed: internetLimits false", (book) => (book.internetLimits = false)],
    ["awaiting review", (book) => book.tags.push("system:Incoming")],
    ["no baseUrl", (book) => delete book.baseUrl],
    ["unknown bucket", (book) => (book.baseUrl = "https://s3.amazonaws.com/OtherBucket/x/")],
    ["ePUB hidden", (book) => (book.show.epub = { harvester: false, langTag: "tpi" })],
    ["ePUB in en", (book) => (book.show.epub = { harvester: true, langTag: "en" })],
    ["ePUB with no langTag, first language en", (book) => {
      book.show.epub = { harvester: true };
      book.langPointers.reverse();
    }],
  ];
  const books = makeEpubBooks(
    Array.from({ length: kinds.length * 4 }, () => [{ harvester: true, langTag: "tpi" }, "tpi"])
  );
  books.forEach((book, i) => kinds[i % kinds.length][1](book));

  for (const epub of [false, true]) {
    const expected = instanceIds(booksTheFeedLists(books, "tpi", epub));
    // the feed leaves out books of every kind not marked "listed"
    assertEquals(expected.length, epub ? 12 : 24);
    for (const pageSize of [3, 5]) {
      let pages: string[] = [];
      await withFakeParse(async () => {
        pages = await getAllPages({ lang: "tpi", epub }, pageSize);
      }, { books });
      const message = `epub=${epub}, page size ${pageSize}`;
      assertEquals(pages.flatMap(entryIds), expected, message);
      assertEquals(
        pages.slice(0, -1).map((xml) => entryIds(xml).length),
        pages.slice(0, -1).map(() => pageSize),
        message
      );
    }
  }
});

Deno.test("opds - paging: an ePUB feed with only a tag takes ePUBs in any language", async () => {
  const books = makeEpubBooks([
    [{ harvester: true, langTag: "tpi" }, "tpi"],
    [{ harvester: true, langTag: "en" }, "tpi"],
    [{ harvester: true }, "fr"],
    [{ harvester: false, langTag: "en" }, "en"],
  ]);
  let pages: string[] = [];
  await withFakeParse(async () => {
    pages = await getAllPages({ tag: "list:SEL", epub: true }, 2);
  }, { books });
  assertEquals(
    pages.map(entryIds),
    [[books[0].bookInstanceId, books[1].bookInstanceId], [books[2].bookInstanceId]]
  );
});

Deno.test("opds - paging: a feed that is not ePUB-only lists books with no ePUB to show", async () => {
  const books = makeEpubBooks([
    [{ harvester: false, langTag: "tpi" }, "tpi"],
    [undefined, "tpi"],
    [{ harvester: true, langTag: "en" }, "tpi"],
  ]);
  let xml = "";
  await withFakeParse(async () => {
    xml = await getPage({ lang: "tpi" });
  }, { books });
  assertEquals(entryIds(xml), books.map((book) => book.bookInstanceId));
});

Deno.test("opds - paging: parsePageParam accepts only whole numbers from 1", () => {
  assertEquals(parsePageParam("1"), 1);
  assertEquals(parsePageParam(" 12 "), 12);
  for (const bad of ["", "0", "-1", "1.5", "two", "1e3", "99999999999999999999"]) {
    assertEquals(parsePageParam(bad), undefined, `"${bad}"`);
  }
});

Deno.test("opds - fs links are based on the feed URL up to /v1, else on the public API", () => {
  assertEquals(
    getApiBaseUrl("https://api.bloomlibrary.org/v1/opds"),
    "https://api.bloomlibrary.org/v1"
  );
  assertEquals(
    getApiBaseUrl("http://127.0.0.1:54321/functions/v1/opds"),
    "http://127.0.0.1:54321/functions/v1"
  );
  // a direct call, not through the worker: the edge runtime's path is just /opds
  assertEquals(getApiBaseUrl("http://localhost:8000/opds"), "https://api.bloomlibrary.org/v1");
  // "v1" inside another segment is not the API version
  assertEquals(getApiBaseUrl("https://hostv1.example.org/opds"), "https://api.bloomlibrary.org/v1");
});

Deno.test("opds - a failed Parse query fails the request even while the other query is still running", async () => {
  await withFakeParse(
    async () => {
      await assertRejects(() => getPage({ lang: "en" }), Error, "languages");
    },
    {
      languages: () => new Response("down", { status: 503 }),
      // the books query answers only after the language query has failed
      booksDelayMs: 50,
    }
  );
});

// --- reading the query string ---

function read(query: string) {
  return readCatalogParams(new URLSearchParams(query));
}

Deno.test("opds - params: each parameter is read as its own type", () => {
  assertEquals(
    read(
      "lang=fr&tag=list:SEL&key=pat@example.com:1&ref=r&organizeby=language&epub=true&minimalnavlinks=0&src=DEV&page=3"
    ),
    {
      params: {
        lang: "fr",
        tag: "list:SEL",
        key: "pat@example.com:1",
        ref: "r",
        organizeby: "language",
        epub: true,
        minimalnavlinks: false,
        src: Environment.DEVELOPMENT,
        page: 3,
      },
    }
  );
  // absent parameters stay unset
  assertEquals(read(""), {
    params: {
      lang: undefined,
      tag: undefined,
      key: undefined,
      ref: undefined,
      organizeby: undefined,
      epub: undefined,
      minimalnavlinks: undefined,
    },
  });
});

Deno.test("opds - params: an unknown src is refused; an empty one means the default", () => {
  for (const src of ["staging", "production", "prod2"]) {
    const result = read(`lang=fr&src=${src}`);
    assert("error" in result, src);
    assertStringIncludes(result.error, "src must be");
  }
  const empty = read("lang=fr&src=");
  assert("params" in empty);
  assertEquals(empty.params.src, undefined);
  for (const [src, env] of [
    ["prod", Environment.PRODUCTION],
    ["Prod", Environment.PRODUCTION],
    ["dev", Environment.DEVELOPMENT],
    ["unit-test", Environment.UNITTEST],
  ]) {
    const result = read(`src=${src}`);
    assert("params" in result, src);
    assertEquals(result.params.src, env);
  }
});

Deno.test("opds - params: a bad page is refused", () => {
  const result = read("lang=fr&page=0");
  assert("error" in result);
  assertStringIncludes(result.error, "page must be");
});

// --- links to book files ---

function bookIn(bucketFolder: string): any {
  const book = makeTestBook();
  book.baseUrl = `https://s3.amazonaws.com/${bucketFolder}/uploader%2fguid%2fMy+Book%2f`;
  return book;
}

Deno.test("opds - fs links: a book's buckets follow the upload bucket its baseUrl is in", () => {
  const prod = bookIn("BloomLibraryBooks");
  assertEquals(getUploadBaseUrl(prod), `https://api.bloomlibrary.org/v1/fs/upload/${kTestBookId}`);
  assertEquals(getHarvesterBaseUrl(prod), `https://api.bloomlibrary.org/v1/fs/harvest/${kTestBookId}`);

  const dev = bookIn("BloomLibraryBooks-Sandbox");
  assertEquals(getUploadBaseUrl(dev, "https://x.org/v1"), `https://x.org/v1/fs/dev-upload/${kTestBookId}`);
  assertEquals(getHarvesterBaseUrl(dev, "https://x.org/v1"), `https://x.org/v1/fs/dev-harvest/${kTestBookId}`);
});

Deno.test("opds - fs links: the query's baseUrl pattern matches where a bucket is found", () => {
  for (const folder of [
    "BloomLibraryBooks",
    "SomeOtherBucket",
  ]) {
    const { baseUrl } = bookIn(folder);
    assertEquals(
      new RegExp(kUploadBucketBaseUrlPattern).test(baseUrl),
      fsBucketForBook(baseUrl, false) !== undefined,
      folder
    );
  }
});

Deno.test("opds - fs links: none for an unknown bucket, a missing baseUrl, or an unharvested book", () => {
  const unknown = bookIn("SomeOtherBucket");
  assertEquals(getUploadBaseUrl(unknown), undefined);
  assertEquals(getHarvesterBaseUrl(unknown), undefined);
  assertEquals(getThumbnailUrl(unknown), undefined);

  const noBaseUrl = makeTestBook();
  noBaseUrl.baseUrl = undefined;
  assertEquals(getUploadBaseUrl(noBaseUrl), undefined);
  assertEquals(getHarvesterBaseUrl(noBaseUrl), undefined);

  const unharvested = bookIn("BloomLibraryBooks");
  unharvested.harvestState = "New";
  assertEquals(getHarvesterBaseUrl(unharvested), undefined);
  // the thumbnail then comes from the upload
  assertEquals(
    getThumbnailUrl(unharvested),
    `https://api.bloomlibrary.org/v1/fs/upload/${kTestBookId}/thumbnail-256.png?version=${unharvested.updatedAt}`
  );
});

// --- feeds that Azure got wrong ---

Deno.test("opds - an ePUB feed with no language takes any ePUB, and one with a language only its own", () => {
  // the fixture's ePUB language is its first langPointer, fil
  const included = (lang: string) =>
    BookEntry.getReasonToLeaveOut(makeTestBook(), true, lang) === undefined;
  assert(included(""), "a tag feed (no lang) should list the book's ePUB");
  assert(included("fil"));
  assert(!included("en"));
});

Deno.test("opds - an ePUB entry names the ePUB's language, also in a feed with no language", () => {
  const language = (lang: string, epubLangTag?: string) => {
    const book = makeTestBook();
    if (epubLangTag) book.show.epub.langTag = epubLangTag;
    const xml = BookEntry.getOpdsEntryForBook(book, true, lang, undefined);
    return [...xml.matchAll(/<(?:dcterms:)?language>([^<]*)<\/(?:dcterms:)?language>/g)].map((m) => m[1]);
  };
  // the fixture's ePUB has no language tag, so its first langPointer (fil) stands in
  assertEquals(language(""), ["fil"]);
  assertEquals(language("", "en"), ["en"]);
  assertEquals(language("fil"), ["fil"]);
});

Deno.test("opds - the account comments hold no '--', which XML comments forbid", async () => {
  const account = {
    user: { username: "pat--x@example.com" },
    referrerTag: undefined,
    embargoDays: 0,
  } as any;
  const xml = await Catalog.getCatalog("https://example.org", {} as any, account, true);
  const comments = [...xml.matchAll(/<!--([\s\S]*?)-->/g)].map((m) => m[1]);
  assert(comments.length >= 3, `found ${comments.length} comments`);
  for (const text of comments) {
    assert(!text.includes("--"), `comment contains "--": ${text}`);
    assert(!text.endsWith("-"), `comment ends with "-": ${text}`);
  }
  assertStringIncludes(xml, "ReferrerTag: (missing)");
  assertEquals(xmlCommentText("a---b--c-d"), "a-b-c-d");
});

Deno.test("opds - language facets escape the language's name and code", async () => {
  let xml = "";
  await withFakeParse(
    async () => {
      xml = await getPage({ organizeby: "language" });
    },
    {
      languages: () =>
        Response.json({
          results: [
            { objectId: "l1", isoCode: "x&y", name: 'English & "French"', usageCount: 5 },
          ],
        }),
    }
  );
  assertStringIncludes(xml, 'title="English &amp; &quot;French&quot;"');
  assertStringIncludes(xml, 'iso="x&amp;y"');
  assertStringIncludes(xml, "?lang=x%26y");
});

Deno.test("opds - the root's 'All books' link drops the ePUB filter", async () => {
  const xml = await makeCatalog({ epub: true });
  const subsection = (title: string) => {
    const match = new RegExp(
      `<title>${title}</title>[\\s\\S]*?<link rel="subsection" href="([^"]*)"`
    ).exec(xml);
    return match ? match[1] : "";
  };
  assertStringIncludes(subsection("ePUB books organized by language"), "epub=true");
  const allBooks = subsection("All books organized by language");
  assertStringIncludes(allBooks, "organizeby=language");
  assert(!allBooks.includes("epub="), allBooks);
});

// `count` books that every feed lists, in the feed's order.
function makeBooks(count: number): any[] {
  return Array.from({ length: count }, (_, i) => {
    const book = makeTestBook();
    book.objectId = `many${String(i).padStart(5, "0")}`;
    book.bookInstanceId = `instance-${book.objectId}`;
    return book;
  });
}

Deno.test("opds - paging: by default a feed pages with OPDS_PAGE_SIZE", async () => {
  // more books than the default page size
  const books = makeBooks(1234);
  let xml = "";
  const queries = await withFakeParse(async () => {
    xml = await Catalog.getCatalog("https://example.org/v1/opds", { lang: "en" } as any);
  }, { books });
  assertEquals(entryIds(xml).length, Math.min(books.length, OPDS_PAGE_SIZE));
  assertEquals(linkHref(xml, "next") !== undefined, books.length > OPDS_PAGE_SIZE);
  assertEquals(
    queries.map((q) => [q.skip, q.limit]),
    [[0, Math.min(OPDS_PAGE_SIZE, kBooksPerQuery) + 1]]
  );
  assertEquals(queries[0].keys, kBookFieldsForEntry.join(","));
});

Deno.test("opds - a page of more books than one query gets holds each book once, in order", async () => {
  const q = kBooksPerQuery;
  const cases: {
    books: number;
    pageSize: number;
    page?: number;
    listed: [number, number]; // the first book on the page, and the one after its last
    queries: [number, number][]; // each query's skip and limit
    next: boolean;
  }[] = [
    // the whole feed on one page, the last query only partly filled
    { books: 2 * q + 5, pageSize: 100000, listed: [0, 2 * q + 5], queries: [[0, q + 1], [q, q + 1], [2 * q, q + 1]], next: false },
    // the last book is the last one its query may use: no query for nothing
    { books: 2 * q, pageSize: 100000, listed: [0, 2 * q], queries: [[0, q + 1], [q, q + 1]], next: false },
    // the page ends partway through a query, with books left for the next page
    { books: 2 * q, pageSize: q + 10, listed: [0, q + 10], queries: [[0, q + 1], [q, 11]], next: true },
    // a later page starts where the one before it ended
    { books: 2 * q, pageSize: q + 10, page: 2, listed: [q + 10, 2 * q], queries: [[q + 10, q + 1]], next: false },
  ];
  for (const { books: count, pageSize, page, listed, queries, next } of cases) {
    const books = makeBooks(count);
    let xml = "";
    const asked = await withFakeParse(async () => {
      xml = await getPage({ lang: "en", page }, pageSize);
    }, { books });
    const message = `${count} books, page ${page ?? 1} of ${pageSize}`;
    assertEquals(entryIds(xml), instanceIds(books.slice(...listed)), message);
    assertEquals(asked.map((a) => [a.skip, a.limit]), queries, message);
    assertEquals(linkHref(xml, "next") !== undefined, next, message);
  }
});

Deno.test("opds - the fields the feed asks Parse for are all that an entry uses", async () => {
  // a book with a value in every field that can change its entry
  const full = {
    ...makeTestBook(),
    authors: ["A. Author"],
    bloomPUBVersion: 1,
    internetLimits: null,
    languages: ["tpi", "en"], // not langPointers' languages, so that a feed using the wrong one shows
    published: "2020-01-02",
    publisher: "A Publisher",
    summary: "A summary",
    show: {
      pdf: { langTag: "fil" },
      epub: { harvester: true, langTag: "fil" },
      bloomReader: { harvester: true },
      readOnline: { harvester: true },
      bloomSource: { harvester: true },
    },
  };
  // and one whose languages come from `languages`, with the ePUB's from there too
  const noPointers = { ...full, langPointers: undefined, show: { epub: { harvester: true } } };
  for (const book of [full, noPointers]) {
    const onlyAskedFor = withOnlyKeys(book, kBookFieldsForEntry.join(","));
    for (const [lang, epub] of [["fil", false], ["", false], ["", true]] as const) {
      const entryFor = (record: any) =>
        withLogged("error", () => BookEntry.getOpdsEntryForBook(record, epub, lang, undefined));
      // the same entry, and no error that the feed should leave the book out
      assertEquals(entryFor(onlyAskedFor), [entryFor(book)[0], []]);
    }
  }
});

Deno.test("opds - the page size comes from OPDS_PAGE_SIZE, 500 when it is unset or bad", () => {
  const [, goodWarnings] = withLogged("warn", () => {
    assertEquals(readOpdsPageSize(undefined), kDefaultOpdsPageSize);
    assertEquals(readOpdsPageSize(""), kDefaultOpdsPageSize);
    assertEquals(readOpdsPageSize("100000"), 100000);
    assertEquals(readOpdsPageSize(" 750 "), 750);
  });
  assertEquals(goodWarnings, [], "unset is not a mistake, so it gives no warning");
  const [, warnings] = withLogged("warn", () => {
    for (const bad of ["abc", "0", "-5", "1.5", "1e5", "500x"]) {
      assertEquals(readOpdsPageSize(bad), kDefaultOpdsPageSize, bad);
    }
  });
  assertEquals(warnings.length, 6);
  assertStringIncludes(warnings[0], 'OPDS_PAGE_SIZE "abc"');
  assertEquals(kDefaultOpdsPageSize, 500);
});

// --- the whole function, as index.ts serves it (workerOnly-test.ts checks that
// it refuses a missing or wrong secret) ---

import { workerOnly } from "../_shared/workerOnly.ts";
import { handleOpdsRequest } from "../opds/handler.ts";
import {
  kEmbargoDaysHeader,
  kNonceHeader,
  placeholder,
  placeholderSuffix,
  type PlaceholderStart,
} from "../opds/placeholders.ts";

const kTestWorkerSecret = "opds-test-worker-secret";
const kAccountKey = "pat@example.com:AcctSecret1234";

// Answers `query` as the function does for the routing worker while a fake
// Parse serves the books; `headers` are added to the worker secret. Returns the
// response's status, text and placeholder nonce (null when it sent none), and
// the books queries Parse got.
async function askHandler(
  query: string,
  headers: Record<string, string> = {}
): Promise<{
  status: number;
  text: string;
  nonce: string | null;
  bookQueries: Record<string, any>[];
}> {
  const previous = Deno.env.get("BLOOM_WORKER_SECRET");
  Deno.env.set("BLOOM_WORKER_SECRET", kTestWorkerSecret);
  let status = 0;
  let text = "";
  let nonce: string | null = null;
  try {
    const bookQueries = await withFakeParse(async () => {
      const response = await workerOnly(handleOpdsRequest)(
        new Request(`https://project.supabase.co/functions/v1/opds${query}`, {
          headers: {
            "x-bloom-worker-secret": kTestWorkerSecret,
            "x-bloom-public-url": `https://api.bloomlibrary.org/v1/opds${query}`,
            ...headers,
          },
        })
      );
      status = response.status;
      text = await response.text();
      nonce = response.headers.get(kNonceHeader);
    });
    return { status, text, nonce, bookQueries };
  } finally {
    if (previous === undefined) Deno.env.delete("BLOOM_WORKER_SECRET");
    else Deno.env.set("BLOOM_WORKER_SECRET", previous);
  }
}

// The header of a worker that has checked the account's key.
const keyChecked = (embargoDays: string) => ({
  [kEmbargoDaysHeader]: embargoDays,
});

// The embargo a books query applies: the newest createdAt it allows, in days before now.
function embargoOf(query: Record<string, any>): number {
  const where = JSON.parse(query.where);
  const newest = Date.parse(where.createdAt.$lte.iso);
  return Math.floor((Date.now() - newest) / (24 * 60 * 60 * 1000)) + 1;
}

Deno.test("opds - key checked by the worker: no key, username or ref of any account, and placeholders where they go", async () => {
  const { status, text, nonce } = await askHandler(
    `?lang=fr&page=2&key=${encodeURIComponent(kAccountKey)}&ref=partner-tag`,
    keyChecked("default")
  );
  assert(nonce && /^[0-9a-f]{16}$/.test(nonce), `nonce ${nonce}`);
  const account = (start: PlaceholderStart) => placeholder(start, "ACCOUNT", nonce);
  // 200 without asking Parse about the key: the fake Parse has no apiAccount
  // table, so a lookup would have failed the request.
  assertEquals(status, 200);
  for (const own of ["AcctSecret1234", "pat@example.com", "pat%40example.com", "partner-tag", "key=", "?ref=", ";ref=", "username"]) {
    assert(!text.includes(own), `the page holds ${own}`);
  }
  assertStringIncludes(text, `<!-- Embargo days: ${Catalog.DefaultEmbargoDays} days -->`);
  assertEquals(
    linkHref(text, "self"),
    `https://api.bloomlibrary.org/v1/opds?lang=fr&amp;page=2${account("&")}`
  );
  assertEquals(
    linkHref(text, "first"),
    `https://api.bloomlibrary.org/v1/opds?lang=fr${account("&")}`
  );
  assertEquals(
    linkHref(text, "previous"),
    `https://api.bloomlibrary.org/v1/opds?lang=fr${account("&")}`
  );
  // The up link too: through the worker, a link without the key is refused.
  assertEquals(linkHref(text, "up"), `https://api.bloomlibrary.org/v1/opds${account("?")}`);
  // A key belongs to one src's database, so the up link keeps a src that
  // isn't the default; the worker would check the key against prod without it.
  const dev = await askHandler(`?lang=fr&src=dev`, keyChecked("default"));
  assertEquals(dev.status, 200);
  assertEquals(
    linkHref(dev.text, "up"),
    `https://api.bloomlibrary.org/v1/opds?src=dev${placeholder("&", "ACCOUNT", dev.nonce!)}`
  );
  // Book links (on the first page, which holds every fake book): the Bloom
  // Library page has no query string of its own.
  const first = await askHandler(
    `?lang=fr&key=${encodeURIComponent(kAccountKey)}&ref=partner-tag`,
    keyChecked("default")
  );
  assert(!first.text.includes("partner-tag") && !first.text.includes("AcctSecret1234"));
  const bookPage = /href="(https:\/\/bloomlibrary\.org\/book\/[^"]*)"/.exec(first.text);
  assert(bookPage, "no Bloom Library page link");
  assert(bookPage[1].endsWith(placeholder("?", "REF", first.nonce!)), bookPage[1]);
  // Each page has a nonce of its own.
  assert(first.nonce !== nonce);
});

Deno.test("opds - key checked by the worker: the books follow the embargo the worker sent", async () => {
  const { text, bookQueries } = await askHandler("?lang=fr", keyChecked("0"));
  assertStringIncludes(text, "<!-- Embargo days: 0 days -->");
  assertEquals(embargoOf(bookQueries[0]), 0);
  const byDefault = await askHandler("?lang=fr", keyChecked("default"));
  assertEquals(embargoOf(byDefault.bookQueries[0]), Catalog.DefaultEmbargoDays);
});

Deno.test("opds - key checked by the worker: a page of several Parse queries has the placeholder in every book's links", async () => {
  const nonce = "0123456789abcdef";
  const book = placeholderSuffix("REF", nonce);
  const books = makeBooks(kBooksPerQuery + 3);
  let xml = "";
  const queries = await withFakeParse(async () => {
    xml = await getPage({ lang: "en", accountLinks: { book } }, 100000);
  }, { books });
  assertEquals(queries.length, 2);
  const bookPages = xml.match(/href="https:\/\/bloomlibrary\.org\/book\/[^"]*"/g) ?? [];
  assertEquals(bookPages.length, books.length);
  for (const href of bookPages) {
    assert(href.endsWith(`${placeholder("?", "REF", nonce)}"`), href);
  }
});

Deno.test("opds - without the embargo header, every link but \"up\" carries the request's own ref", async () => {
  const { status, text, nonce } = await askHandler("?lang=fr&src=dev&minimalnavlinks=0&ref=partner%20tag");
  assertEquals(status, 200);
  assertEquals(nonce, null);
  assertEquals(
    linkHref(text, "self"),
    "https://api.bloomlibrary.org/v1/opds?lang=fr&amp;src=dev&amp;ref=partner%20tag"
  );
  assertEquals(linkHref(text, "up"), "https://api.bloomlibrary.org/v1/opds");
  // Book links: the image has a query string of its own, the others have none.
  const bookLinks = [...text.matchAll(/href="([^"]*\/(?:fs|book|player)\/[^"]*)"/g)].map((m) => m[1]);
  assert(bookLinks.some((href) => href.includes("?version=")), "no image link");
  for (const href of bookLinks) {
    const start = href.includes("?version=") ? "&amp;" : "?";
    assert(href.endsWith(`${start}ref=partner%20tag`), href);
  }
});

Deno.test("opds - a ref that is a URL fails a page with books, and no other page", async () => {
  const withBooks = await askHandler("?lang=en&ref=http://x");
  assertEquals(withBooks.status, 500);
  assertEquals(withBooks.text, "Error: Referrer tag, http://x looks like a rel or href.");
  assertEquals((await askHandler("?organizeby=language&ref=http://x")).status, 200);
});

Deno.test("opds - answers with the feed when the worker secret is right", async () => {
  // Without the embargo header: no key, so the anonymous page.
  const { status, text, nonce, bookQueries } = await askHandler("?lang=en");
  assertEquals(status, 200);
  assertStringIncludes(text, "<entry>");
  assertStringIncludes(text, "We are discontinuing anonymous API access soon");
  assert(!text.includes("ACCOUNT:"), "a placeholder in an anonymous page");
  assertEquals(nonce, null);
  assert(bookQueries.length > 0);
  assertEquals(embargoOf(bookQueries[0]), Catalog.DefaultEmbargoDays);
});

Deno.test("opds - without the embargo header, the function checks the key itself", async () => {
  // The fake Parse has no apiAccount table, so the lookup fails: 503.
  const { status, text } = await askHandler(
    `?lang=fr&key=${encodeURIComponent(kAccountKey)}`
  );
  assertEquals(status, 503);
  assertStringIncludes(text, "internal problem validating your api key");
});
