import { assert, assertEquals, assertRejects } from "@std/assert";

// The routing worker is plain JS with no dependencies, so Deno can run it
// directly; these tests cover the fs path, where the worker follows the fs
// function's redirect to S3 and shapes the file response itself.
// @ts-ignore: untyped JS module
import worker from "../../../cloudflare/worker.js";
// @ts-ignore: untyped JS module
import {
  GATEWAY_USER_AGENT,
  handleGateway,
  SERVICES,
} from "../../../cloudflare/gateway/index.js";
// @ts-ignore: untyped JS module
import { PARSE_SERVERS } from "../../../cloudflare/gateway/login.js";

const kSupabaseHost = "project.supabase.co";
const kWorkerSecret = "test-worker-secret";
const env: Record<string, unknown> = {
  // The functions these tests route to Supabase.
  SUPABASE_FUNCTIONS: ["fs", "social", "subscriptionInfo", "opds"],
  SUPABASE_FUNCTIONS_HOST: kSupabaseHost,
  BLOOM_WORKER_SECRET: kWorkerSecret,
};
const kS3Url =
  "https://s3.amazonaws.com/BloomLibraryBooks/user@example.com/book-guid/Book+Title/test.pdf";

interface Captured {
  fnRequest?: Request;
  s3Url?: string;
  s3Init?: RequestInit;
}

// What the fs function answers: by default a 302 to kS3Url carrying the CORS
// headers getCorsHeaders would give an allowed origin.
const redirectTo = (location: string, extraHeaders?: Record<string, string>) =>
  () =>
    new Response(null, {
      status: 302,
      headers: {
        Location: location,
        "Access-Control-Allow-Origin": "https://bloomlibrary.org",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        Vary: "Origin",
        ...extraHeaders,
      },
    });

// Runs `fn` with global fetch replaced: requests to the Supabase host get
// `fnResponse`, anything else gets `s3Response` (or fails the test if null).
async function withFetch(
  fnResponse: () => Response,
  s3Response: (() => Response) | null,
  fn: (captured: Captured) => Promise<void>
) {
  const originalFetch = globalThis.fetch;
  const captured: Captured = {};
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (input instanceof Request && new URL(input.url).hostname === kSupabaseHost) {
      captured.fnRequest = input;
      return Promise.resolve(fnResponse());
    }
    captured.s3Url = input.toString();
    captured.s3Init = init;
    if (!s3Response) {
      throw new Error("Test made an unexpected request to " + input);
    }
    return Promise.resolve(s3Response());
  }) as typeof fetch;
  try {
    await fn(captured);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const get = (
  path: string,
  init?: RequestInit,
  workerEnv: Record<string, unknown> = env
): Promise<Response> =>
  worker.fetch(
    new Request(`https://api.bloomlibrary.org${path}`, init),
    workerEnv
  );

// ---------------------------------------------------------------------------
// Following the redirect
// ---------------------------------------------------------------------------

Deno.test({
  name: "worker fs - asks the function without following its redirect",
  fn: async () => {
    await withFetch(redirectTo(kS3Url), () => new Response("ok"), async (c) => {
      await get("/v1/fs/upload/validBookId/test.pdf");
      assertEquals(
        c.fnRequest!.url,
        `https://${kSupabaseHost}/functions/v1/fs/upload/validBookId/test.pdf`
      );
      assertEquals(c.fnRequest!.redirect, "manual");
    });
  },
});

Deno.test({
  name: "worker fs - streams the S3 file to the client with its headers",
  fn: async () => {
    await withFetch(
      redirectTo(kS3Url),
      () =>
        new Response("file-bytes", {
          status: 200,
          headers: { "content-type": "application/pdf", etag: '"abc"' },
        }),
      async (c) => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf");
        assertEquals(response.status, 200);
        assertEquals(await response.text(), "file-bytes");
        assertEquals(response.headers.get("content-type"), "application/pdf");
        assertEquals(response.headers.get("etag"), '"abc"');
        assertEquals(response.headers.get("location"), null);
        assertEquals(c.s3Url, kS3Url);
      }
    );
  },
});

Deno.test({
  name: "worker fs - passes 206 partial content through",
  fn: async () => {
    await withFetch(
      redirectTo(kS3Url),
      () =>
        new Response("part", {
          status: 206,
          headers: { "content-range": "bytes 0-3/100" },
        }),
      async () => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf", {
          headers: { range: "bytes=0-3" },
        });
        assertEquals(response.status, 206);
        assertEquals(response.headers.get("content-range"), "bytes 0-3/100");
      }
    );
  },
});

Deno.test({
  name: "worker fs - passes 304 Not Modified through (not 404)",
  fn: async () => {
    await withFetch(
      redirectTo(kS3Url),
      () => new Response(null, { status: 304, headers: { etag: '"abc"' } }),
      async () => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf", {
          headers: { "if-none-match": '"abc"' },
        });
        assertEquals(
          response.status,
          304,
          "Conditional-request revalidation must surface 304, not 404"
        );
      }
    );
  },
});

Deno.test({
  name: "worker fs - maps S3 failure statuses to 404 with CORS headers",
  fn: async () => {
    for (const s3Status of [403, 404, 500]) {
      await withFetch(
        redirectTo(kS3Url),
        () => new Response("denied", { status: s3Status }),
        async () => {
          const response = await get("/v1/fs/upload/validBookId/test.pdf");
          assertEquals(response.status, 404);
          assertEquals(
            response.headers.get("access-control-allow-origin"),
            "https://bloomlibrary.org"
          );
        }
      );
    }
  },
});

Deno.test({
  name: "worker fs - forwards whitelisted headers to S3 and drops others",
  fn: async () => {
    await withFetch(redirectTo(kS3Url), () => new Response("ok"), async (c) => {
      await get("/v1/fs/upload/validBookId/test.pdf", {
        headers: {
          range: "bytes=0-99",
          "if-none-match": '"abc"',
          "if-modified-since": "Wed, 01 Jul 2026 00:00:00 GMT",
          authorization: "Bearer secret",
          cookie: "session=1",
          "x-amz-date": "20260710T000000Z",
        },
      });
      const sent = new Headers(c.s3Init?.headers);
      assertEquals(sent.get("range"), "bytes=0-99");
      assertEquals(sent.get("if-none-match"), '"abc"');
      assertEquals(sent.get("if-modified-since"), "Wed, 01 Jul 2026 00:00:00 GMT");
      assertEquals(sent.get("authorization"), null);
      assertEquals(sent.get("cookie"), null);
      assertEquals(sent.get("x-amz-date"), null);
    });
  },
});

Deno.test({
  name: "worker fs - forwards HEAD to S3 as HEAD",
  fn: async () => {
    await withFetch(
      redirectTo(kS3Url),
      () => new Response(null, { status: 200 }),
      async (c) => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf", {
          method: "HEAD",
        });
        assertEquals(response.status, 200);
        assertEquals(c.s3Init?.method, "HEAD");
      }
    );
  },
});

// ---------------------------------------------------------------------------
// Function responses that are not redirects
// ---------------------------------------------------------------------------

Deno.test({
  name: "worker fs - passes the function's non-redirect responses through",
  fn: async () => {
    for (const status of [204, 400, 404, 405, 500]) {
      await withFetch(
        () =>
          new Response(status === 204 ? null : "msg", {
            status,
            headers: { "Access-Control-Allow-Origin": "https://bloomlibrary.org" },
          }),
        null, // must not touch S3
        async () => {
          const response = await get("/v1/fs/upload/validBookId/test.pdf", {
            method: status === 204 ? "OPTIONS" : "GET",
          });
          assertEquals(response.status, status);
          assertEquals(
            response.headers.get("access-control-allow-origin"),
            "https://bloomlibrary.org"
          );
        }
      );
    }
  },
});

// ---------------------------------------------------------------------------
// Security: only follow redirects into our S3 buckets
// ---------------------------------------------------------------------------

