import { fsBucketForBook } from "../_shared/buckets.ts";

// Links to a book's files through the fs function, as the OPDS feed writes
// them. The "book: any" arguments are Parse books table records.

// The public base URL of this API, used when the feed's own URL gives none
// (see getApiBaseUrl in catalog.ts).
export const DefaultApiBaseUrl = "https://api.bloomlibrary.org/v1";

// typical book.baseUrl:
// https://s3.amazonaws.com/BloomLibraryBooks-Sandbox/ken%40example.com%2faa647178-ed4d-4316-b8bf-0dc94536347d%2fsign+language+test%2f
// want:
// https://api.bloomlibrary.org/v1/fs/dev-upload/U8INuhZHlU
export function getUploadBaseUrl(
  book: any,
  apiBaseUrl: string = DefaultApiBaseUrl
): string | undefined {
  return fsBaseUrl(book, false, apiBaseUrl);
}

// For the same book.baseUrl as above, want:
// https://api.bloomlibrary.org/v1/fs/dev-harvest/U8INuhZHlU
export function getHarvesterBaseUrl(
  book: any,
  apiBaseUrl: string = DefaultApiBaseUrl
): string | undefined {
  if (book?.harvestState !== "Done") {
    return undefined;
  }
  return fsBaseUrl(book, true, apiBaseUrl);
}

function fsBaseUrl(
  book: any,
  harvested: boolean,
  apiBaseUrl: string
): string | undefined {
  const bucket = book?.baseUrl && fsBucketForBook(book.baseUrl, harvested);
  // no bucket: things have changed, and we don't know what's what any longer...
  return bucket ? `${apiBaseUrl}/fs/${bucket}/${book.objectId}` : undefined;
}

// Get the URL where we find book thumbnails if they have not been harvested recently
// enough to have a harvester-produced thumbnail. Includes a fake query designed to defeat
// caching of the thumbnail if the book might have been modified since last cached.
function getLegacyThumbnailUrl(book: any, apiBaseUrl: string) {
  const baseUrl = getUploadBaseUrl(book, apiBaseUrl);
  if (!baseUrl) {
    return undefined;
  }
  return `${baseUrl}/thumbnail-256.png?version=${book.updatedAt}`;
}

// Get the URL where we find book thumbnails if they have been harvested recently
// enough to have a harvester-produced thumbnail. Includes a fake query designed to defeat
// caching of the thumbnail if the book might have been modified since last cached.
function getHarvesterProducedThumbnailUrl(
  book: any,
  apiBaseUrl: string
): string | undefined {
  const harvestTime = book.harvestStartedAt;
  if (!harvestTime || new Date(harvestTime.iso) < new Date(2020, 1, 11, 11)) {
    // That date above is FEBRUARY 12! at 11am. If the harvest time is before that,
    // the book was not harvested recently enough to have a useful harvester thumbnail.
    // (We'd prefer to do this with harvester version, or even to just be
    // able to assume that any harvested book has this, but it's not yet so.
    // When it is, we can use harvestState === "Done" and remove harvestStartedAt from
    // Book, IBasicBookInfo, and the keys for BookGroup queries.)
    return undefined;
  }
  const harvesterBaseUrl = getHarvesterBaseUrl(book, apiBaseUrl);
  if (!harvesterBaseUrl) {
    return undefined;
  }
  return `${harvesterBaseUrl}/thumbnails/thumbnail-256.png?version=${book.updatedAt}`;
}

// Get the place we should look for a book thumbnail.
export function getThumbnailUrl(
  book: any,
  apiBaseUrl: string = DefaultApiBaseUrl
): string | undefined {
  return (
    getHarvesterProducedThumbnailUrl(book, apiBaseUrl) ||
    getLegacyThumbnailUrl(book, apiBaseUrl)
  );
}

export function getImageContentType(href: string | undefined): string {
  return href && href.toLowerCase().includes(".png") ? "image/png" : "image/jpeg";
}
