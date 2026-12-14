import { getNeglectXmlNamespaces } from "./catalog.ts";
import BloomParseServer, {
  languageInQuery,
} from "../_shared/BloomParseServer.ts";
// escapeMarkup writes characters outside ASCII as they are, where the Azure
// version's `entities.encodeXML` wrote them as numeric character references.
// Both are the same XML under the feed's UTF-8 encoding; only a byte-for-byte
// diff of the feed differs.
import { Environment, escapeMarkup } from "../_shared/utils.ts";
import { kUploadBucketBaseUrlPattern } from "../_shared/buckets.ts";
import {
  DefaultApiBaseUrl,
  getHarvesterBaseUrl,
  getImageContentType,
  getThumbnailUrl,
  getUploadBaseUrl,
} from "./fsLinks.ts";

// Who can say whether to show an artifact, the first with an opinion deciding.
const kJudges = ["user", "librarian", "harvester"];

// This static class wraps methods for getting OPDS entry XML text for books in Bloom Library.
// The "book: any" argument found in many of these methods contains the complete parse books table
// data for one book, with uploader and langPointers fully dereferenced.
export default class BookEntry {
  // Generate an OPDS entry for the given book if one is desired and return it as a string with an
  // XML <entry> element.  If the book should not have an OPDS entry (because of no published
  // artifacts or some other reason), then an empty string is returned.
  // Note that the list of books has already been filtered for inCirculation being true and
  // for desiredLang being listed in book.langPointers, so those values do not need to be checked
  // in this code. The checks below are the reference that getCatalogConditions must match: the
  // tests compare the books the two keep.
  public static getOpdsEntryForBook(
    book: any,
    epubOnly: boolean,
    desiredLang: string,
    referrerTag: string,
    env?: Environment,
    apiBaseUrl: string = DefaultApiBaseUrl
  ): string {
    // these will be excluded by the query, so just being double safe
    if (book.draft) {
      return "<!-- omitting a book because it is in DRAFT -->";
    }
    // these will be excluded by the query, so just being double safe
    if (book.inCirculation === false) {
      return "<!-- omitting a book because it is out of circulation -->";
    }

    // filter on internet restrictions
    if (book.internetLimits) {
      // Some country's laws don't allow export/translation of their cultural stories,
      // so play it ultrasafe.  We don't have any idea where the request is coming from,
      // so we don't know if the restriction applies (if it is a restriction on distribution
      // of published artifacts).  So we assume that books which have this value set should
      // always be omitted from public catalogs.  If we start getting an expanded set of
      // specific restrictions, we may look at whether only individual artifacts are affected
      // instead of the entire book entry.
      return "<!-- omitting a book because of country restrictions -->";
    }
    // librarian needs to approve it first
    if (book.tags && book.tags.indexOf("system:Incoming") > -1) {
      return "<!-- omitting a book because it is awaiting site policy review -->";
    }
    // If the book hasn't been harvested, don't bother showing the book.
    if (book.harvestState !== "Done") {
      return "<!-- omitting a book because of harvest state -->";
    }

    if (epubOnly) {
      // we're only showing books that have an epub available
      if (!BookEntry.shouldWeIncludeLink(book, "epub", false)) {
        // If the ePUB artifact shouldn't be shown, don't generate a book entry for an ePUB catalog.
        return "<!-- omitting a book because of artifact settings -->";
      }
      if (desiredLang && BookEntry.getEpubLanguage(book) !== desiredLang) {
        // If a language was asked for and the ePUB appears not to be in it, don't generate a
        // book entry for an ePUB catalog. A feed with no language (a tag feed) takes any ePUB.
        return "<!-- omitting a book because of language requested vs. language available -->";
      }
    }

    let entry = `<entry>`;
    entry += makeElementOrEmpty("id", book.bookInstanceId);
    entry += makeElementOrEmpty(
      "title",
      getDesiredTitle(desiredLang, book.allTitles, book.title)
    );
    entry += makeElementOrEmpty("summary", book.summary);

    if (book.authors && book.authors.length > 0) {
      book.authors.map((author: string) => {
        entry += `<author><name>${escapeMarkup(author)}</name></author>`;
      });
    }
    entry += makeElementOrEmpty("published", book.published);
    entry += makeElementOrEmpty("updated", book.updatedAt);

    // dcterms: namespace elements
    if (book.tags) {
      book.tags.forEach((tag: string) => {
        if (tag.startsWith("topic:")) {
          entry += makeDCElementOrEmpty(
            "subject",
            tag.replace("topic:", "").toLowerCase()
          );
        }
      });
    }
    entry += makeDCElementOrEmpty("publisher", book.publisher);
    entry += makeDCElementOrEmpty("rights", book.copyright);
    entry += makeDCElementOrEmpty("license", book.license);

    entry = entry + BookEntry.getLanguageFields(book, epubOnly, desiredLang);
    const links = BookEntry.getLinkElements(book, referrerTag, env, apiBaseUrl);
    if (!links || links.length == 0) {
      // An entry without any links is rather useless, and can mess up clients
      // (It's also probably not valid according to the OPDS standard.)
      return "";
    }

    // bloom: namespace elements
    entry += makeBloomLevelElementOrEmpty(book);

    entry += links;
    return entry + `</entry>`;
  }