Deno.test({
  name: "worker fs - refuses redirects outside our S3 buckets (no open proxy)",
  fn: async () => {
    for (const location of [
      "https://evil.example.com/BloomLibraryBooks/x.pdf",
      "http://s3.amazonaws.com/BloomLibraryBooks/x.pdf", // not https
      "https://s3.amazonaws.com.evil.com/BloomLibraryBooks/x.pdf",
      "https://s3.amazonaws.com:8443/BloomLibraryBooks/x.pdf",
      "https://user@s3.amazonaws.com/BloomLibraryBooks/x.pdf",
      "https://s3.amazonaws.com/someone-elses-bucket/x.pdf",
      "https://s3.amazonaws.com/bloomlibrarybooks/x.pdf", // bucket names are case-sensitive
      "https://s3.amazonaws.com/bloomharvest/", // the bucket itself, not an object
      "https://s3.amazonaws.com/bloomharvest", // bucket root without the slash
      "https://s3.amazonaws.com/bloomharvest/?list-type=2", // bucket operation
      "https://s3.amazonaws.com/bloomharvest/x.pdf?acl", // query string on an object
      "/relative/path",
      "not a url",
    ]) {
      await withFetch(redirectTo(location), null, async () => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf");
        assertEquals(response.status, 502, `${location} must be refused`);
        assertEquals(
          response.headers.get("access-control-allow-origin"),
          "https://bloomlibrary.org",
          "errors still carry CORS headers"
        );
      });
    }
  },
});

Deno.test({
  name: "worker fs - follows redirects into each of our four buckets",
  fn: async () => {
    for (const bucket of [
      "BloomLibraryBooks",
      "BloomLibraryBooks-Sandbox",
      "bloomharvest",
      "bloomharvest-sandbox",
    ]) {
      const location = `https://s3.amazonaws.com/${bucket}/user@example.com/book-guid/x.pdf`;
      await withFetch(redirectTo(location), () => new Response("ok"), async (c) => {
        const response = await get("/v1/fs/upload/validBookId/x.pdf");
        assertEquals(response.status, 200);
        assertEquals(c.s3Url, location);
      });
    }
  },
});

Deno.test({
  name: "worker fs - S3 network failure returns 502 with CORS headers",
  fn: async () => {
    await withFetch(
      redirectTo(kS3Url),
      () => {
        throw new Error("connection reset");
      },
      async () => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf");
        assertEquals(response.status, 502);
        assertEquals(
          response.headers.get("access-control-allow-origin"),
          "https://bloomlibrary.org"
        );
      }
    );
  },
});

// ---------------------------------------------------------------------------
// Response header shaping
// ---------------------------------------------------------------------------

Deno.test({
  name: "worker fs - strips x-amz-* headers from S3 responses",
  fn: async () => {
    await withFetch(
      redirectTo(kS3Url),
      () =>
        new Response("ok", {
          status: 200,
          headers: {
            etag: '"abc"',
            "x-amz-request-id": "REQUESTID123",
            "x-amz-id-2": "OPAQUEID456",
          },
        }),
      async () => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf");
        assertEquals(response.headers.get("etag"), '"abc"');
        assertEquals(response.headers.get("x-amz-request-id"), null);
        assertEquals(response.headers.get("x-amz-id-2"), null);
      }
    );
  },
});

Deno.test({
  name: "worker fs - copies the function's CORS headers and appends Vary",
  fn: async () => {
    await withFetch(
      redirectTo(kS3Url),
      () =>
        new Response("ok", {
          status: 200,
          headers: { vary: "Accept-Encoding" },
        }),
      async () => {
        const response = await get("/v1/fs/upload/validBookId/test.pdf", {
          headers: { origin: "https://bloomlibrary.org" },
        });
        assertEquals(
          response.headers.get("access-control-allow-origin"),
          "https://bloomlibrary.org"
        );
        assertEquals(
          response.headers.get("access-control-allow-methods"),
          "GET, HEAD, OPTIONS"
        );
        const vary = response.headers.get("vary") ?? "";
        assert(vary.includes("Accept-Encoding"), "S3's Vary is preserved");
        assert(vary.includes("Origin"), "response must vary on Origin");
      }
    );
  },
});

Deno.test({
  name: "worker fs - harvest and dev-harvest thumbnails get a one-year Cache-Control",
  fn: async () => {
    for (const bucket of ["harvest", "dev-harvest", "Harvest"]) {
      await withFetch(
        redirectTo(kS3Url),
        () =>
          new Response("png-bytes", {
            status: 200,
            headers: { "cache-control": "no-cache" },
          }),
        async () => {
          const response = await get(
            `/v1/fs/${bucket}/validBookId/thumbnails/thumbnail-256.png`
          );
          // "max-age=31536000" is HTTP syntax; "max-age:31536000" (a former bug)
          // is an invalid directive that browsers ignore.
          assertEquals(
            response.headers.get("cache-control"),
            "max-age=31536000",
            bucket
          );
        }
      );
    }
  },
});

Deno.test({
  name: "worker fs - other files keep S3's Cache-Control",
  fn: async () => {
    for (const path of [
      "/v1/fs/harvest/validBookId/book.bloomd",
      "/v1/fs/upload/validBookId/thumbnails/thumbnail-256.png",
    ]) {
      await withFetch(
        redirectTo(kS3Url),
        () =>
          new Response("bytes", {
            status: 200,
            headers: { "cache-control": "no-cache" },
          }),
        async () => {
          const response = await get(path);
          assertEquals(response.headers.get("cache-control"), "no-cache", path);
        }
      );
    }
  },
});

// ---------------------------------------------------------------------------
// Other functions are unaffected
// ---------------------------------------------------------------------------

Deno.test({
  name: "worker - non-fs Supabase functions are proxied as before",
  fn: async () => {
    await withFetch(
      () => new Response("<html>", { status: 200 }),
      null,
      async (c) => {
        const response = await get("/v1/social?link=x");
        assertEquals(response.status, 200);
        assertEquals(await response.text(), "<html>");
        assertEquals(
          c.fnRequest!.url,
          `https://${kSupabaseHost}/functions/v1/social?link=x`
        );
      }
    );
  },
});

// Supabase answers social's page as text/plain with nosniff, under a policy
// that blocks all scripts (see asSocialPage).
const supabaseTextPlain = (body: string, status: number) => () =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/plain",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });

Deno.test({
  name: "worker social - serves the page as HTML that may run its script",
  fn: async () => {
    await withFetch(supabaseTextPlain("<!DOCTYPE html>", 200), null, async () => {
      const response = await get("/v1/social?link=x&title=t");
      assertEquals(response.status, 200);
      assertEquals(
        response.headers.get("content-type"),
        "text/html; charset=utf-8"
      );
      assertEquals(
        response.headers.get("content-security-policy"),
        "default-src 'none'; script-src 'unsafe-inline'"
      );
      assertEquals(await response.text(), "<!DOCTYPE html>");
    });
  },
});

Deno.test({
  name: "worker social - leaves error messages as plain text",
  fn: async () => {
    await withFetch(supabaseTextPlain("Please pass a link", 400), null, async () => {
      const response = await get("/v1/social?bookId=x");
      assertEquals(response.status, 400);
      assertEquals(response.headers.get("content-type"), "text/plain");
    });
  },
});

Deno.test({
  name: "worker opds - serves a feed as XML, without the page sandbox",
  fn: async () => {
    const feed = '<?xml version="1.0" encoding="UTF-8"?><feed/>';
    await withFetch(supabaseTextPlain(feed, 200), null, async () => {
      const response = await get("/v1/opds?lang=fr");
      assertEquals(response.status, 200);
      assertEquals(
        response.headers.get("content-type"),
        "application/xml; charset=utf-8"
      );
      assertEquals(response.headers.get("content-security-policy"), null);
      assertEquals(await response.text(), feed);
    });
  },
});

