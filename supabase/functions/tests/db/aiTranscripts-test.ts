import { assert, assertEquals } from "@std/assert";
import { handleAiTranscriptsRequest } from "../../aiTranscripts/handler.ts";
import { kLocalKey, kLocalPublicKey, kLocalUrl } from "./localStack.ts";

// The aiTranscripts function with the local Supabase stack's real Storage behind it, in the bucket that
// the migration makes. Run this with `pnpm test:db`, with the stack running.

const kMaxBytes = 10 * 1024 * 1024;
const kSecret = "a1".repeat(32);

const zip = (text: string) => `PK\x03\x04${text}`;

// Asks Storage directly.
const askStorage = (
  key: string,
  method: string,
  path: string,
  body?: string,
  contentType = "application/json"
) =>
  fetch(`${kLocalUrl}/storage/v1/${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": contentType,
    },
    body,
  });

async function readFile(name: string): Promise<string> {
  const path = `object/ai-transcripts/${name}`;
  return await (await askStorage(kLocalKey, "GET", path)).text();
}

async function listFiles(key: string, id: string): Promise<string[]> {
  const body = JSON.stringify({ prefix: "", search: id });
  const response = await askStorage(
    key,
    "POST",
    "object/list/ai-transcripts",
    body
  );
  const files: { name: string }[] = await response.json();
  return files.map((file) => file.name);
}

// Runs a test with the id of a conversation of its own, and removes its files afterwards.
async function withConversation(test: (id: string) => Promise<void>) {
  Deno.env.set("SUPABASE_URL", kLocalUrl);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", kLocalKey);
  const id = crypto.randomUUID();
  try {
    await test(id);
  } finally {
    const body = JSON.stringify({ prefixes: await listFiles(kLocalKey, id) });
    const path = "object/ai-transcripts";
    await (await askStorage(kLocalKey, "DELETE", path, body)).body?.cancel();
  }
}

async function send(id: string, body: string, secret = kSecret) {
  const response = await handleAiTranscriptsRequest(
    new Request(`https://x/functions/v1/aiTranscripts/${id}`, {
      method: "PUT",
      headers: { "X-Bloom-Transcript-Secret": secret },
      body,
    })
  );
  assertEquals(response.status, 204);
}

Deno.test("aiTranscripts - Storage keeps the latest upload, and one with another secret beside it", () =>
  withConversation(async (id) => {
    await send(id, zip("first"));
    await send(id, zip("second"));
    const [name, ...others] = await listFiles(kLocalKey, id);
    assertEquals(others, []);
    assertEquals(await readFile(name), zip("second"));

    await send(id, zip("theirs"), "b2".repeat(32));
    assertEquals((await listFiles(kLocalKey, id)).length, 2);
    assertEquals(await readFile(name), zip("second"));
  }));

Deno.test("aiTranscripts - the bucket takes the longest zip that the function lets in", () =>
  withConversation((id) => send(id, zip("").padEnd(kMaxBytes, "x"))));

Deno.test("aiTranscripts - the public key can neither read, list nor write the files", () =>
  withConversation(async (id) => {
    await send(id, zip("private"));
    const [name] = await listFiles(kLocalKey, id);
    assert(name);
    assertEquals(await listFiles(kLocalPublicKey, id), []);
    const attempts = [
      ["GET", `object/ai-transcripts/${name}`],
      ["GET", `object/public/ai-transcripts/${name}`],
      ["POST", `object/ai-transcripts/${id}.zip`, zip("x"), "application/zip"],
    ] as const;
    for (const [method, path, body, type] of attempts) {
      const response = await askStorage(
        kLocalPublicKey,
        method,
        path,
        body,
        type
      );
      await response.body?.cancel();
      assert(!response.ok, `${method} ${path}`);
    }
    assertEquals(await listFiles(kLocalKey, id), [name]);
  }));