  // Parse query conditions, all of which a book must meet, that keep exactly
  // the books getOpdsEntryForBook makes an entry for, so that the feed's
  // paging counts only those books and every page but the last is full. They
  // are getOpdsEntryForBook's checks written as a Parse `where`: change the
  // two together. (The feed's query itself picks the language or tag and
  // leaves out drafts and books out of circulation.)
  public static getCatalogConditions(
    epubOnly: boolean,
    desiredLang: string | undefined
  ): Record<string, unknown>[] {
    const conditions: Record<string, unknown>[] = [
      // internetLimits is unset, or holds a value that is not truthy (in
      // Parse's MongoDB, a null in $in matches a missing field too)
      { internetLimits: { $in: [null, false, 0, ""] } },
      { tags: { $nin: ["system:Incoming"] } },
      { harvestState: "Done" },
      // getLinkElements finds the book's files
      { baseUrl: { $regex: kUploadBucketBaseUrlPattern } },
    ];
    if (epubOnly) {
      conditions.push(
        { "show.epub.exists": { $ne: false } },
        // the first judge with an opinion decides, as in shouldWeIncludeLink:
        // the judge says to show it, and no judge before it has an opinion
        {
          $or: kJudges.map((judge, i) => ({
            ...Object.fromEntries(
              kJudges
                .slice(0, i)
                .map((earlier) => [`show.epub.${earlier}`, { $exists: false }])
            ),
            [`show.epub.${judge}`]: true,
          })),
        }
      );
      if (desiredLang) {
        // getEpubLanguage: the langTag, or with none ("", null or missing),
        // the book's first language. A feed in a language lists only books
        // with that language in langPointers, so there is a first one.
        conditions.push({
          $or: [
            { "show.epub.langTag": desiredLang },
            {
              "show.epub.langTag": { $in: ["", null] },
              "langPointers.0": languageInQuery(desiredLang),
            },
          ],
        });
      }
    }
    return conditions;
  }

  // The language of the book's ePUB, or undefined when nothing says.
  private static getEpubLanguage(book: any): string | undefined {
    const epubLangTag = BookEntry.getLangTagForArtifact(book, "epub");
    if (!epubLangTag) {
      console.warn(
        `WARNING: did not find langTag for the "${book.title}" ePUB!`
      );
    } else {
      return epubLangTag;
    }

    // assume the first language in langPointers is the language of the ePUB: this may well be wrong
    // but we don't have any better information to go by.
    if (book.langPointers && book.langPointers.length > 0) {
      if (book.langPointers.length > 1) {
        console.warn(
          `WARNING: assuming book.langPointers[0] (${book.langPointers[0].isoCode}) is the language for the "${book.title}" ePUB!`
        );
      }
      return book.langPointers[0].isoCode;
    } else if (book.languages && book.languages.length > 0) {
      if (book.languages.length > 1) {
        console.warn(
          `WARNING: assuming book.languages[0] (${book.languages[0]}) is the language for the "${book.title}" ePUB!`
        );
      }
      return book.languages[0];
    }
    return undefined;
  }

