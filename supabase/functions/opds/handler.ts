import BloomParseServer, { ApiAccount } from "../_shared/BloomParseServer.ts";
import {
  DefaultEnvironment,
  getPublicUrl,
  isFromWorker,
} from "../_shared/utils.ts";
import { getApiAccount } from "./apiAccount.ts";
import Catalog from "./catalog.ts";
import { readCatalogParams } from "./params.ts";
import { kEmbargoDaysHeader, kNonceHeader, newNonce } from "./placeholders.ts";

// The embargo days the routing worker sent: a whole number, or undefined for
// "default" (the account has none of its own) or anything else.
function readEmbargoDays(value: string): number | undefined {
  return /^\d{1,6}$/.test(value) ? Number(value) : undefined;
}

// Answers one OPDS request.
//
// From the routing worker (it carries the worker secret and the embargo-days
// header), the worker has already checked the account's key: the page is
// written for every account with that embargo, with placeholders where the
// account's key and referrer tag go (see placeholders.ts), and any key or ref
// in the URL is ignored. Any other request is answered as on Azure: with a
// key, the key is checked in Parse and the page is written for its account;
// without one, the page is anonymous.
export async function handleOpdsRequest(req: Request): Promise<Response> {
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
  const workerEmbargoDays = req.headers.get(kEmbargoDaysHeader);
  if (workerEmbargoDays !== null && (await isFromWorker(req))) {
    params.key = undefined;
    params.ref = undefined;
    params.forWorker = {
      embargoDays: readEmbargoDays(workerEmbargoDays),
      nonce: newNonce(),
    };
  } else if (params.key) {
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
    const headers: Record<string, string> = {
      "Content-Type": "application/xml",
    };
    if (params.forWorker) headers[kNonceHeader] = params.forWorker.nonce;
    return new Response(body, { headers });
  } catch (err) {
    return new Response(String(err), { status: 500 });
  }
}
