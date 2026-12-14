import { Environment } from "./utils.ts";

export interface BucketInfo {
  // the real S3 bucket
  s3Bucket: string;
  // the Parse environment whose book records point into it
  environment: Environment;
  // whether the harvester (rather than an upload) writes its files
  harvested: boolean;
}

// The bucket names used in fs URLs (/v1/fs/<bucket>/<bookId>/...), mapped to
// what each one holds. The fs function serves these, and the OPDS feed writes
// links to them.
export const kBuckets = new Map<string, BucketInfo>([
  ["upload", { s3Bucket: "BloomLibraryBooks", environment: Environment.PRODUCTION, harvested: false }],
  ["dev-upload", { s3Bucket: "BloomLibraryBooks-Sandbox", environment: Environment.DEVELOPMENT, harvested: false }],
  ["harvest", { s3Bucket: "bloomharvest", environment: Environment.PRODUCTION, harvested: true }],
  ["dev-harvest", { s3Bucket: "bloomharvest-sandbox", environment: Environment.DEVELOPMENT, harvested: true }],
]);

// The fs bucket name for a book's uploaded files (harvested = false) or for
// the harvester's files (harvested = true), given the book's Parse baseUrl,
// which always points into one of the upload buckets. Undefined when baseUrl
// is in none of them.
export function fsBucketForBook(
  baseUrl: string,
  harvested: boolean
): string | undefined {
  const upload = kUploadBuckets.find(({ needle }) => baseUrl.includes(needle));
  return upload && bucketKeyFor(upload.environment, harvested);
}

// The upload bucket in S3 whose books the harvester processes into the given
// harvest bucket (bloomharvest -> BloomLibraryBooks). Undefined when s3Bucket
// is not a harvest bucket.
export function uploadS3BucketFor(s3Bucket: string): string | undefined {
  const harvest = [...kBuckets.values()].find(
    (bucket) => bucket.harvested && bucket.s3Bucket === s3Bucket
  );
  const key = harvest && bucketKeyFor(harvest.environment, false);
  return key && kBuckets.get(key)!.s3Bucket;
}

const kUploadBuckets = [...kBuckets.values()]
  .filter((bucket) => !bucket.harvested)
  .map((bucket) => ({
    needle: `/${bucket.s3Bucket}/`,
    environment: bucket.environment,
  }));

// A regular expression that a baseUrl matches when fsBucketForBook finds its
// bucket, for a query that keeps only books whose files can be linked.
export const kUploadBucketBaseUrlPattern = kUploadBuckets
  .map(({ needle }) => needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

function bucketKeyFor(
  environment: Environment,
  harvested: boolean
): string | undefined {
  return [...kBuckets].find(
    ([, bucket]) =>
      bucket.harvested === harvested && bucket.environment === environment
  )?.[0];
}