  private static shouldWeIncludeLink(
    book: any,
    artifactName: "pdf" | "bloomReader" | "epub" | "readOnline" | "bloomSource",
    defaultIfWeHaveNoOpinions: boolean
  ): boolean {
    if (book.show === undefined || book.show[artifactName] === undefined)
      return defaultIfWeHaveNoOpinions;

    // First make sure the artifact exists
    if (book.show[artifactName].exists === false) return false;

    const firstWithOpinion = kJudges.find(
      (judge) => book.show[artifactName][judge] !== undefined
    );
    return firstWithOpinion === undefined
      ? defaultIfWeHaveNoOpinions
      : book.show[artifactName][firstWithOpinion];
  }

  private static getLangTagForArtifact(
    book: any,
    artifactName: "pdf" | "epub"
  ): string {
    return book?.show?.[artifactName]?.langTag;
  }

  private static getLinkElements(
    book: any,
    referrerTag: string,
    env: Environment | undefined,
    apiBaseUrl: string
  ): string {
    const blorgRoot =
      env === Environment.DEVELOPMENT
        ? "https://dev.bloomlibrary.org"
        : "https://bloomlibrary.org";

    let links: string = "";
    // uploaded base URL = https://api.bloomlibrary.org/v1/fs/upload/<book.objectId>/
    const uploadBaseUrl = getUploadBaseUrl(book, apiBaseUrl);
    if (!uploadBaseUrl) {
      //console.log("DEBUG: bad book = " + book ? JSON.stringify(book) : book);
      return links;
    }
    // harvested base URL = https://api.bloomlibrary.org/v1/fs/harvest/<book.objectId>/
    const harvestBaseUrl = getHarvesterBaseUrl(book, apiBaseUrl);
    const name = BloomParseServer.getBookFileName(book);
    const imageHref = getThumbnailUrl(book, apiBaseUrl);
    const imageType = getImageContentType(imageHref);
    if (imageHref) {
      links += BookEntry.makeLink(
        "Image",
        imageHref,
        imageType,
        referrerTag,
        "http://opds-spec.org/image"
      );
    }

    // We basically have two modes
    // 1) we're feeding an epub reader, so we only list the entry if we have an epub to give
    // 2) we're just listing everything we have to give

    // In either mode, we give the epub if we can
    if (harvestBaseUrl && BookEntry.shouldWeIncludeLink(book, "epub", false)) {
      const epubLink = `${harvestBaseUrl}/epub/${name}.epub`;
      links += this.makeLink(
        "ePUB",
        epubLink,
        "application/epub+zip",
        referrerTag,
        undefined,
        BookEntry.getLangTagForArtifact(book, "epub")
      );
    }

    if (
      BookEntry.shouldWeIncludeLink(
        book,
        "pdf",
        true /* As of Nov 18 2021, the harvester currently has no opinion on pdfs, so we will offer it if all the judges are `undefined`.
          In the future it might help to have one, since we are
          now allowing some books to omit the PDF upload and we don't have a way of knowing.  */
      )
    ) {
      links += BookEntry.makeLink(
        "PDF",
        `${uploadBaseUrl}/${name}.pdf`,
        "application/pdf",
        referrerTag,
        undefined,
        BookEntry.getLangTagForArtifact(book, "pdf")
      );
    }
    if (
      harvestBaseUrl &&
      BookEntry.shouldWeIncludeLink(book, "bloomReader", false)
    ) {
      const fileExt =
        book.bloomPUBVersion && book.bloomPUBVersion >= 1
          ? "bloompub"
          : "bloomd";
      links += BookEntry.makeLink(
        "bloomPUB",
        `${harvestBaseUrl}/${name}.${fileExt}`,
        "application/bloompub+zip",
        referrerTag
      );
    }
    if (
      harvestBaseUrl &&
      BookEntry.shouldWeIncludeLink(book, "readOnline", false)
    ) {
      links += BookEntry.makeLink(
        "Read On Bloom Library",
        `${blorgRoot}/player/${book.objectId}`,
        "text/html",
        referrerTag
      );
    }
    if (
      harvestBaseUrl &&
      BookEntry.shouldWeIncludeLink(book, "bloomSource", false)
    ) {
      links += BookEntry.makeLink(
        "bloomSource",
        `${harvestBaseUrl}/${name}.bloomSource`,
        "application/bloomSource+zip",
        referrerTag
      );
    }

    links += BookEntry.makeLink(
      "Bloom Library Page",
      `${blorgRoot}/book/${book.objectId}`,
      "text/html",
      referrerTag
    );
    return links; // may be an empty string if there are no artifacts we can link to
  }