Deno.test({
  name: "worker opds - leaves error messages as plain text",
  fn: async () => {
    await withFetch(supabaseTextPlain("Keys are of the form ...", 403), null, async () => {
      const response = await get("/v1/opds?key=foo");
      assertEquals(response.status, 403);
      assertEquals(response.headers.get("content-type"), "text/plain");
    });
  },
});

Deno.test({
  name: "worker - leaves other functions' content type alone",
  fn: async () => {
    await withFetch(supabaseTextPlain("{}", 200), null, async () => {
      const response = await get("/v1/subscriptionInfo/x");
      assertEquals(response.headers.get("content-type"), "text/plain");
    });
  },
});

Deno.test({
  name: "worker - each environment's SUPABASE_FUNCTIONS decides what goes to Supabase",
  fn: async () => {
    // The host each request went to (Supabase or the Azure origin), with the
    // given list of functions routed to Supabase.
    const destinations = async (functions: unknown) => {
      let hosts: string[] = [];
      await withGateway(
        () => new Response("{}"),
        async (run) => {
          await run.get("/v1/social?bookId=x");
          await run.get("/v1/subscriptionInfo/x");
          await run.get("/v1/opds?lang=en");
          hosts = run.calls.map((call) => new URL(call.url).hostname);
        },
        { ORIGIN_HOST: "azure.example.net", SUPABASE_FUNCTIONS: functions }
      );
      return hosts;
    };

    // Production's list keeps subscriptionInfo on Azure.
    assertEquals(await destinations(["fs", "social", "opds"]), [
      kSupabaseHost,
      "azure.example.net",
      kSupabaseHost,
    ]);
    // Staging's list sends all three to Supabase.
    assertEquals(
      await destinations(["fs", "social", "subscriptionInfo", "opds"]),
      [kSupabaseHost, kSupabaseHost, kSupabaseHost]
    );
    // Without the list, the worker fails rather than sending everything to Azure.
    for (const missing of [undefined, "fs,social"]) {
      await assertRejects(() => destinations(missing), Error, "SUPABASE_FUNCTIONS");
    }
  },
});

// ---------------------------------------------------------------------------
// The rate limit of aiTranscripts
// ---------------------------------------------------------------------------

const kTranscriptPath = "/v1/aiTranscripts/11111111-2222-3333-4444-555555555555";

// Sends a request to a worker with this TRANSCRIPT_LIMIT binding. Returns the
// answer, and whether the request got as far as Supabase.
async function askWithLimit(limiter: unknown, method: string, path: string) {
  let response!: Response;
  let reachedSupabase = false;
  await withFetch(() => new Response("from Supabase"), null, async (c) => {
    response = await get(
      path,
      { method, headers: { "cf-connecting-ip": "192.0.2.1" } },
      {
        ...env,
        SUPABASE_FUNCTIONS: ["aiTranscripts", "subscriptionInfo"],
        TRANSCRIPT_LIMIT: limiter,
      }
    );
    reachedSupabase = c.fnRequest !== undefined;
  });
  return { response, reachedSupabase };
}

const refusing = { limit: () => Promise.resolve({ success: false }) };

Deno.test("worker aiTranscripts - an address over its limit gets a 429, and Supabase is not asked", async () => {
  const keys: string[] = [];
  const allowing = {
    limit: ({ key }: { key: string }) => {
      keys.push(key);
      return Promise.resolve({ success: true });
    },
  };
  const within = await askWithLimit(allowing, "PUT", kTranscriptPath);
  assertEquals(await within.response.text(), "from Supabase");
  assertEquals(keys, ["192.0.2.1"]);

  const over = await askWithLimit(refusing, "PUT", kTranscriptPath);
  assertEquals(over.response.status, 429);
  assertEquals(over.reachedSupabase, false);
});

Deno.test("worker aiTranscripts - the limit is only for sending a transcript", async () => {
  for (const [method, path] of [
    ["GET", kTranscriptPath],
    ["PUT", "/v1/subscriptionInfo/x"],
  ]) {
    const { reachedSupabase } = await askWithLimit(refusing, method, path);
    assert(reachedSupabase, `${method} ${path}`);
  }
});

Deno.test("worker aiTranscripts - lets a transcript through, and says so in the log, when the limit does not work", async () => {
  const failing = { limit: () => Promise.reject(new Error("out of order")) };
  for (const limiter of [undefined, failing]) {
    const errors = await loggedErrors(async () => {
      const { reachedSupabase } = await askWithLimit(
        limiter,
        "PUT",
        kTranscriptPath
      );
      assert(reachedSupabase);
    });
    assertEquals(errors.length, 1);
    assert(errors[0].includes("rate limit"), errors[0]);
  }
});

