import { assertEquals } from "@std/assert";
import { handleReviewCommentsRequest } from "../reviewComments/handler.ts";
import { answerAsParse, SignIn } from "./playedParse.ts";

const kBookId = "abcde12345";
const kThreadId = "11111111-2222-3333-4444-555555555555";
const kReplyId = "aaaaaaaa-7777-8888-9999-000000000000";
const kJpegUrl = "data:image/jpeg;base64," +
  btoa(String.fromCharCode(0xff, 0xd8, 0xff, 1));
const kNewThread = { pageId: "page-a", body: "Issue" };

type Person = "uploader" | "staff" | "other";
type Write = { method: string; params: URLSearchParams; row: any };
type Invitation = { email: string; parse_environment: string; book_tag: string };
type Options = {
  path?: string;
  method?: string;
  body?: unknown;
  as?: Person;
  draft?: boolean;
  uploaders?: string[]; // one for each copy of the book on Bloom Library
  tags?: string[]; // of the book
  invitations?: Invitation[]; // the rows of invited_reviewers
  signIn?: SignIn;
  threadExists?: boolean;
  databaseFails?: boolean;
  thread?: Record<string, unknown>; // columns that differ from an ordinary thread's
};

const commentRow = (id: string, author: Person | "bot", createdAt: string) => ({
  id,
  body: "Issue",
  has_screenshot: true,
  author_name: author,
  author_id: author === "bot" ? null : author,
  author_is_bot: author === "bot",
  created_at: createdAt,
  edited_at: null,
});

