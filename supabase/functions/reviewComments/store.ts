import { Book } from "../_shared/BloomParseServer.ts";
import { Environment } from "../_shared/utils.ts";

// Reads and writes the review_comments table, and reads invited_reviewers. Their migrations
// describe them.

export type Author = { id: string; name: string; email: string };

// What someone wrote: the text, and perhaps a JPEG of the page with their highlighting on it.
export type Content = { body: string; screenshot: Uint8Array | null };

// What the person was looking at when they started a thread.
export type Viewed = {
  pageId: string;
  pageNumber: string | null;
  pageHtml: string | null;
  languageTag: string | null;
  playerSize: string | null;
  playerVersion: string | null;
};

export type Comment = {
  id: string;
  body: string;
  hasScreenshot: boolean;
  authorName: string;
  authorIsBot: boolean;
  isMine: boolean; // the person asking wrote it, so may edit or delete it
  createdAt: string;
  editedAt: string | null;
};

export type Thread = {
  id: string;
  pageId: string;
  pageNumber: string | null;
  bookUploadedAt: string | null;
  pageHtmlSha256: string | null;
  languageTag: string | null;
  claimedByName: string | null; // null unless a worker is at work on the thread now
  resolvedByName: string | null;
  resolvedAt: string | null;
  comments: Comment[]; // the one that started the thread, then the replies
};

const kComments = "review_comments";
const kCommentColumns =
  "id,body,has_screenshot,author_name,author_id,author_is_bot,created_at,edited_at";
const kThreadColumns =
  `${kCommentColumns},page_id,page_number,book_uploaded_at,page_html_sha256,language_tag,` +
  `active_claim_by,resolved_by_name,resolved_at,` +
  `replies:review_comments!parent_id(${kCommentColumns})`;

// `viewerId` is the Parse objectId of the person asking.
export async function getThreads(
  environment: Environment,
  bookId: string,
  viewerId: string,
  threadId?: string
): Promise<Thread[]> {
  const rows = await request(kComments, "GET", {
    select: kThreadColumns,
    parse_environment: `eq.${environment}`,
    book_id: `eq.${bookId}`,
    parent_id: "is.null",
    order: "created_at",
    "replies.order": "created_at",
    ...(threadId ? { id: `eq.${threadId}` } : {}),
  });
  return rows.map((row) => toThread(row, viewerId));
}

export async function getThread(
  environment: Environment,
  bookId: string,
  viewerId: string,
  threadId: string
): Promise<Thread | undefined> {
  return (await getThreads(environment, bookId, viewerId, threadId))[0];
}

// Returns the id of the new thread.
export async function startThread(
  environment: Environment,
  book: Book,
  viewed: Viewed,
  content: Content,
  author: Author
): Promise<string> {
  const [row] = await request(kComments, "POST", {}, {
    parse_environment: environment,
    book_id: book.objectId,
    book_uploaded_at: book.lastUploaded?.iso ?? null,
    page_id: viewed.pageId,
    page_number: viewed.pageNumber,
    page_html: viewed.pageHtml,
    page_html_sha256: viewed.pageHtml === null
      ? null
      : await sha256Hex(viewed.pageHtml),
    language_tag: viewed.languageTag,
    player_size: viewed.playerSize,
    player_version: viewed.playerVersion,
    ...commentRow(content, author),
  });
  return row.id;
}

export async function addReply(
  threadId: string,
  content: Content,
  author: Author
): Promise<void> {
  await request(kComments, "POST", {}, {
    parent_id: threadId,
    ...commentRow(content, author),
  });
}

export async function editComment(
  commentId: string,
  body: string
): Promise<void> {
  await request(kComments, "PATCH", { id: `eq.${commentId}` }, {
    body,
    edited_at: new Date().toISOString(),
  });
}

export async function deleteComment(commentId: string): Promise<void> {
  await request(kComments, "DELETE", { id: `eq.${commentId}` });
}

// Resolves the thread in this person's name, or reopens it when the name is null.
export async function setResolved(
  threadId: string,
  byName: string | null
): Promise<void> {
  await request(kComments, "PATCH", { id: `eq.${threadId}` }, {
    resolved_by_name: byName,
    resolved_at: byName === null ? null : new Date().toISOString(),
  });
}

export async function getScreenshot(
  commentId: string
): Promise<Uint8Array | undefined> {
  const [row] = await request(kComments, "GET", {
    select: "screenshot",
    id: `eq.${commentId}`,
  });
  return row?.screenshot ? fromPostgresHex(row.screenshot) : undefined;
}

// The tags of the books that this email address is invited to review.
export async function getInvitedTags(
  environment: Environment,
  email: string
): Promise<string[]> {
  const rows = await request("invited_reviewers", "GET", {
    select: "book_tag",
    parse_environment: `eq.${environment}`,
    // The table holds only lower case.
    email: `eq.${email.toLowerCase()}`,
  });
  return rows.map((row) => row.book_tag);
}

// Postgres writes bytes as \x followed by two hex digits for each. A screenshot can be 2 MB, so
// these loops avoid making an array element for each byte.
function toPostgresHex(bytes: Uint8Array): string {
  return "\\x" + toHex(bytes);
}
function fromPostgresHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2 - 1);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(2 * i + 2, 2 * i + 4), 16);
  }
  return bytes;
}
function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

function commentRow({ body, screenshot }: Content, author: Author) {
  return {
    body,
    screenshot: screenshot && toPostgresHex(screenshot),
    author_id: author.id,
    author_name: author.name,
    author_email: author.email,
    author_is_bot: false,
  };
}

function toComment(row: any, viewerId: string): Comment {
  return {
    id: row.id,
    body: row.body,
    hasScreenshot: row.has_screenshot,
    authorName: row.author_name,
    authorIsBot: row.author_is_bot,
    isMine: !row.author_is_bot && row.author_id === viewerId,
    createdAt: row.created_at,
    editedAt: row.edited_at,
  };
}

function toThread(row: any, viewerId: string): Thread {
  return {
    id: row.id,
    pageId: row.page_id,
    pageNumber: row.page_number,
    bookUploadedAt: row.book_uploaded_at,
    pageHtmlSha256: row.page_html_sha256,
    languageTag: row.language_tag,
    claimedByName: row.active_claim_by,
    resolvedByName: row.resolved_by_name,
    resolvedAt: row.resolved_at,
    comments: [row, ...row.replies].map((c) => toComment(c, viewerId)),
  };
}

// Asks the database, which answers with the rows read or written: just their ids, unless `params`
// selects other columns. Supabase gives every function the two variables used here.
async function request(
  table: string,
  method: string,
  params: Record<string, string>,
  body?: unknown
): Promise<any[]> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const url = `${Deno.env.get("SUPABASE_URL")}/rest/v1/${table}?` +
    new URLSearchParams({ select: "id", ...params });
  const response = await fetch(url, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    console.error(
      `${table} ${method} failed: ${response.status} ${await response.text()}`
    );
    throw new Error(`${table} ${method} failed: ${response.status}`);
  }
  return await response.json();
}
