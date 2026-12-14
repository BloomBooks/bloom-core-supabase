import BloomParseServer, { ApiAccount } from "../_shared/BloomParseServer.ts";
import { DefaultEnvironment, getPublicUrl } from "../_shared/utils.ts";
import { getApiAccount } from "./apiAccount.ts";
import Catalog from "./catalog.ts";
import { readCatalogParams } from "./params.ts";

// Generates an OPDS 1.2 catalog (XML) of Bloom Library books.
// See https://specs.opds.io/opds-1.2.html for the OPDS catalog standard.
// See https://validator.w3.org/feed/docs/atom.html for the basic (default) tags
// See https://www.dublincore.org/specifications/dublin-core/dcmi-terms/ for the Dublin Core
//     (dcterms) tags
// Example use: https://api.bloomlibrary.org/v1/opds?key=you@example.com:yourAccountId&lang=fr
Deno.serve(async (req: Request) => {
  // Use the public URL (forwarded by the Cloudflare routing worker in the
  // custom x-bloom-public-url header; see getPublicUrl) so generated links
  // don't leak the Supabase URL.
  const publicUrl = getPublicUrl(req);
  const baseUrl = publicUrl.origin + publicUrl.pathname;
  // (Catalog derives the fs-link base from baseUrl; there is deliberately no
  // shared mutable state between requests.)

  const read = readCatalogParams(publicUrl.searchParams);
  if ("error" in read) {
    return new Response(read.error, { status: 400 });
  }
  const params = read.params;

  let account: ApiAccount | undefined;
  if (params.key) {
    const accountResult = await getApiAccount(
      params.key,
      new BloomParseServer(params.src ?? DefaultEnvironment)
    );
    if (accountResult.resultCode) {
      return new Response(accountResult.errorMessage, {
        status: accountResult.resultCode,
      });
    } else {
      account = accountResult.account;
      // each OPDS api account has a tag that we propagate through all
      // links for eventual use in analytics.
      params.ref = account?.referrerTag;
    }
  }
  try {
    const body = await Catalog.getCatalog(baseUrl, params, account);
    return new Response(body, {
      headers: { "Content-Type": "application/xml; charset=utf-8" },
    });
  } catch (err) {
    return new Response(String(err), { status: 500 });
  }
});