// Sends a request to the function while Parse and the database are played by this function.
// The thread in the database was started by the uploader. The people are named by their session
// tokens. Returns the response and what was written.
async function ask(
  options: Options
): Promise<{
  status: number;
  text: string;
  headers: Headers;
  writes: Write[];
}> {
  const writes: Write[] = [];
  const threadRow = {
    ...commentRow(kThreadId, "uploader", "2026-12-22T00:00:00Z"),
    page_id: "page-a",
    page_number: "2",
    book_uploaded_at: null,
    page_html_sha256: null,
    language_tag: null,
    active_claim_by: null,
    resolved_by_name: null,
    resolved_at: null,
    replies: [] as unknown[],
    ...options.thread,
  };
  const play = (input: string | URL, init: RequestInit = {}): Response => {
    const url = new URL(input);
    const books = (options.uploaders ?? ["uploader"]).map((uploader, i) => ({
      objectId: i === 0 ? kBookId : `copy${i}`,
      draft: options.draft ?? false,
      uploader,
      tags: options.tags,
    }));
    const parseAnswer = answerAsParse(url, init, books, options.signIn);
    if (parseAnswer) return parseAnswer;
    if (url.pathname.endsWith("/invited_reviewers")) {
      const params = url.searchParams;
      return Response.json(
        (options.invitations ?? []).filter((row) =>
          params.get("email") === `eq.${row.email}` &&
          params.get("parse_environment") === `eq.${row.parse_environment}`
        )
      );
    }
    if (url.pathname.endsWith("/review_comments")) {
      if (options.databaseFails) return new Response("down", { status: 503 });
      if (init.method !== "GET") {
        writes.push({
          method: init.method!,
          params: url.searchParams,
          row: init.body && JSON.parse(init.body as string),
        });
      }
      if (url.searchParams.get("select") === "screenshot") {
        return Response.json([{ screenshot: "\\xffd8ff01" }]);
      }
      return Response.json(options.threadExists === false ? [] : [threadRow]);
    }
    throw new Error("unexpected request to " + url);
  };
  const realFetch = globalThis.fetch;
  const previousUrl = Deno.env.get("SUPABASE_URL");
  globalThis.fetch = ((input: string | URL, init?: RequestInit) =>
    Promise.resolve(play(input, init))) as typeof fetch;
  Deno.env.set("SUPABASE_URL", "http://database");
  try {
    const response = await handleReviewCommentsRequest(
      new Request(
        `https://x/functions/v1/reviewComments/${options.path ?? kBookId}?env=dev`,
        {
          method: options.method ?? "GET",
          headers: options.as ? { "Authentication-Token": options.as } : {},
          body: options.body === undefined
            ? undefined
            : JSON.stringify(options.body),
        }
      )
    );
    return {
      status: response.status,
      text: await response.text(),
      headers: response.headers,
      writes,
    };
  } finally {
    globalThis.fetch = realFetch;
    if (previousUrl === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", previousUrl);
  }
}

const post = (as: Person, path: string, body?: unknown, more: Options = {}) =>
  ask({ as, method: "POST", path, body, ...more });

for (
  const { as, draft, status } of [
    { as: undefined, draft: true, status: 401 },
    { as: undefined, draft: false, status: 401 },
    { as: "other", draft: true, status: 200 },
    { as: "other", draft: false, status: 403 },
    { as: "uploader", draft: false, status: 200 },
    { as: "staff", draft: false, status: 200 },
  ] as const
) {
  const book = draft ? "a draft" : "a book that is not a draft";
  Deno.test(`reviewComments - ${as ?? "someone signed out"} gets ${status} on ${book}`, async () => {
    assertEquals((await ask({ as, draft })).status, status);
    const screenshotPath = `${kBookId}/${kThreadId}/${kThreadId}:screenshot`;
    assertEquals(
      (await ask({ as, draft, path: screenshotPath })).status,
      status
    );
    const started = await ask({ as, draft, method: "POST", body: kNewThread });
    assertEquals(started.status, status);
    assertEquals(started.writes.length, status === 200 ? 1 : 0);
  });
}

const kInvitation = {
  email: "other@example.com",
  parse_environment: "dev",
  book_tag: "tag:project",
};
for (
  const { name, status, options } of [
    { name: "an invited reviewer", status: 200, options: {} },
    {
      name: "an invited reviewer who capitalizes their address",
      status: 200,
      options: { signIn: { verifiedEmail: "Other@Example.com" } },
    },
    {
      name: "a reviewer who is invited to other books",
      status: 403,
      options: { invitations: [{ ...kInvitation, book_tag: "tag:project-2" }] },
    },
    { name: "an invited reviewer, on a book with no tags,", status: 403, options: { tags: undefined } },
    {
      name: "a reviewer who is invited on another Parse server",
      status: 403,
      options: { invitations: [{ ...kInvitation, parse_environment: "prod" }] },
    },
    {
      name: "someone else",
      status: 403,
      options: { invitations: [{ ...kInvitation, email: "another@example.com" }] },
    },
    {
      name: "someone who states an invited address, but proved another,",
      status: 403,
      options: { signIn: { verifiedEmail: "impostor@example.com" } },
    },
    {
      name: "someone who states an invited address, and proved none,",
      status: 403,
      options: { signIn: { verifiedEmail: undefined } },
    },
    {
      name: "someone who signed in to an invited account with a password",
      status: 403,
      options: { signIn: { authProvider: "password" } },
    },
  ] as { name: string; status: number; options: Options }[]
) {
  Deno.test(`reviewComments - ${name} gets ${status}`, async () => {
    const all = { tags: ["topic:Math", "tag:project"], invitations: [kInvitation], ...options };
    assertEquals((await ask({ as: "other", ...all })).status, status);
    const started = await post("other", kBookId, kNewThread, all);
    assertEquals(started.status, status);
    assertEquals(started.writes.length, status === 200 ? 1 : 0);
  });
}

Deno.test("reviewComments - a new thread records who wrote it and what they were looking at", async () => {
  const { writes } = await post("uploader", kBookId, {
    pageId: "page-a",
    pageNumber: "2",
    pageHtml: "<div>é</div>",
    languageTag: "fr",
    playerSize: "900x620",
    playerVersion: "2.23.0",
    body: " Issue ",
    screenshot: kJpegUrl,
    author_name: "someone else",
  });
  assertEquals(writes[0].row, {
    parse_environment: "dev",
    book_id: kBookId,
    book_uploaded_at: "2026-12-01T00:00:00Z",
    page_id: "page-a",
    page_number: "2",
    page_html: "<div>é</div>",
    page_html_sha256: "60bf46d669282a07119cbb13bc3a202bcc4869002ec4e4710ffe4fd2c72a48fc",
    language_tag: "fr",
    player_size: "900x620",
    player_version: "2.23.0",
    body: "Issue",
    screenshot: "\\xffd8ff01",
    author_id: "uploader",
    author_name: "uploader",
    author_email: "uploader@example.com",
    author_is_bot: false,
  });
});

for (
  const { name, uploaders, status, bookId } of [
    { name: "the only copy", uploaders: ["staff"], status: 200, bookId: kBookId },
    { name: "the user's own copy", uploaders: ["staff", "uploader"], status: 200, bookId: "copy1" },
    { name: "copies that are all other people's", uploaders: ["staff", "other"], status: 409, bookId: undefined },
  ]
) {
  Deno.test(`reviewComments - a book named by its instance id: ${name}`, async () => {
    const result = await post("uploader", crypto.randomUUID(), kNewThread, {
      uploaders,
      draft: true,
    });
    assertEquals(result.status, status);
    assertEquals(result.writes[0]?.row.book_id, bookId);
  });
}

Deno.test("reviewComments - a page on any site may ask, in an app too", async () => {
  const response = await handleReviewCommentsRequest(
    new Request(`https://x/reviewComments/${kBookId}`, {
      method: "OPTIONS",
      headers: { origin: "https://an-app.example" },
    })
  );
  assertEquals(response.status, 204);
  assertEquals(response.headers.get("access-control-allow-origin"), "*");
});

Deno.test("reviewComments - a page can see that the server failed, but not how", async () => {
  const { status, text, headers } = await ask({
    as: "staff",
    databaseFails: true,
  });
  assertEquals(status, 500);
  assertEquals(text, "Something went wrong");
  assertEquals(headers.get("access-control-allow-origin"), "*");
});

Deno.test("reviewComments - ids may be written in capital letters", async () => {
  const path = `${kBookId}/${kThreadId}/${kReplyId}`.toUpperCase();
  const { status, writes } = await post(
    "staff",
    path.replace(kBookId.toUpperCase(), kBookId) + ":edit",
    { body: "Better words" },
    { thread: kStaffReply }
  );
  assertEquals(status, 200);
  assertEquals(writes[0].params.get("id"), `eq.${kReplyId}`);
});

Deno.test("reviewComments - emails are not given out", async () => {
  const { text } = await ask({ as: "staff" });
  assertEquals(text.includes("@example.com"), false);
});

Deno.test("reviewComments - a reply goes in its thread", async () => {
  const { status, writes } = await post("staff", `${kBookId}/${kThreadId}`, {
    body: "Still wrong",
  });
  assertEquals(status, 200);
  assertEquals(writes[0].row.parent_id, kThreadId);
  assertEquals(writes[0].row.body, "Still wrong");
});

Deno.test("reviewComments - resolving records who did it, and reopening clears it", async () => {
  const act = async (action: string) =>
    (await post("staff", `${kBookId}/${kThreadId}:${action}`)).writes[0];
  const resolved = await act("resolve");
  assertEquals(resolved.method, "PATCH");
  assertEquals(resolved.params.get("id"), `eq.${kThreadId}`);
  assertEquals(resolved.row.resolved_by_name, "staff");
  assertEquals((await act("reopen")).row, {
    resolved_by_name: null,
    resolved_at: null,
  });
});

const kStaffReply = {
  replies: [commentRow(kReplyId, "staff", "2026-12-22T01:00:00Z")],
};
for (
  const { name, as, commentId, thread, action, status } of [
    { name: "the author edits a comment", as: "uploader", commentId: kThreadId, thread: {}, action: "edit", status: 200 },
    { name: "someone else, though staff, edits a comment", as: "staff", commentId: kThreadId, thread: {}, action: "edit", status: 403 },
    { name: "the author deletes a comment", as: "uploader", commentId: kThreadId, thread: {}, action: "delete", status: 200 },
    { name: "someone else deletes a comment", as: "staff", commentId: kThreadId, thread: {}, action: "delete", status: 403 },
    { name: "the author deletes a comment that has replies", as: "uploader", commentId: kThreadId, thread: kStaffReply, action: "delete", status: 409 },
    { name: "the author deletes a reply", as: "staff", commentId: kReplyId, thread: kStaffReply, action: "delete", status: 200 },
    { name: "someone edits a comment of another thread", as: "staff", commentId: kReplyId, thread: {}, action: "edit", status: 404 },
  ] as const
) {
  Deno.test(`reviewComments - ${name}: ${status}`, async () => {
    const result = await post(
      as,
      `${kBookId}/${kThreadId}/${commentId}:${action}`,
      { body: "Better words" },
      { thread }
    );
    assertEquals(result.status, status);
    assertEquals(result.writes.length, status === 200 ? 1 : 0);
    if (status === 200) {
      const [write] = result.writes;
      assertEquals(write.params.get("id"), `eq.${commentId}`);
      assertEquals(write.method, action === "edit" ? "PATCH" : "DELETE");
      if (action === "edit") assertEquals(write.row.body, "Better words");
    }
  });
}

Deno.test("reviewComments - a thread says which worker is at work on it", async () => {
  const { text } = await ask({
    as: "staff",
    thread: { active_claim_by: "Worker" },
  });
  assertEquals(JSON.parse(text).threads[0].claimedByName, "Worker");
});

for (
  const { name, status, options } of [
    { name: "a blank comment", status: 400, options: { body: { ...kNewThread, body: "  " } } },
    { name: "a comment that is too long", status: 400, options: { body: { ...kNewThread, body: "x".repeat(5001) } } },
    { name: "a thread with no page", status: 400, options: { body: { body: "Issue" } } },
    {
      name: "a screenshot that is not a JPEG",
      status: 400,
      options: {
        body: { ...kNewThread, screenshot: "data:image/jpeg;base64," + btoa("<html>") },
      },
    },
    {
      name: "a screenshot that is too large",
      status: 400,
      options: {
        body: {
          ...kNewThread,
          screenshot: "data:image/jpeg;base64," +
            btoa(String.fromCharCode(0xff, 0xd8, 0xff) + "x".repeat(2 * 1024 * 1024)),
        },
      },
    },
    { name: "a book that does not exist", status: 404, options: { uploaders: [], body: kNewThread } },
    {
      name: "a thread that is not this book's",
      status: 404,
      options: { threadExists: false, path: `${kBookId}/${kThreadId}`, body: { body: "Reply" } },
    },
  ]
) {
  Deno.test(`reviewComments - refuses ${name}`, async () => {
    const result = await ask({ as: "staff", method: "POST", ...options });
    assertEquals(result.status, status);
    assertEquals(result.writes, []);
  });
}