// What `run` writes to console.error.
async function loggedErrors(run: () => Promise<void>): Promise<string[]> {
  const errors: string[] = [];
  const original = console.error;
  console.error = (message: string) => errors.push(message);
  try {
    await run();
  } finally {
    console.error = original;
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Worker secret: the worker proves itself to fs; clients can't supply it and
// it never reaches S3
// ---------------------------------------------------------------------------

Deno.test({
  name: "worker - sends the worker secret to Supabase, replacing the client's",
  fn: async () => {
    await withFetch(redirectTo(kS3Url), () => new Response("ok"), async (c) => {
      await get("/v1/fs/upload/validBookId/test.pdf", {
        headers: { "x-bloom-worker-secret": "client-guess" },
      });
      assertEquals(
        c.fnRequest!.headers.get("x-bloom-worker-secret"),
        kWorkerSecret
      );
    });
  },
});

Deno.test({
  name: "worker - never forwards the worker secret to S3",
  fn: async () => {
    await withFetch(redirectTo(kS3Url), () => new Response("ok"), async (c) => {
      await get("/v1/fs/upload/validBookId/test.pdf");
      const sent = new Headers(c.s3Init?.headers);
      assertEquals(sent.get("x-bloom-worker-secret"), null);
    });
  },
});

Deno.test({
  name: "worker - without a configured secret, drops a client-supplied one",
  fn: async () => {
    await withFetch(
      () => new Response("Unauthorized", { status: 401 }),
      null,
      async (c) => {
        const { BLOOM_WORKER_SECRET: _, ...withoutSecret } = env;
        const response = await get(
          "/v1/fs/upload/validBookId/test.pdf",
          { headers: { "x-bloom-worker-secret": "client-guess" } },
          withoutSecret
        );
        assertEquals(response.status, 401, "fs's 401 passes through");
        assertEquals(c.fnRequest!.headers.get("x-bloom-worker-secret"), null);
      }
    );
  },
});

// ---------------------------------------------------------------------------
// Caching: when fs reports the file's version (X-Bloom-File-Version), the S3
// file is cached under it for a year. Clients may put a version in the URL,
// either ?v={epochMs} (downloads) or {bookId}@{epochMs} (read-online); it is
// stripped before asking fs, and only decides Cache-Control: immutable.
// ---------------------------------------------------------------------------

const kVersion = "1757995714210";
const kFnBase = `https://${kSupabaseHost}/functions/v1/fs`;
const kYearCache = {
  cacheEverything: true,
  cacheTtlByStatus: { "200-299": 31536000, "300-599": -1 },
};
const kImmutable = "public, max-age=31536000, immutable";

// fs's answer for a file whose version it knows.
const versionedRedirect = (version = kVersion, location = kS3Url) =>
  redirectTo(location, { "X-Bloom-File-Version": version });

// S3's file, with a Cache-Control the worker keeps only when nothing is cached.
const kS3CacheControl = "max-age=14400";
const okFile = () =>
  new Response("file-bytes", {
    status: 200,
    headers: { "content-type": "application/pdf", "cache-control": kS3CacheControl },
  });

const cfOf = (c: Captured) => (c.s3Init as { cf?: unknown } | undefined)?.cf;

Deno.test({
  name: "worker fs caching - caches the S3 file under fs's version, for old clients too",
  fn: async () => {
    await withFetch(versionedRedirect(), okFile, async (c) => {
      const response = await get("/v1/fs/upload/validBookId/test.pdf");
      assertEquals(response.status, 200);
      assertEquals(await response.text(), "file-bytes");
      assertEquals(c.s3Url, `${kS3Url}?v=${kVersion}`, "the version is in the cache key");
      assertEquals(cfOf(c), kYearCache, "cache successes for a year, never errors");
      // This URL doesn't name a version, so browsers must check back.
      assertEquals(response.headers.get("cache-control"), "no-cache");
      assertEquals(response.headers.get("content-disposition"), null);
      assertEquals(response.headers.get("x-bloom-file-version"), null);
      assertEquals(response.headers.get("location"), null);
    });
  },
});

Deno.test({
  name: "worker fs caching - nothing is cached when fs reports no (valid) version",
  fn: async () => {
    for (const fnResponse of [
      redirectTo(kS3Url),
      versionedRedirect("abc"),
      versionedRedirect(""),
      versionedRedirect("1?x=1"),
      versionedRedirect("12345678901234567"),
    ]) {
      for (const path of [
        "/v1/fs/upload/validBookId/test.pdf",
        `/v1/fs/upload/validBookId/test.pdf?v=${kVersion}`,
      ]) {
        await withFetch(fnResponse, okFile, async (c) => {
          const response = await get(path);
          assertEquals(c.s3Url, kS3Url, path);
          assertEquals(cfOf(c), undefined, path);
          assertEquals(response.headers.get("cache-control"), kS3CacheControl, path);
        });
      }
    }
  },
});

Deno.test({
  name: "worker fs caching - query form: strips v for fs; immutable when it matches",
  fn: async () => {
    await withFetch(versionedRedirect(), okFile, async (c) => {
      const response = await get(`/v1/fs/upload/validBookId/test.pdf?v=${kVersion}`);
      assertEquals(c.fnRequest!.url, `${kFnBase}/upload/validBookId/test.pdf`);
      assertEquals(c.s3Url, `${kS3Url}?v=${kVersion}`);
      assertEquals(response.headers.get("cache-control"), kImmutable);
      // A version alone doesn't make a download.
      assertEquals(response.headers.get("content-disposition"), null);
    });
  },
});

Deno.test({
  name: "worker fs caching - path form: strips @version from the book id",
  fn: async () => {
    for (const bookSegment of [`validBookId@${kVersion}`, `validBookId%40${kVersion}`]) {
      await withFetch(versionedRedirect(), okFile, async (c) => {
        const response = await get(
          `/v1/fs/harvest/${bookSegment}/bloomdigital/audio/a.mp3`
        );
        assertEquals(response.status, 200);
        assertEquals(
          c.fnRequest!.url,
          `${kFnBase}/harvest/validBookId/bloomdigital/audio/a.mp3`,
          bookSegment
        );
        assertEquals(c.s3Url, `${kS3Url}?v=${kVersion}`);
        assertEquals(response.headers.get("cache-control"), kImmutable);
        assertEquals(response.headers.get("content-disposition"), null);
      });
    }
  },
});

Deno.test({
  name: "worker fs caching - a URL version that isn't fs's only loses immutable",
  fn: async () => {
    for (const path of [
      "/v1/fs/upload/validBookId/test.pdf?v=1",
      "/v1/fs/upload/validBookId@1/test.pdf",
      `/v1/fs/upload/validBookId/test.pdf?v=0${kVersion}`,
    ]) {
      await withFetch(versionedRedirect(), okFile, async (c) => {
        const response = await get(path);
        assertEquals(c.s3Url, `${kS3Url}?v=${kVersion}`, `${path}: cached under fs's version`);
        assertEquals(response.headers.get("cache-control"), "no-cache", path);
      });
    }
  },
});

Deno.test({
  name: "worker fs caching - path version wins over v=, other query params are kept",
  fn: async () => {
    await withFetch(versionedRedirect(), okFile, async (c) => {
      const response = await get(
        `/v1/fs/harvest/validBookId@${kVersion}/x/y.htm?v=123&lang=en`
      );
      assertEquals(c.fnRequest!.url, `${kFnBase}/harvest/validBookId/x/y.htm?lang=en`);
      assertEquals(response.headers.get("cache-control"), kImmutable);
    });
  },
});

Deno.test({
  name: "worker fs caching - a URL without a valid version reaches fs unchanged",
  fn: async () => {
    for (const path of [
      "/v1/fs/upload/validBookId/test.pdf",
      "/v1/fs/upload/validBookId/test.pdf?v=abc",
      "/v1/fs/upload/validBookId/test.pdf?download=0",
      "/v1/fs/upload/validBookId/test.pdf?v=",
      "/v1/fs/upload/validBookId/test.pdf?v=12345678901234567",
      "/v1/fs/upload/validBookId@abc/test.pdf",
      "/v1/fs/upload/validBookId@/test.pdf",
      "/v1/fs/upload/@123/test.pdf",
      `/v1/fs/upload/validBookId@${kVersion}`, // no file path
    ]) {
      await withFetch(redirectTo(kS3Url), okFile, async (c) => {
        const response = await get(path);
        assertEquals(
          c.fnRequest!.url,
          `${kFnBase}${path.slice("/v1/fs".length)}`,
          `${path}: fs sees the URL unchanged`
        );
        assertEquals(response.headers.get("cache-control"), kS3CacheControl, path);
        assertEquals(response.headers.get("content-disposition"), null, path);
      });
    }
  },
});

Deno.test({
  name: "worker fs caching - download=1 is stripped for fs, with or without a version",
  fn: async () => {
    for (const [path, fnPath] of [
      ["/v1/fs/upload/validBookId/test.pdf?download=1", "/upload/validBookId/test.pdf"],
      [`/v1/fs/upload/validBookId/test.pdf?v=${kVersion}&download=1`, "/upload/validBookId/test.pdf"],
      ["/v1/fs/upload/validBookId/test.pdf?download=1&lang=en", "/upload/validBookId/test.pdf?lang=en"],
    ]) {
      await withFetch(versionedRedirect(), okFile, async (c) => {
        const response = await get(path);
        assertEquals(c.fnRequest!.url, `${kFnBase}${fnPath}`, path);
        assert(
          response.headers.get("content-disposition")?.startsWith("attachment; "),
          path
        );
      });
    }
    // Any other value is not ours, even beside a version.
    await withFetch(versionedRedirect(), okFile, async (c) => {
      await get(`/v1/fs/upload/validBookId/test.pdf?v=${kVersion}&download=0`);
      assertEquals(c.fnRequest!.url, `${kFnBase}/upload/validBookId/test.pdf?download=0`);
    });
  },
});

Deno.test({
  name: "worker fs caching - downloads are named after the S3 object",
  fn: async () => {
    // The last segment of the S3 URL fs resolved is the URL-encoded object
    // name, however the public URL spelled it.
    const folder = "https://s3.amazonaws.com/BloomLibraryBooks/validBookId/123/Book";
    for (const [s3Name, header] of [
      ["one%20%2B%20one.pdf", `attachment; filename="one + one.pdf"; filename*=UTF-8''one%20%2B%20one.pdf`],
      ["100%25%20sure.bloompub", `attachment; filename="100% sure.bloompub"; filename*=UTF-8''100%25%20sure.bloompub`],
      ["El%20Ni%C3%B1o's%20(1).pdf", `attachment; filename="El Ni_o's (1).pdf"; filename*=UTF-8''El%20Ni%C3%B1o%27s%20%281%29.pdf`],
      ["say%20%22hi%22.pdf", `attachment; filename="say _hi_.pdf"; filename*=UTF-8''say%20%22hi%22.pdf`],
    ]) {
      await withFetch(versionedRedirect(kVersion, `${folder}/${s3Name}`), okFile, async () => {
        const response = await get("/v1/fs/upload/validBookId/whatever.pdf?download=1");
        assertEquals(response.headers.get("content-disposition"), header, s3Name);
      });
    }
  },
});

Deno.test({
  name: "worker fs caching - thumbnails keep their rule unless the URL names the version",
  fn: async () => {
    const path = "/v1/fs/harvest/validBookId/thumbnails/thumbnail-256.png";
    await withFetch(versionedRedirect(), okFile, async (c) => {
      const plain = await get(path);
      assertEquals(plain.headers.get("cache-control"), "max-age=31536000");
      assertEquals(cfOf(c), kYearCache);
      const versioned = await get(`${path}?v=${kVersion}`);
      assertEquals(versioned.headers.get("cache-control"), kImmutable);
    });
  },
});

Deno.test({
  name: "worker fs caching - a cached file's Cache-Control and Age come from us, not Cloudflare",
  fn: async () => {
    // What a cached copy may look like: a browser TTL Cloudflare added, and
    // its age.
    const cachedFile = () =>
      new Response("file-bytes", {
        status: 200,
        headers: { "cache-control": "public, max-age=14400", age: "31000000" },
      });
    await withFetch(versionedRedirect(), cachedFile, async () => {
      const plain = await get("/v1/fs/upload/validBookId/test.pdf");
      assertEquals(plain.headers.get("cache-control"), "no-cache");
      assertEquals(plain.headers.get("age"), null);
      const versioned = await get(`/v1/fs/upload/validBookId/test.pdf?v=${kVersion}`);
      assertEquals(versioned.headers.get("cache-control"), kImmutable);
      assertEquals(versioned.headers.get("age"), null);
    });
    // Not cacheable: S3's headers pass through as before.
    await withFetch(redirectTo(kS3Url), cachedFile, async () => {
      const response = await get("/v1/fs/upload/validBookId/test.pdf");
      assertEquals(response.headers.get("cache-control"), "public, max-age=14400");
      assertEquals(response.headers.get("age"), "31000000");
    });
  },
});

// ---------------------------------------------------------------------------
// The gateway: /v1/gateway/{service}
// ---------------------------------------------------------------------------

const kPixabayKey = "test-pixabay-key-0123456789abcdef";
const kPixabayBody = JSON.stringify({
  total: 1,
  totalHits: 1,
  hits: [{ id: 195893, previewURL: "https://cdn.pixabay.com/x_150.jpg" }],
});

// A KV namespace in memory, which can be told to fail.
class FakeKv {
  store = new Map<string, string>();
  puts: { key: string; value: string; options: unknown }[] = [];
  failReads = false;
  failWrites = false;
  get(key: string): Promise<string | null> {
    if (this.failReads) return Promise.reject(new Error("KV read failed"));
    return Promise.resolve(this.store.get(key) ?? null);
  }
  put(key: string, value: string, options: unknown): Promise<void> {
    this.puts.push({ key, value, options });
    if (this.failWrites) return Promise.reject(new Error("KV write failed"));
    this.store.set(key, value);
    return Promise.resolve();
  }
}

interface UpstreamCall {
  url: string;
  init: RequestInit;
}

interface GatewayRun {
  kv: FakeKv;
  calls: UpstreamCall[];
  logs: string[];
  // Runs a request through the worker and waits for its background work.
  get: (path: string, init?: RequestInit) => Promise<Response>;
}

// Runs `fn` with global fetch answering every outgoing call with
// `upstream(url)`, a fresh KV, and console output captured. `extraEnv`
// overrides the worker's env (undefined removes a binding).
async function withGateway(
  upstream: (url: string) => Response,
  fn: (run: GatewayRun) => Promise<void>,
  extraEnv: Record<string, unknown> = {}
) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalError = console.error;
  const kv = new FakeKv();
  const calls: UpstreamCall[] = [];
  const logs: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    calls.push({ url, init: init ?? {} });
    return Promise.resolve(upstream(url));
  }) as typeof fetch;
  console.log = (line: string) => logs.push(line);
  console.error = () => {};
  const workerEnv = {
    ...env,
    PIXABAY_KEY: kPixabayKey,
    GATEWAY_CACHE: kv,
    ...extraEnv,
  };
  const run: GatewayRun = {
    kv,
    calls,
    logs,
    get: async (path, init) => {
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) };
      const response = await worker.fetch(
        new Request(`https://api.bloomlibrary.org${path}`, init),
        workerEnv,
        ctx
      );
      await Promise.all(pending);
      return response;
    },
  };
  try {
    await fn(run);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
  }
}

