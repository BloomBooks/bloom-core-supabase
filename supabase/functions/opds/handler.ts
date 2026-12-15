import BloomParseServer, { ApiAccount } from "../_shared/BloomParseServer.ts";
import {
  DefaultEnvironment,
  getCorsHeaders,
  getPublicUrl,
  isFromWorker,
} from "../_shared/utils.ts";
import { getApiAccount } from "./apiAccount.ts";
import Catalog from "./catalog.ts";
import { readCatalogParams } from "./params.ts";

// Answers one OPDS request. Exported separately from index.ts (which just
// wires this to Deno.serve) so tests can exercise it with plain Request objects.
export async function handleOpdsRequest(req: Request): Promise<Response> {
  // Only the routing worker may use opds, so that nobody can skip Cloudflare's
  // firewall rules by calling the function's supabase.co address. As in fs, if
  // the secret isn't configured, nobody gets in, and OPTIONS is answered
  // without it: a preflight reveals nothing.
  const corsHeaders = {
    ...getCorsHeaders(req),
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  };
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (!(await isFromWorker(req))) {
    return new Response("Unauthorized", {
      status: 401,
      statusText: "Unauthorized",
      headers: corsHeaders,
    });
  }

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
}
