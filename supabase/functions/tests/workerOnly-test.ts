import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  kFunctionsOpenToOthers,
  workerOnly,
} from "../_shared/workerOnly.ts";

type Handler = (req: Request) => Response | Promise<Response>;

const kWorkerSecret = "worker-only-test-secret";
const kOrigin = "https://bloomlibrary.org";

// Sends a request to `handler` while BLOOM_WORKER_SECRET is `configured`
// (undefined: unset) and every outside call gets an empty Parse answer.
// Returns the response, and how many outside calls the handler made.
async function ask(
  handler: Handler,
  path: string,
  init: RequestInit,
  configured: string | undefined
): Promise<{ response: Response; outsideCalls: number }> {
  const setSecret = (value: string | undefined) =>
    value === undefined
      ? Deno.env.delete("BLOOM_WORKER_SECRET")
      : Deno.env.set("BLOOM_WORKER_SECRET", value);
  const previous = Deno.env.get("BLOOM_WORKER_SECRET");
  const realFetch = globalThis.fetch;
  let outsideCalls = 0;
  globalThis.fetch = (() => {
    outsideCalls++;
    return Promise.resolve(Response.json({ results: [] }));
  }) as typeof fetch;
  setSecret(configured);
  try {
    const response = await handler(
      new Request(`https://project.supabase.co/functions/v1/${path}`, init)
    );
    return { response, outsideCalls };
  } finally {
    globalThis.fetch = realFetch;
    setSecret(previous);
  }
}

const withSecret = (secret: string): RequestInit => ({
  headers: { "x-bloom-worker-secret": secret },
});

// The handler that a function's index.ts gives to Deno.serve. (A module is run
// only once, so each handler is kept.)
const handlers = new Map<string, Handler>();
async function loadFunction(name: string): Promise<Handler> {
  const loaded = handlers.get(name);
  if (loaded) return loaded;
  const realServe = Deno.serve;
  Deno.serve = ((handler: Handler) => {
    handlers.set(name, handler);
  }) as unknown as typeof Deno.serve;
  try {
    await import(new URL(`../${name}/index.ts`, import.meta.url).href);
  } finally {
    Deno.serve = realServe;
  }
  const handler = handlers.get(name);
  assert(handler, `${name}/index.ts gave Deno.serve no handler`);
  return handler;
}

// What to ask a function for after its name, so that a right secret gets it to
// do its real work. A function that is not here is asked for just its name.
const kRealRequests: Record<string, string> = {
  fs: "/upload/validBookId/test.pdf",
  opds: "?lang=en",
  social: "?link=https://bloomlibrary.org/book/1&title=My+Book",
  subscriptionInfo: "/SOME-CODE",
};

const functionNames = [...Deno.readDirSync(new URL("..", import.meta.url))]
  .filter((e) => e.isDirectory && !e.name.startsWith("_") && e.name !== "tests")
  .map((e) => e.name);

for (const name of functionNames) {
  if (name in kFunctionsOpenToOthers) continue;

  Deno.test(`workerOnly - ${name} answers only the routing worker`, async () => {
    const hint = `${name} must wrap its handler in workerOnly, or be listed in kFunctionsOpenToOthers`;
    const handler = await loadFunction(name);
    const path = name + (kRealRequests[name] ?? "");

    const refused: [RequestInit, string | undefined][] = [
      [{}, kWorkerSecret],
      [withSecret(""), kWorkerSecret],
      [withSecret("wrong"), kWorkerSecret],
      [withSecret(kWorkerSecret + "x"), kWorkerSecret],
      // the project has no secret configured
      [withSecret(kWorkerSecret), undefined],
    ];
    for (const [init, configured] of refused) {
      const refusal = await ask(handler, path, init, configured);
      assertEquals(refusal.response.status, 401, hint);
      assertEquals(refusal.outsideCalls, 0, hint);
    }

    const { response } = await ask(
      handler,
      path,
      withSecret(kWorkerSecret),
      kWorkerSecret
    );
    assert(response.status !== 401, `${name} refused the right secret`);
  });
}

Deno.test("workerOnly - social gives its page for the right secret", async () => {
  const { response } = await ask(
    await loadFunction("social"),
    "social" + kRealRequests.social,
    withSecret(kWorkerSecret),
    kWorkerSecret
  );
  assertEquals(response.status, 200);
  assertStringIncludes(await response.text(), `content="My Book"`);
});

Deno.test("workerOnly - hands the worker's request and the handler's answer through unchanged", async () => {
  let got: Request | undefined;
  const answer = new Response("the answer", { status: 404 });
  const { response } = await ask(
    workerOnly((req) => {
      got = req;
      return answer;
    }),
    "any/path?a=b",
    { ...withSecret(kWorkerSecret), method: "POST", body: "the body" },
    kWorkerSecret
  );
  assert(response === answer);
  assertEquals(got?.method, "POST");
  assertEquals(new URL(got!.url).search, "?a=b");
  assertEquals(await got!.text(), "the body");
});

Deno.test("workerOnly - answers OPTIONS without the secret or the handler; refusals carry CORS headers", async () => {
  const handler = workerOnly(() => {
    throw new Error("the handler must not run");
  });
  for (const [method, status] of [["OPTIONS", 204], ["GET", 401]] as const) {
    const { response } = await ask(
      handler,
      "any",
      { method, headers: { origin: kOrigin } },
      kWorkerSecret
    );
    assertEquals(response.status, status);
    assertEquals(response.headers.get("access-control-allow-origin"), kOrigin);
  }
});