const pixabayOk = () =>
  new Response(kPixabayBody, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-ratelimit-remaining": "99",
      "set-cookie": "provider=1",
    },
  });

// The parameters of a provider call, without the key.
const paramsOf = (call: UpstreamCall) => {
  const params = Object.fromEntries(new URL(call.url).searchParams);
  delete params.key;
  return params;
};

// Asserts `response` is a gateway error with `code` and CORS.
async function assertGatewayError(
  response: Response,
  status: number,
  code: string
) {
  assertEquals(response.status, status);
  assertEquals(response.headers.get("access-control-allow-origin"), "*");
  assertEquals((await response.json()).code, code);
}

Deno.test({
  name: "gateway pixabay - a search is normalized before it reaches Pixabay",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      const response = await run.get(
        "/v1/gateway/pixabay?q=%20%20Red%20Cats%20&page=2&lang=FR" +
          "&safesearch=false&per_page=200&image_type=photo&key=caller-key"
      );
      assertEquals(response.status, 200);
      assertEquals(run.calls.length, 1);
      const url = new URL(run.calls[0].url);
      assertEquals(url.origin + url.pathname, "https://pixabay.com/api/");
      assertEquals(url.searchParams.getAll("key"), [kPixabayKey]);
      assertEquals(paramsOf(run.calls[0]), {
        q: "red cats",
        page: "2",
        lang: "fr",
        safesearch: "true",
        per_page: "20",
      });
    });
  },
});

Deno.test({
  name: "gateway pixabay - defaults: page 1, and English for a missing or unknown lang",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      await run.get("/v1/gateway/pixabay?q=cat");
      await run.get("/v1/gateway/pixabay?q=dog&lang=tpi");
      await run.get("/v1/gateway/pixabay?q=cow&lang=pt-BR");
      assertEquals(
        run.calls.map((c) => [paramsOf(c).page, paramsOf(c).lang]),
        [["1", "en"], ["1", "en"], ["1", "en"]]
      );
    });
  },
});

Deno.test({
  name: "gateway pixabay - a numeric id looks up one image",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      const response = await run.get("/v1/gateway/pixabay?id=0195893&q=ignored&page=3");
      assertEquals(response.status, 200);
      assertEquals(paramsOf(run.calls[0]), {
        id: "195893",
        lang: "en",
        safesearch: "true",
      });
    });
  },
});

Deno.test({
  name: "gateway pixabay - bad requests are rejected without calling Pixabay",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      for (const query of [
        "",
        "?q=%20%20",
        `?q=${"a".repeat(101)}`,
        "?id=12ab",
        "?id=",
        "?q=cat&page=0",
        "?q=cat&page=-1",
        "?q=cat&page=two",
        "?q=cat&page=26",
      ]) {
        await assertGatewayError(
          await run.get(`/v1/gateway/pixabay${query}`),
          400,
          "badRequest"
        );
      }
      // The longest search Pixabay accepts is fine, once trimmed.
      const ok = await run.get(`/v1/gateway/pixabay?q=${"a".repeat(100)}%20`);
      assertEquals(ok.status, 200);
      assertEquals(run.calls.length, 1);
    });
  },
});

