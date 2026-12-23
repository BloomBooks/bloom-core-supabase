import { getCorsHeaders, isFromWorker } from "./utils.ts";

// Every function answers only the Cloudflare routing worker, so that nobody can
// skip Cloudflare's firewall rules by calling a function's supabase.co address.
// A function gets that by wrapping its handler in index.ts:
//   Deno.serve(workerOnly(handleMyRequest));
// (fs makes the same isFromWorker check inside its handler, since all its answers
// carry its own CORS headers.)
//
// These are the functions that do not, each with the reason.
// tests/workerOnly-test.ts fails for a function that neither makes the check
// nor is listed here.
export const kFunctionsOpenToOthers: Record<string, string> = {
  contentfulToCrowdin:
    "a scheduled GitHub workflow calls it directly, with x-bloom-cron-secret",
  reviewComments:
    "the routing worker has no route to it yet, so bloom-player calls it directly; it does nothing without a Bloom Library login",
};

// Wraps a function's handler so that it only gets requests from the routing
// worker; any other request gets a 401, also when the secret isn't configured.
// OPTIONS is answered here without the secret: a preflight reveals nothing.
export function workerOnly(
  handler: (req: Request) => Response | Promise<Response>
): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: getCorsHeaders(req) });
    }
    if (!(await isFromWorker(req))) {
      return new Response("Unauthorized", {
        status: 401,
        statusText: "Unauthorized",
        headers: getCorsHeaders(req),
      });
    }
    return await handler(req);
  };
}
