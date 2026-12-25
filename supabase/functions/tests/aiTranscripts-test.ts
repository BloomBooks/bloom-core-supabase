import { assert, assertEquals } from "@std/assert";
import { handleAiTranscriptsRequest } from "../aiTranscripts/handler.ts";

const kId = "11111111-2222-3333-4444-555555555555";
const kSecret = "a1".repeat(32);
const kMaxBytes = 10 * 1024 * 1024;

type Options = {
  method?: string;
  path?: string;
  secret?: string;
  body?: BodyInit;
  storageFails?: boolean;
};

const zip = (text: string) => `PK\x03\x04${text}`;

// Sends a request to the function while Storage is played here. `files` is what Storage holds, by name.
async function send(
  files: Map<string, string>,
  options: Options
): Promise<{ status: number; text: string }> {
  const play = async (input: string, init: RequestInit) => {
    if (options.storageFails) return new Response("down", { status: 503 });
    const name = new URL(input).pathname.replace(
      "/storage/v1/object/ai-transcripts/",
      ""
    );
    assert(!name.includes("/"), `unexpected request to ${input}`);
    assertEquals(init.method, "POST");
    const headers = new Headers(init.headers);
    assertEquals(headers.get("authorization"), "Bearer key");
    assertEquals(headers.get("x-upsert"), "true");
    files.set(name, await (init.body as Blob).text());
    return Response.json({});
  };
  Deno.env.set("SUPABASE_URL", "http://storage");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "key");
  const realFetch = globalThis.fetch;
  globalThis.fetch = play as typeof fetch;
  try {
    const { method = "PUT", path = kId, secret = kSecret, body } = options;
    const response = await handleAiTranscriptsRequest(
      new Request(`https://x/functions/v1/aiTranscripts/${path}`, {
        method,
        headers: secret ? { "X-Bloom-Transcript-Secret": secret } : {},
        body,
      })
    );
    return { status: response.status, text: await response.text() };
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test("aiTranscripts - a later upload of a conversation replaces the earlier one", async () => {
  const files = new Map<string, string>();
  const first = await send(files, { body: zip("first") });
  assertEquals(first, { status: 204, text: "" });
  assertEquals([...files.values()], [zip("first")]);

  // An id means the same in either case.
  await send(files, { body: zip("more"), path: kId.toUpperCase() });
  assertEquals([...files.values()], [zip("more")]);
});

Deno.test("aiTranscripts - nobody can replace a conversation without its secret", async () => {
  const files = new Map<string, string>();
  await send(files, { body: zip("mine") });
  const [name] = files.keys();
  assert(name.startsWith(kId) && !name.includes(kSecret), name);

  await send(files, { body: zip("theirs"), secret: "b2".repeat(32) });
  assertEquals(files.size, 2);
  assertEquals(files.get(name), zip("mine"));
});

Deno.test("aiTranscripts - refuses what it does not take, and keeps nothing", async () => {
  const body = zip("x");
  const refused: [number, Options][] = [
    [404, { body, path: "" }],
    [404, { body, path: "../other-bucket" }],
    [404, { body, path: `${kId}/more` }],
    [405, { method: "GET" }],
    [405, { method: "DELETE" }],
    [400, { body, secret: "" }],
    [400, { body, secret: "short" }],
    [400, {}],
    [400, { body: "not a zip" }],
  ];
  for (const [status, options] of refused) {
    const files = new Map<string, string>();
    const response = await send(files, options);
    assertEquals(response.status, status, JSON.stringify(options));
    assertEquals(files.size, 0);
  }
});

Deno.test("aiTranscripts - takes 10 MB and no more", async () => {
  const files = new Map<string, string>();
  const exactly = zip("").padEnd(kMaxBytes, "x");
  assertEquals((await send(files, { body: exactly + "x" })).status, 413);
  assertEquals(files.size, 0);
  assertEquals((await send(files, { body: exactly })).status, 204);
  assertEquals([...files.values()][0].length, kMaxBytes);
});

Deno.test("aiTranscripts - stops reading a body that is too long", async () => {
  let chunks = 0;
  const endless = new ReadableStream({
    pull(controller) {
      chunks++;
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
  });
  assertEquals((await send(new Map(), { body: endless })).status, 413);
  assert(chunks < 20, `read ${chunks} MB`);
});

Deno.test("aiTranscripts - says so when Storage fails, without its answer", async () => {
  assertEquals(
    await send(new Map(), { body: zip("x"), storageFails: true }),
    { status: 500, text: "Something went wrong" }
  );
});