Deno.test({
  name: "gateway - unknown services and extra paths are 404, never sent to Azure",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      for (const path of [
        "/v1/gateway",
        "/v1/gateway/",
        "/v1/gateway/nosuchservice?q=cat",
        "/v1/gateway/constructor?q=cat",
        "/v1/gateway/Pixabay?q=cat",
        "/v1/gateway/pixabay/?q=cat",
        "/v1/gateway/pixabay/api?q=cat",
      ]) {
        await assertGatewayError(await run.get(path), 404, "unavailable");
      }
      assertEquals(run.calls.length, 0);
    }, { ORIGIN_HOST: "azure.example.net" });
  },
});

Deno.test({
  name: "gateway - only GET; OPTIONS answers a CORS preflight",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      const preflight = await run.get("/v1/gateway/pixabay?q=cat", {
        method: "OPTIONS",
      });
      assertEquals(preflight.status, 204);
      assertEquals(preflight.headers.get("access-control-allow-origin"), "*");
      await assertGatewayError(
        await run.get("/v1/gateway/pixabay?q=cat", { method: "POST", body: "x" }),
        405,
        "badRequest"
      );
      assertEquals(run.calls.length, 0);
    });
  },
});

Deno.test({
  name: "gateway pixabay - Pixabay's JSON passes through unchanged, with CORS and none of its headers",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      const response = await run.get("/v1/gateway/pixabay?q=cat");
      assertEquals(await response.text(), kPixabayBody);
      assertEquals(response.headers.get("access-control-allow-origin"), "*");
      assertEquals(
        response.headers.get("content-type"),
        "application/json; charset=utf-8"
      );
      assertEquals(response.headers.get("x-ratelimit-remaining"), null);
      assertEquals(response.headers.get("set-cookie"), null);
    });
  },
});

Deno.test({
  name: "gateway pixabay - a 200 is cached for 24 hours and a repeat search comes from KV",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      await run.get("/v1/gateway/pixabay?q=Cat&page=1");
      assertEquals(run.kv.puts.length, 1);
      assertEquals(run.kv.puts[0].value, kPixabayBody);
      assertEquals(run.kv.puts[0].options, { expirationTtl: 24 * 60 * 60 });

      // The same search, spelled differently, is a hit.
      const repeat = await run.get("/v1/gateway/pixabay?page=1&q=%20cat%20&lang=en");
      assertEquals(repeat.status, 200);
      assertEquals(await repeat.text(), kPixabayBody);
      assertEquals(repeat.headers.get("access-control-allow-origin"), "*");
      assertEquals(run.calls.length, 1);
      assertEquals(
        run.logs.map((l) => JSON.parse(l).cache),
        ["miss", "hit"]
      );
      assertEquals(JSON.parse(run.logs[0]).gateway, "pixabay");
    });
  },
});

Deno.test({
  name: "gateway - errors are never cached",
  fn: async () => {
    for (const upstream of [
      () => new Response("{}", { status: 500 }),
      () => new Response("[ERROR 400] bad key", { status: 400 }),
      () => new Response("slow down", { status: 429 }),
      () => new Response("<html>not json</html>", { status: 200 }),
    ]) {
      await withGateway(upstream, async (run) => {
        await run.get("/v1/gateway/pixabay?q=cat");
        await run.get("/v1/gateway/pixabay?q=cat");
        assertEquals(run.kv.puts.length, 0);
        assertEquals(run.calls.length, 2);
      });
    }
  },
});

Deno.test({
  name: "gateway - a KV read or write failure still answers",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      run.kv.failReads = true;
      const response = await run.get("/v1/gateway/pixabay?q=cat");
      assertEquals(response.status, 200);
      assertEquals(await response.text(), kPixabayBody);
    });
    await withGateway(pixabayOk, async (run) => {
      run.kv.failWrites = true;
      const response = await run.get("/v1/gateway/pixabay?q=cat");
      assertEquals(response.status, 200);
      assertEquals(await response.text(), kPixabayBody);
      assertEquals(run.kv.puts.length, 1);
    });
    // No KV binding at all.
    await withGateway(pixabayOk, async (run) => {
      const response = await run.get("/v1/gateway/pixabay?q=cat");
      assertEquals(response.status, 200);
    }, { GATEWAY_CACHE: undefined });
  },
});

Deno.test({
  name: "gateway pixabay - a 429 is busy, with the wait Pixabay gives",
  fn: async () => {
    const busy = (headers: Record<string, string>) => () =>
      new Response("[ERROR 429] Too many requests", { status: 429, headers });
    await withGateway(
      busy({ "x-ratelimit-reset": "37", "x-ratelimit-limit": "1" }),
      async (run) => {
        const response = await run.get("/v1/gateway/pixabay?q=cat");
        assertEquals(response.status, 429);
        assertEquals(await response.json(), { code: "busy", retryAfterSeconds: 37 });
        assertEquals(response.headers.get("retry-after"), "37");
        assertEquals(response.headers.get("access-control-allow-origin"), "*");
        assertEquals(response.headers.get("x-ratelimit-limit"), null);
        assertEquals(JSON.parse(run.logs[0]).status, 429);
      }
    );
    // The rate limiting in front of pixabay.com sends only Retry-After.
    await withGateway(
      () =>
        new Response("Rate limit exceeded", {
          status: 429,
          headers: { "retry-after": "8" },
        }),
      async (run) => {
        const response = await run.get("/v1/gateway/pixabay?q=cat");
        assertEquals(await response.json(), { code: "busy", retryAfterSeconds: 8 });
      }
    );
    // Releasing the unread body fails: still busy, with the wait.
    await withGateway(
      () =>
        new Response(
          new ReadableStream({
            cancel() {
              throw new Error("cancel failed");
            },
          }),
          { status: 429, headers: { "x-ratelimit-reset": "12" } }
        ),
      async (run) => {
        const response = await run.get("/v1/gateway/pixabay?q=cat");
        assertEquals(response.status, 429);
        assertEquals(await response.json(), { code: "busy", retryAfterSeconds: 12 });
      }
    );
    // No usable wait from Pixabay: a sensible default, never zero.
    const unusable: Record<string, string>[] = [
      {},
      { "x-ratelimit-reset": "soon" },
      { "x-ratelimit-reset": "0" },
    ];
    for (const headers of unusable) {
      await withGateway(busy(headers), async (run) => {
        const body = await (await run.get("/v1/gateway/pixabay?q=cat")).json();
        assertEquals(body.code, "busy");
        assert(body.retryAfterSeconds >= 1, JSON.stringify(body));
      });
    }
  },
});

Deno.test({
  name: "gateway - other provider failures are unavailable, with nothing of the provider's",
  fn: async () => {
    for (const upstream of [
      () => new Response(`[ERROR 400] key ${kPixabayKey} is invalid`, {
        status: 400,
        headers: { "x-provider": "1" },
      }),
      () => new Response("down", { status: 503 }),
      () => new Response('{"hits":[]}', { status: 404 }),
      () => new Response('{"hits":[]}', { status: 203 }),
      (): Response => {
        throw new Error("network down");
      },
      // A 200 whose connection breaks partway through the body.
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode('{"hits":['));
              controller.error(new Error("connection reset"));
            },
          }),
          { status: 200 }
        ),
    ]) {
      await withGateway(upstream, async (run) => {
        const response = await run.get("/v1/gateway/pixabay?q=cat");
        assertEquals(run.kv.puts.length, 0);
        assertEquals(response.status, 502);
        assertEquals(await response.json(), { code: "unavailable" });
        assertEquals(response.headers.get("x-provider"), null);
        assertEquals(response.headers.get("access-control-allow-origin"), "*");
      });
    }
  },
});

Deno.test({
  name: "gateway - a failed provider request never logs the key",
  fn: async () => {
    // A runtime error's message can quote the URL, which holds the key.
    await withGateway(
      (): Response => {
        throw new TypeError(`fetch to https://pixabay.com/api/?key=${kPixabayKey} failed`);
      },
      async (run) => {
        await assertGatewayError(
          await run.get("/v1/gateway/pixabay?q=cat"),
          502,
          "unavailable"
        );
        assertEquals(run.logs.length, 1);
        assert(!run.logs[0].includes(kPixabayKey), run.logs[0]);
        // The rest of the message stays, so failures can be told apart.
        assertEquals(
          JSON.parse(run.logs[0]).reason,
          "upstream request failed: TypeError: fetch to https://pixabay.com/api/?key=[key] failed"
        );
      }
    );
  },
});

