import { assert, assertEquals } from "@std/assert";
import { handleReviewCommentsRequest } from "../../reviewComments/handler.ts";
import { answerAsParse } from "../playedParse.ts";

// The reviewComments function and a worker, with the real database of the local Supabase stack
// behind them. Only Parse is played here. Run this with `pnpm test:db`, with the stack running.
// Each test has a book of its own and removes its comments, so other comments there are safe.

const kLocalUrl = `http://127.0.0.1:${Deno.env.get("SUPABASE_API_PORT") ?? 54321}`;
// Every local stack has this secret. It opens nothing else, so these tests cannot reach a project.
const kLocalJwtSecret = "super-secret-jwt-token-with-at-least-32-characters-long";
const kLocalKey = await makeServiceRoleKey();

type Person = "uploader" | "staff" | "stranger";

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function makeServiceRoleKey(): Promise<string> {
  const encode = (text: string) => new TextEncoder().encode(text);
  const part = (value: unknown) => base64Url(encode(JSON.stringify(value)));
  const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${
    part({ role: "service_role", exp: Math.floor(Date.now() / 1000) + 3600 })
  }`;
  const key = await crypto.subtle.importKey(
    "raw",
    encode(kLocalJwtSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encode(unsigned));
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

// Asks the database directly, as a worker does.
async function askDatabase(
  method: string,
  path: string,
  body?: unknown
): Promise<any> {
  const response = await fetch(`${kLocalUrl}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: kLocalKey,
      Authorization: `Bearer ${kLocalKey}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
  return text === "" ? undefined : JSON.parse(text);
}

// The replies first, because the database keeps a comment that has any.
async function removeComments(bookId: string): Promise<void> {
  const threads: { id: string }[] = await askDatabase(
    "GET",
    `review_comments?select=id&book_id=eq.${bookId}`
  );
  const ids = threads.map((thread) => thread.id).join(",");
  await askDatabase("DELETE", `review_comments?parent_id=in.(${ids})`);
  await askDatabase("DELETE", `review_comments?id=in.(${ids})`);
}

const claim = (threadId: string, workerName: string): Promise<string | null> =>
  askDatabase("POST", "rpc/claim_review_thread", {
    thread_id: threadId,
    worker_name: workerName,
  });
const answer = (claim: string, reply: string): Promise<boolean> =>
  askDatabase("POST", "rpc/answer_review_thread", { claim, reply });

// Each book has a tag of its own, by which people can be invited to review it.
const tagOf = (bookId: string) => `tag:${bookId}`;

function playParse(url: URL, init: RequestInit | undefined, bookId: string) {
  const tags = [tagOf(bookId)];
  const book = { objectId: bookId, draft: false, uploader: "uploader", tags };
  const answer = answerAsParse(url, init, [book]);
  if (!answer) throw new Error("unexpected request to " + url);
  return answer;
}

type Book = {
  id: string;
  // Sends the function a request about this book: a GET, or a POST when there is something to post.
  ask: (as: Person, path?: string, post?: unknown) => Promise<Response>;
  // The same, for a request that must succeed and answers with JSON.
  get: (as: Person, path?: string, post?: unknown) => Promise<any>;
  isAwaitingReply: (threadId: string) => Promise<boolean>;
};

function testWithDatabase(name: string, run: (book: Book) => Promise<void>) {
  Deno.test(`reviewComments with its database - ${name}`, async () => {
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
    const ask: Book["ask"] = (as, path = "", post) =>
      handleReviewCommentsRequest(
        new Request(`https://x/functions/v1/reviewComments/${id}${path}?env=dev`, {
          method: post === undefined ? "GET" : "POST",
          headers: { "Authentication-Token": as },
          body: post === undefined ? undefined : JSON.stringify(post),
        })
      );
    const realFetch = globalThis.fetch;
    const names = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];
    const previous = names.map((name) => Deno.env.get(name));
    globalThis.fetch = ((input: string | URL, init?: RequestInit) =>
      String(input).startsWith(kLocalUrl)
        ? realFetch(input, init)
        : Promise.resolve(playParse(new URL(input), init, id))) as typeof fetch;
    Deno.env.set("SUPABASE_URL", kLocalUrl);
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", kLocalKey);
    try {
      await run({
        id,
        ask,
        get: async (...args) => {
          const response = await ask(...args);
          const text = await response.text();
          assertEquals(response.status, 200, text);
          return JSON.parse(text);
        },
        isAwaitingReply: async (threadId) => {
          const rows = await askDatabase(
            "GET",
            `review_threads_awaiting_reply?select=id&book_id=eq.${id}`
          );
          return rows.some((row: { id: string }) => row.id === threadId);
        },
      });
    } finally {
      globalThis.fetch = realFetch;
      names.forEach((name, i) =>
        previous[i] === undefined
          ? Deno.env.delete(name)
          : Deno.env.set(name, previous[i]!)
      );
      await removeComments(id);
      await askDatabase("DELETE", `invited_reviewers?book_tag=eq.${tagOf(id)}`);
    }
  });
}

