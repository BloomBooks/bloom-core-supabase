import BloomParseServer from "../_shared/BloomParseServer.ts";
import { DefaultEnvironment, Environment, getPublicUrl } from "../_shared/utils.ts";
import { getApiAccount } from "./apiAccount.ts";
import Catalog, { CatalogAccount } from "./catalog.ts";
import { AccountLinks, addSuffix, referrerSuffix } from "./linkSuffix.ts";
import { readCatalogParams } from "./params.ts";
import {
  kEmbargoDaysHeader,
  kNonceHeader,
  newNonce,
  placeholderSuffix,
} from "./placeholders.ts";

// The embargo days the routing worker sent: a whole number, or undefined for
// "default" (the account has none of its own) or anything else.
function readEmbargoDays(value: string): number | undefined {
  return /^\d{1,6}$/.test(value) ? Number(value) : undefined;
}

// The links of a page for the worker, with placeholders that carry `nonce`. The
// "up" link has the account's key like the others, since the worker refuses a
// request without one, and the src whose database the key belongs to.
function placeholderLinks(nonce: string, src?: Environment): AccountLinks {
  const navigation = placeholderSuffix("ACCOUNT", nonce);
  const upQuery = src && src !== DefaultEnvironment ? `?src=${src}` : "";
  return {
    navigation,
    up: addSuffix(upQuery, navigation),
    book: placeholderSuffix("REF", nonce),
  };
}

// Answers one OPDS request. Only the routing worker's requests get here (see
// workerOnly in index.ts), and a worker that checks keys sets the embargo-days
// header itself, replacing any that the client sent.
//
// With the embargo-days header, the worker has already checked the account's
// key: the page is written for every account with that embargo, with
// placeholders where the account's key and referrer tag go (see
// placeholders.ts), and any key or ref in the URL is ignored. A worker version
// that does not check keys sends no such header: then a key is checked here in
// Parse and the page is written for its account, and without a key the page is
// anonymous.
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

  let account: CatalogAccount | undefined;
  let nonce: string | undefined;
  const workerEmbargoDays = req.headers.get(kEmbargoDaysHeader);
  if (workerEmbargoDays !== null) {
    params.key = undefined;
    params.ref = undefined;
    account = { embargoDays: readEmbargoDays(workerEmbargoDays) };
    nonce = newNonce();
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
    // Without placeholders, the key and ref among the catalog's parameters put
    // themselves in the navigation links.
    params.accountLinks = nonce
      ? placeholderLinks(nonce, params.src)
      : { book: referrerSuffix(params.ref) };
    const body = await Catalog.getCatalog(baseUrl, params, account);
    const headers: Record<string, string> = {
      "Content-Type": "application/xml; charset=utf-8",
    };
    if (nonce) headers[kNonceHeader] = nonce;
    return new Response(body, { headers });
  } catch (err) {
    return new Response(String(err), { status: 500 });
  }
}