Deno.test({
  name: "gateway - without its secret a service is unavailable and nothing is sent",
  fn: async () => {
    await withGateway(pixabayOk, async (run) => {
      await assertGatewayError(
        await run.get("/v1/gateway/pixabay?q=cat"),
        502,
        "unavailable"
      );
      assertEquals(run.calls.length, 0);
    }, { PIXABAY_KEY: undefined });
  },
});

Deno.test({
  name: "gateway - redirects are not followed or relayed",
  fn: async () => {
    await withGateway(
      () => new Response(null, {
        status: 302,
        headers: { location: "https://elsewhere.example.com/" },
      }),
      async (run) => {
        const response = await run.get("/v1/gateway/pixabay?q=cat");
        assertEquals(run.calls.length, 1);
        assertEquals(run.calls[0].init.redirect, "manual");
        assertEquals(response.status, 502);
        assertEquals(response.headers.get("location"), null);
      }
    );
  },
});

Deno.test({
  name: "gateway - the key never appears in a response, even if the provider echoes it",
  fn: async () => {
    await withGateway(
      () => new Response(JSON.stringify({ hits: [], note: kPixabayKey }), { status: 200 }),
      async (run) => {
        const response = await run.get("/v1/gateway/pixabay?q=cat");
        assertEquals(response.status, 502);
        assert(!(await response.text()).includes(kPixabayKey));
        assertEquals(run.kv.puts.length, 0);
      }
    );
  },
});

// A valid request for each registered service. Adding a service without one
// fails the next test, so every module is held to the pipeline's rules.
const kSampleRequests: Record<string, string> = {
  pixabay: "?q=cat&page=1",
};

Deno.test({
  name: "gateway - every module follows the pipeline's rules",
  fn: async () => {
    assertEquals(
      [...SERVICES.keys()].sort(),
      Object.keys(kSampleRequests).sort(),
      "each service in gateway/index.js needs a sample request here"
    );
    for (const [name, module] of SERVICES) {
      const secret = `secret-for-${name}-0123456789`;
      await withGateway(pixabayOk, async (run) => {
        const response = await run.get(`/v1/gateway/${name}${kSampleRequests[name]}`, {
          headers: {
            authorization: "Bearer caller-token",
            cookie: "session=caller",
            "x-bloom-worker-secret": "caller-supplied",
            "user-agent": "caller-agent",
            "x-forwarded-for": "203.0.113.9",
          },
        });
        assertEquals(response.status, 200, name);
        assertEquals(response.headers.get("access-control-allow-origin"), "*");
        const [call] = run.calls;
        // Fixed host.
        assertEquals(new URL(call.url).origin, new URL(module.upstreamUrl).origin);
        // None of the caller's headers.
        const sent = new Headers(call.init.headers);
        for (const header of [
          "authorization",
          "cookie",
          "x-bloom-worker-secret",
          "x-forwarded-for",
        ]) {
          if (module.key.in === "header" && module.key.name.toLowerCase() === header) {
            continue;
          }
          assertEquals(sent.get(header), null, `${name} forwarded ${header}`);
        }
        // The gateway names itself, never passing on the caller's User-Agent.
        assertEquals(
          sent.get("user-agent"),
          GATEWAY_USER_AGENT,
          `${name} did not send the gateway's User-Agent`
        );
        // The key is sent, but never cached or returned.
        assert(
          call.url.includes(secret) || [...sent.values()].some((v) => v.includes(secret)),
          `${name} did not send its key`
        );
        for (const put of run.kv.puts) {
          assert(!put.key.includes(secret));
          assert(!put.value.includes(secret));
        }
        assert(!(await response.text()).includes(secret));
        for (const value of response.headers.values()) {
          assert(!value.includes(secret));
        }
      }, { [module.secretName]: secret });
    }
  },
});

Deno.test({
  name: "gateway - a module can't send its request to another host",
  fn: async () => {
    const rogue = {
      ...SERVICES.get("pixabay")!,
      name: "rogue",
      buildRequest: () => ({ url: "https://elsewhere.example.com/api/?key=x" }),
    };
    await withGateway(pixabayOk, async (run) => {
      const response = await handleGateway(
        new Request("https://api.bloomlibrary.org/v1/gateway/rogue?q=cat"),
        { PIXABAY_KEY: kPixabayKey, GATEWAY_CACHE: run.kv },
        { waitUntil: () => {} },
        "/rogue",
        new Map([["rogue", rogue]])
      );
      await assertGatewayError(response, 502, "unavailable");
      assertEquals(run.calls.length, 0);
    });
  },
});

// ---------------------------------------------------------------------------
// The gateway's login step (gateway/login.js)
// ---------------------------------------------------------------------------

const kToken = "r:session-token-0123456789abcdef";
const kUserId = "parseUser42";
const kLoginKeyPattern = /^login:[0-9a-f]{64}$/;

// Bloom's headers for a login; `env` is the X-Bloom-Parse-Env value.
const loginHeaders = (token = kToken, env?: string) => ({
  headers: {
    "X-Bloom-Session-Token": token,
    ...(env === undefined ? {} : { "X-Bloom-Parse-Env": env }),
  },
});

const parseUser = () =>
  new Response(JSON.stringify({ objectId: kUserId, username: "someone" }), { status: 200 });
// What Parse answers for a session token it doesn't know.
const parseBadToken = () =>
  new Response(JSON.stringify({ code: 209, error: "Invalid session token" }), {
    status: 400,
  });

// Runs `fn` with the login step on, Parse's users/me answered by `parse()`
// and every other call answered as Pixabay.
function withLogin(
  fn: (run: GatewayRun) => Promise<void>,
  parse: () => Response = parseUser,
  extraEnv: Record<string, unknown> = {}
) {
  return withGateway(
    (url) => (url.includes("/users/me") ? parse() : pixabayOk()),
    fn,
    { GATEWAY_REQUIRE_LOGIN: "true", ...extraEnv }
  );
}

// A Pixabay search, by default with Bloom's login headers.
const search = (run: GatewayRun, init: RequestInit = loginHeaders(), query = "?q=cat") =>
  run.get(`/v1/gateway/pixabay${query}`, init);

const parseCalls = (run: GatewayRun) =>
  run.calls.filter((c) => c.url.includes("/users/me"));
const pixabayCalls = (run: GatewayRun) =>
  run.calls.filter((c) => c.url.startsWith("https://pixabay.com/"));
const loginPuts = (run: GatewayRun) =>
  run.kv.puts.filter((p) => p.key.startsWith("login:"));

Deno.test({
  name: "gateway login - with the switch off, no login is needed and Parse is never asked",
  fn: async () => {
    for (const value of [undefined, "false", "TRUE"]) {
      await withLogin(async (run) => {
        assertEquals((await search(run, {})).status, 200);
        assertEquals(parseCalls(run).length, 0);
      }, parseUser, { GATEWAY_REQUIRE_LOGIN: value });
    }
  },
});

Deno.test({
  name: "gateway login - no token is 401 loginRequired, before Parse, the module or Pixabay",
  fn: async () => {
    await withLogin(async (run) => {
      await assertGatewayError(await search(run, {}), 401, "loginRequired");
      await assertGatewayError(await search(run, loginHeaders("   ")), 401, "loginRequired");
      // The login step runs before the module, so even a bad request is 401.
      await assertGatewayError(await search(run, {}, "?page=1"), 401, "loginRequired");
      assertEquals(run.calls.length, 0);
      assertEquals(JSON.parse(run.logs[0]).reason, "no login");
    });
  },
});