function makeJpeg(length: number): { bytes: Uint8Array; dataUrl: string } {
  const bytes = Uint8Array.from({ length }, (_, i) => (i * 31) % 256);
  bytes.set([0xff, 0xd8, 0xff]);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { bytes, dataUrl: "data:image/jpeg;base64," + btoa(binary) };
}

const kNewThread = { pageId: "page-a", pageNumber: "2", body: "Too fast" };

testWithDatabase("people discuss a page and resolve it", async (book) => {
  const picture = makeJpeg(1000);
  const thread = await book.get("uploader", "", {
    ...kNewThread,
    screenshot: picture.dataUrl,
    pageHtml: "<div>é</div>",
    languageTag: "fr",
  });
  await book.get("staff", `/${thread.id}`, { body: "Which part?" });

  const { threads: [seen] } = await book.get("staff");
  assertEquals(seen.pageId, "page-a");
  assertEquals(seen.pageNumber, "2");
  assertEquals(seen.languageTag, "fr");
  assertEquals(seen.bookUploadedAt.slice(0, 10), "2026-12-01");
  // The SHA-256 of that HTML in UTF-8, which the player compares with the page as it is now.
  assertEquals(
    seen.pageHtmlSha256,
    "60bf46d669282a07119cbb13bc3a202bcc4869002ec4e4710ffe4fd2c72a48fc"
  );
  assertEquals(
    seen.comments.map((c: any) => [c.body, c.authorName, c.isMine, c.hasScreenshot]),
    [["Too fast", "uploader", false, true], ["Which part?", "staff", true, false]]
  );
  const answered = await book.ask("staff", `/${thread.id}/${thread.id}:screenshot`);
  assertEquals(new Uint8Array(await answered.arrayBuffer()), picture.bytes);

  const edited = await book.get("staff", `/${thread.id}/${seen.comments[1].id}:edit`, {
    body: "Which part of it?",
  });
  assertEquals(edited.comments[1].body, "Which part of it?");
  assert(edited.comments[1].editedAt);

  const resolved = await book.get("staff", `/${thread.id}:resolve`, {});
  assertEquals(resolved.resolvedByName, "staff");
  assert(resolved.resolvedAt);
  const reopened = await book.get("uploader", `/${thread.id}:reopen`, {});
  assertEquals([reopened.resolvedByName, reopened.resolvedAt], [null, null]);
});

testWithDatabase("what someone may not do changes nothing", async (book) => {
  const thread = await book.get("uploader", "", kNewThread);
  await book.get("staff", `/${thread.id}`, { body: "Which part?" });
  const { threads: before } = await book.get("uploader");
  const refusal = async (...args: Parameters<Book["ask"]>) => {
    const response = await book.ask(...args);
    await response.body?.cancel();
    return response.status;
  };

  assertEquals(await refusal("stranger"), 403);
  assertEquals(await refusal("stranger", "", kNewThread), 403);
  assertEquals(await refusal("stranger", `/${thread.id}:resolve`, {}), 403);
  const own = `/${thread.id}/${thread.id}`;
  assertEquals(await refusal("staff", `${own}:edit`, { body: "Mine now" }), 403);
  assertEquals(await refusal("staff", `${own}:delete`, {}), 403);
  assertEquals(await refusal("uploader", `${own}:delete`, {}), 409); // it has a reply

  assertEquals((await book.get("uploader")).threads, before);
});