  private static makeLink(
    title: string,
    url: string,
    mimeType: string,
    referrerTag: string,
    specialRel?: string,
    langTag?: string
  ): string {
    if (referrerTag && referrerTag.startsWith("http"))
      throw new Error(`Referrer tag, ${referrerTag} looks like a rel or href.`);

    let href = url;
    if (referrerTag) {
      // handle some future case where the href already has properties, or the current case where it doesn't.
      href += href.indexOf("?") > -1 ? "&amp;" : "?";
      href += `ref=${encodeURIComponent(referrerTag)}`;
    }

    let hrefLangAttr = "";
    if (langTag) {
      hrefLangAttr = `hreflang="${langTag}"`;
    }

    const rel = specialRel
      ? specialRel
      : "http://opds-spec.org/acquisition/open-access";
    return `<link rel="${rel}" href="${href}" type="${mimeType}" title="${title}" ${hrefLangAttr}/>
`;
  }

  private static getLanguageFields(
    book: any,
    epubOnly: boolean,
    desiredLang: string
  ): string {
    if (epubOnly) {
      // a feed with no language (a tag feed) gives each ePUB's own language
      return makeDCElementOrEmpty(
        "language",
        desiredLang || BookEntry.getEpubLanguage(book) || ""
      );
    } else {
      if (book.langPointers && book.langPointers.length > 0) {
        // The Dublin Core standard prefers the ISO 639 code for the language, although
        // StoryWeaver uses language name in their OPDS catalog.
        return book.langPointers
          .map((lang: any) => makeDCElementOrEmpty("language", lang.isoCode))
          .join(" ");
      } else if (book.languages && book.languages.length > 0) {
        return book.languages
          .map((lang: string) => makeDCElementOrEmpty("language", lang))
          .join(" ");
      }
      return "";
    }
  }
}

function makeElementOrEmpty(tag: string, value: string): string {
  return value ? `<${tag}>${escapeMarkup(value)}</${tag}>` : "";
}

function makeDCElementOrEmpty(tag: string, value: string): string {
  const t = getNeglectXmlNamespaces() ? tag : "dcterms:" + tag;
  return value ? `<${t}>${escapeMarkup(value)}</${t}>` : "";
}

function makeBloomLevelElementOrEmpty(book: any): string {
  if (!book.tags) return "";

  let levelText;
  const priorityOrderedPrefixes = ["level:", "computedLevel:"];
  for (const prefix of priorityOrderedPrefixes) {
    const levelNum = getNumberValueFromTags(book.tags, prefix);
    if (!Number.isNaN(levelNum) && levelNum !== undefined && levelNum >= 0) {
      levelText = getLevelText(levelNum);
      break;
    }
  }

  if (!levelText) return "";

  const entryTag = getNeglectXmlNamespaces() ? "level" : "bloom:level";
  return `<${entryTag}>${levelText}</${entryTag}>`;
}

// exported for testing
export function getNumberValueFromTags(
  tags: string[],
  prefix: string
): number | undefined {
  const levelTag = tags.find((tag) => tag.startsWith(prefix));
  if (levelTag) {
    const level = levelTag.replace(prefix, "");
    return parseInt(level, 10);
  }
  return undefined;
}

export function getLevelText(level: number): string {
  switch (level) {
    case 1:
      return "first words and phrases";
    case 2:
      return "first sentences";
    case 3:
      return "first paragraphs";
    case 4:
      return "longer paragraphs";
    default:
      return "";
  }
}

function getDesiredTitle(
  desiredLang: string,
  allTitles: string,
  title: string
): string {
  if (desiredLang) {
    try {
      // sanitize input for JSON.parse().
      const allTitles1 = allTitles.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
      const objTitles = JSON.parse(allTitles1);
      const desiredTitle = objTitles[desiredLang];
      if (desiredTitle) return desiredTitle;
    } catch (ex) {
      console.error(ex);
    }
  }
  return title;
}