Deno.test({
  name: "gateway login - a token Parse refuses is 401 and is not cached",
  fn: async () => {
    await withLogin(async (run) => {
      await assertGatewayError(await search(run), 401, "loginRequired");
      await assertGatewayError(await search(run), 401, "loginRequired");
      assertEquals(parseCalls(run).length, 2);
      assertEquals(pixabayCalls(run).length, 0);
      assertEquals(run.kv.puts.length, 0);
      assertEquals(JSON.parse(run.logs[0]).reason, "bad login");
    }, parseBadToken);
  },
});

Deno.test({
  name: "gateway login - a valid token is checked with production Parse, then kept in KV for an hour",
  fn: async () => {
    await withLogin(async (run) => {
      const response = await search(run, loginHeaders(kToken, "prod"));
      assertEquals(response.status, 200);
      assertEquals(await response.text(), kPixabayBody);

      const [parse] = parseCalls(run);
      assertEquals(parse.url, `${PARSE_SERVERS.prod.url}/users/me`);
      const sent = new Headers(parse.init.headers);
      assertEquals(sent.get("x-parse-application-id"), PARSE_SERVERS.prod.appId);
      assertEquals(sent.get("x-parse-session-token"), kToken);
      assertEquals(parse.init.redirect, "manual");

      // The login is cached under a key that doesn't hold the token.
      const [put] = loginPuts(run);
      assertEquals(put.value, kUserId);
      assertEquals(put.options, { expirationTtl: 60 * 60 });
      assert(kLoginKeyPattern.test(put.key), put.key);

      // Pixabay never gets the caller's login headers.
      const pixabaySent = new Headers(pixabayCalls(run)[0].init.headers);
      assertEquals(pixabaySent.get("x-bloom-session-token"), null);

      // The next search, a different one, needs no Parse call. A missing
      // X-Bloom-Parse-Env means production, so it finds the same login.
      assertEquals((await search(run, loginHeaders(), "?q=dog")).status, 200);
      assertEquals(parseCalls(run).length, 1);
      assertEquals(loginPuts(run).length, 1);
    });
  },
});

Deno.test({
  name: "gateway login - a sandbox login is checked with the sandbox Parse",
  fn: async () => {
    await withLogin(async (run) => {
      for (const env of ["dev", " DEV "]) {
        assertEquals((await search(run, loginHeaders(kToken, env))).status, 200);
      }
      const [parse] = parseCalls(run);
      assertEquals(parse.url, `${PARSE_SERVERS.dev.url}/users/me`);
      assertEquals(
        new Headers(parse.init.headers).get("x-parse-application-id"),
        PARSE_SERVERS.dev.appId
      );
      // The second came from KV.
      assertEquals(parseCalls(run).length, 1);

      // The same token as a production login is a different login.
      await search(run, loginHeaders(kToken, "prod"));
      assertEquals(parseCalls(run)[1].url, `${PARSE_SERVERS.prod.url}/users/me`);
      assertEquals(new Set(loginPuts(run).map((p) => p.key)).size, 2);
    });
  },
});

Deno.test({
  name: "gateway login - a blocked user is 403 blocked, and their login is not cached",
  fn: async () => {
    await withLogin(async (run) => {
      run.kv.store.set(`blocked-user:${kUserId}`, "spamming searches");
      await assertGatewayError(await search(run), 403, "blocked");
      await assertGatewayError(await search(run), 403, "blocked");
      assertEquals(pixabayCalls(run).length, 0);
      assertEquals(loginPuts(run).length, 0);
      assertEquals(parseCalls(run).length, 2);
      const log = JSON.parse(run.logs[0]);
      assertEquals([log.status, log.reason, log.user], [403, "blocked user", kUserId]);
    });
  },
});

Deno.test({
  name: "gateway login - a block reaches a cached login when it expires, or at once when its key is deleted",
  fn: async () => {
    await withLogin(async (run) => {
      assertEquals((await search(run)).status, 200);
      run.kv.store.set(`blocked-user:${kUserId}`, "blocked");

      // Still cached: the blocked list is read only with Parse.
      assertEquals((await search(run)).status, 200);

      // Deleting the logged login key (or its expiry) sends the next search
      // to Parse, which finds the block.
      const loginKey = JSON.parse(run.logs[0]).login;
      assert(run.kv.store.delete(loginKey), loginKey);
      await assertGatewayError(await search(run), 403, "blocked");
    });
  },
});

Deno.test({
  name: "gateway login - when Parse can't answer, the gateway is unavailable, not asking for a login",
  fn: async () => {
    for (const parse of [
      // Parse's other refusals are about us, not the caller's token: a rate
      // limit, a wrong app id, a wrong URL.
      () => new Response(JSON.stringify({ code: 155, error: "rate limited" }), { status: 429 }),
      () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 403 }),
      () => new Response("not found", { status: 404 }),
      () => new Response("{}", { status: 401 }),
      () => new Response("down", { status: 500 }),
      () => new Response("moved", { status: 302, headers: { location: "https://x.example/" } }),
      () => new Response("<html>", { status: 200 }),
      () => new Response(JSON.stringify({ username: "no id" }), { status: 200 }),
      (): Response => {
        throw new TypeError("network down");
      },
    ]) {
      await withLogin(async (run) => {
        await assertGatewayError(await search(run), 502, "unavailable");
        assertEquals(pixabayCalls(run).length, 0);
        assertEquals(run.kv.puts.length, 0);
      }, parse);
    }
  },
});

Deno.test({
  name: "gateway login - a KV failure still checks the login with Parse",
  fn: async () => {
    // Reads fail: Parse answers every time, and the blocked list can't be
    // read, so the login is not cached.
    await withLogin(async (run) => {
      run.kv.failReads = true;
      assertEquals((await search(run)).status, 200);
      assertEquals((await search(run)).status, 200);
      assertEquals(parseCalls(run).length, 2);
      assertEquals(loginPuts(run).length, 0);
    });
    // Writes fail: the search still answers.
    await withLogin(async (run) => {
      run.kv.failWrites = true;
      assertEquals((await search(run)).status, 200);
    });
  },
});

Deno.test({
  name: "gateway login - a search already in the cache still needs a login",
  fn: async () => {
    await withLogin(async (run) => {
      assertEquals((await search(run)).status, 200);
      await assertGatewayError(await search(run, {}), 401, "loginRequired");
      assertEquals(pixabayCalls(run).length, 1);
    });
  },
});

Deno.test({
  name: "gateway login - the CORS preflight allows Bloom's login headers",
  fn: async () => {
    await withLogin(async (run) => {
      const preflight = await search(run, { method: "OPTIONS" });
      assertEquals(preflight.status, 204);
      const allowed = (preflight.headers.get("access-control-allow-headers") ?? "")
        .split(",")
        .map((h) => h.trim().toLowerCase());
      assertEquals(allowed.sort(), ["x-bloom-parse-env", "x-bloom-session-token"]);
      assertEquals(run.calls.length, 0);
    });
  },
});

Deno.test({
  name: "gateway login - logs name the user and the login's KV key, never the token",
  fn: async () => {
    await withLogin(async (run) => {
      await search(run);
      await search(run);
      await search(run, loginHeaders(), "?page=0");
      run.kv.store.set(`blocked-user:${kUserId}`, "blocked");
      await search(run, loginHeaders("r:another-token"));
      assertEquals(run.logs.length, 4);
      const loginKey = loginPuts(run)[0].key;
      for (const line of run.logs) {
        assert(!line.includes(kToken), line);
        assert(!line.includes("another-token"), line);
        const log = JSON.parse(line);
        assertEquals(log.user, kUserId, line);
        assert(kLoginKeyPattern.test(log.login), line);
      }
      assertEquals(
        run.logs.slice(0, 3).map((l) => JSON.parse(l).login),
        [loginKey, loginKey, loginKey]
      );
      assertEquals(run.logs.map((l) => JSON.parse(l).status), [200, 200, 400, 403]);
    });
  },
});