testWithDatabase("someone may comment only while they are invited", async (book) => {
  const invitation = {
    email: "stranger@example.com",
    parse_environment: "dev",
    book_tag: tagOf(book.id),
  };
  const status = async () => {
    const response = await book.ask("stranger");
    await response.body?.cancel();
    return response.status;
  };
  await askDatabase("POST", "invited_reviewers", { ...invitation, parse_environment: "prod" });
  assertEquals(await status(), 403);

  await askDatabase("POST", "invited_reviewers", invitation);
  const thread = await book.get("stranger", "", kNewThread);
  await book.get("uploader", `/${thread.id}`, { body: "Which part?" });
  const { threads: [seen] } = await book.get("stranger", "");
  assertEquals(seen.comments.map((c: any) => c.authorName), ["stranger", "uploader"]);

  await askDatabase("DELETE", `invited_reviewers?book_tag=eq.${tagOf(book.id)}`);
  assertEquals(await status(), 403);
});

testWithDatabase("deleting the only comment removes the thread", async (book) => {
  const thread = await book.get("uploader", "", kNewThread);
  const path = `/${thread.id}/${thread.id}:delete`;
  assertEquals(await book.get("uploader", path, {}), null);
  assertEquals((await book.get("uploader")).threads, []);
});

testWithDatabase("the largest that the function lets in fits", async (book) => {
  const picture = makeJpeg(2 * 1024 * 1024);
  const pageHtml = "é".repeat(1024 * 1024);
  const thread = await book.get("uploader", "", {
    ...kNewThread,
    body: "x".repeat(5000),
    screenshot: picture.dataUrl,
    pageHtml,
  });
  assertEquals(thread.comments[0].body.length, 5000);
  const [row] = await askDatabase(
    "GET",
    `review_comments?select=page_html&id=eq.${thread.id}`
  );
  assert(row.page_html === pageHtml);
  const answered = await book.ask("uploader", `/${thread.id}/${thread.id}:screenshot`);
  const bytes = new Uint8Array(await answered.arrayBuffer());
  assert(bytes.length === picture.bytes.length && bytes.every((b, i) => b === picture.bytes[i]));
});

testWithDatabase("a worker claims a thread and answers it", async (book) => {
  const { id } = await book.get("uploader", "", kNewThread);
  assert(await book.isAwaitingReply(id));

  const claimId = await claim(id, "Fixer");
  assert(claimId);
  assertEquals(await claim(id, "Other"), null);
  assertEquals(await book.isAwaitingReply(id), false);
  assertEquals((await book.get("uploader")).threads[0].claimedByName, "Fixer");

  assertEquals(await answer(claimId, "Slowed it down"), true);
  assertEquals(await answer(claimId, "Again"), false);
  const { threads: [thread] } = await book.get("uploader");
  assertEquals(thread.claimedByName, null);
  assertEquals(
    thread.comments.map((c: any) => [c.body, c.authorName, c.authorIsBot, c.isMine]),
    [["Too fast", "uploader", false, true], ["Slowed it down", "Fixer", true, false]]
  );
  assertEquals(await book.isAwaitingReply(id), false);

  await book.get("uploader", `/${id}`, { body: "Still too fast" });
  assert(await book.isAwaitingReply(id));
  await book.get("uploader", `/${id}:resolve`, {});
  assertEquals(await book.isAwaitingReply(id), false);
});

testWithDatabase("a comment made while a worker is busy waits for the next one", async (book) => {
  const { id } = await book.get("uploader", "", kNewThread);
  const claimId = await claim(id, "Fixer");
  await book.get("staff", `/${id}`, { body: "And the music is too loud" });
  assertEquals(await answer(claimId!, "Slowed it down"), true);
  assert(await book.isAwaitingReply(id));
});
