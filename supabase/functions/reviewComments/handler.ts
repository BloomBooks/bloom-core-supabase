import BloomParseServer, { Book, User } from "../_shared/BloomParseServer.ts";
import { getCorsHeaders, getEnvironment } from "../_shared/utils.ts";
import * as store from "./store.ts";

// Comments on the pages of a book, for the comments panel in bloom-player. {bookId} is the book's
// id on Bloom Library or, for a player that does not know that, its bookInstanceId:
//   GET  /reviewComments/{bookId}                               - its threads, oldest first
//   POST /reviewComments/{bookId}                               - start a thread: { pageId, body,
//            pageNumber?, screenshot?, pageHtml?, languageTag?, playerSize?, playerVersion? }
//   POST /reviewComments/{bookId}/{threadId}                    - reply: { body, screenshot? }
//   POST /reviewComments/{bookId}/{threadId}:resolve            - mark the thread done
//   POST /reviewComments/{bookId}/{threadId}:reopen
//   POST /reviewComments/{bookId}/{threadId}/{commentId}:edit   - one's own comment: { body }
//   POST /reviewComments/{bookId}/{threadId}/{commentId}:delete - one's own comment
//   GET  /reviewComments/{bookId}/{threadId}/{commentId}:screenshot - a JPEG
// A screenshot is sent as the data URL of a JPEG: the page, with the person's highlighting on it.
// Each POST answers with the thread as it now is, or null when the thread itself was deleted.
// Every request needs a Bloom Library login, as its Parse session token in the Authentication-Token
// header. See mayReview for who is let in.
export async function handleReviewCommentsRequest(
  req: Request
): Promise<Response> {
  const headers = getAnyOriginCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  try {
    return await answer(req, headers);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return new Response(error.message, { status: error.status, headers });
  }
}

// bloom-player runs inside apps as well as on Bloom Library, so its pages have many origins. That is
// safe here: a request gets nothing without a session token, which no browser adds by itself.
function getAnyOriginCorsHeaders(req: Request): Record<string, string> {
  return { ...getCorsHeaders(req), "Access-Control-Allow-Origin": "*" };
}

class Refusal extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function answer(
  req: Request,
  headers: Record<string, string>
): Promise<Response> {
  const path = parsePath(new URL(req.url).pathname);
  if (!path) throw new Refusal(404, "Not found");
  const { threadId, commentId, action } = path;
  const isRead = action === "screenshot" || (!threadId && req.method === "GET");
  if (req.method !== (isRead ? "GET" : "POST")) {
    throw new Refusal(405, "Method not allowed");
  }

  const environment = getEnvironment(req);
  const parseServer = new BloomParseServer(environment);
  const token = req.headers.get("Authentication-Token");
  const user = token ? await parseServer.getLoggedInUserInfo(token) : null;
  if (!user) throw new Refusal(401, "Sign in to Bloom Library to see comments");

  const book = await findBook(path.bookId, user, parseServer);
  const bookId = book.objectId;
  if (!(await mayReview(user, book, parseServer))) {
    throw new Refusal(
      403,
      "Only the uploader and staff can comment on a book that is not a draft"
    );
  }
  const author = authorOf(user);

  if (!threadId) {
    if (isRead) {
      const threads = await store.getThreads(environment, bookId, author.email);
      return Response.json({ threads }, { headers });
    }
    const input = await readInput(req);
    const newId = await store.startThread(
      environment,
      book,
      parseViewed(input),
      parseContent(input),
      author
    );
    return Response.json(
      await store.getThread(environment, bookId, author.email, newId),
      { headers }
    );
  }

  // Check that the thread is this book's, since that is the book we checked permission for.
  const thread = await store.getThread(
    environment,
    bookId,
    author.email,
    threadId
  );
  if (!thread) throw new Refusal(404, "No such thread");

  if (commentId) {
    const comment = thread.comments.find((c) => c.id === commentId);
    if (!comment) throw new Refusal(404, "No such comment");
    if (action === "screenshot") {
      const screenshot = await store.getScreenshot(commentId);
      if (!screenshot) throw new Refusal(404, "No such screenshot");
      return new Response(screenshot as BodyInit, {
        headers: { ...headers, "Content-Type": "image/jpeg" },
      });
    }
    if (!comment.isMine) {
      throw new Refusal(403, "Only the person who wrote a comment can change it");
    }
    if (action === "edit") {
      await store.editComment(commentId, parseContent(await readInput(req)).body);
    } else {
      if (commentId === threadId && thread.comments.length > 1) {
        throw new Refusal(409, "A comment that has replies cannot be deleted");
      }
      await store.deleteComment(commentId);
    }
  } else if (action) {
    await store.setResolved(
      threadId,
      action === "resolve" ? author.name : null
    );
  } else {
    await store.addReply(threadId, parseContent(await readInput(req)), author);
  }
  return Response.json(
    (await store.getThread(environment, bookId, author.email, threadId)) ??
      null,
    { headers }
  );
}

// Different people can upload the same book, and each upload is a book of its own on Bloom Library
// with the same bookInstanceId. The user's own is then the one they mean.
async function findBook(
  id: string,
  user: User,
  parseServer: BloomParseServer
): Promise<Book> {
  const books = BloomParseServer.isValidDatabaseId(id)
    ? [await parseServer.getBookByDatabaseId(id)].filter((b) => !!b)
    : (await parseServer.getBooks(JSON.stringify({ bookInstanceId: id }))).books;
  if (books.length === 0) throw new Refusal(404, "No such book");
  const book = books.length === 1
    ? books[0]
    : books.find((b) => BloomParseServer.isUploader(user, b));
  if (!book) {
    throw new Refusal(409, "Several people uploaded this book; give its Bloom Library id");
  }
  return book;
}

// Anyone signed in may comment on a draft. On any other book, only its uploader and staff may.
export async function mayReview(
  user: User,
  book: Book,
  parseServer: BloomParseServer
): Promise<boolean> {
  return (
    book.draft === true ||
    BloomParseServer.isUploader(user, book) ||
    (await parseServer.isModerator(user))
  );
}

// Parse has no name for a person, only an email address. Other people see just the part before
// the @, because on a draft they can be anyone who has signed up.
function authorOf(user: User): store.Author {
  const email = user.email || user.username;
  return { name: email.split("@")[0], email };
}

type Input = Record<string, unknown>;

async function readInput(req: Request): Promise<Input> {
  const input = await req.json().catch(() => undefined);
  return input && typeof input === "object" ? input : {};
}

// The same limits as the checks on review_comments.
const kMaxBodyLength = 5000;
const kMaxScreenshotBytes = 2 * 1024 * 1024;
const kMaxPageHtmlLength = 1024 * 1024;

function parseContent(input: Input): store.Content {
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (body === "" || body.length > kMaxBodyLength) {
    throw new Refusal(400, `body must have 1 to ${kMaxBodyLength} characters`);
  }
  return { body, screenshot: parseScreenshot(input.screenshot) };
}

function parseScreenshot(dataUrl: unknown): Uint8Array | null {
  if (dataUrl === undefined || dataUrl === null) return null;
  const prefix = "data:image/jpeg;base64,";
  let bytes = new Uint8Array();
  if (typeof dataUrl === "string" && dataUrl.startsWith(prefix)) {
    try {
      bytes = Uint8Array.from(
        atob(dataUrl.slice(prefix.length)),
        (c) => c.charCodeAt(0)
      );
    } catch {
      // Not base64: refused below, as having none of a JPEG's bytes.
    }
  }
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!isJpeg || bytes.length > kMaxScreenshotBytes) {
    throw new Refusal(
      400,
      "screenshot must be the data URL of a JPEG of at most 2 MB"
    );
  }
  return bytes;
}

function parseViewed(input: Input): store.Viewed {
  const pageId = text(input.pageId, 200);
  if (!pageId) throw new Refusal(400, "pageId is missing");
  return {
    pageId,
    pageNumber: text(input.pageNumber, 20),
    // These help whoever acts on the comment, but it is worth having without them.
    pageHtml: text(input.pageHtml, kMaxPageHtmlLength),
    languageTag: text(input.languageTag, 100),
    playerSize: text(input.playerSize, 20),
    playerVersion: text(input.playerVersion, 100),
  };
}

// The value if it is a string of 1 to maxLength characters, and otherwise null.
function text(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value !== "" && value.length <= maxLength
    ? value
    : null;
}

type Path = {
  bookId: string;
  threadId?: string;
  commentId?: string;
  action?: string;
};

const kUuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const kColon = "(?::|%3A)";
const kPath = new RegExp(
  `/reviewComments/([0-9a-z]{10}|${kUuid})` +
    `(?:/(${kUuid})(?:${kColon}(resolve|reopen)` +
    `|/(${kUuid})${kColon}(edit|delete|screenshot))?)?/?$`,
  "i"
);

export function parsePath(pathname: string): Path | undefined {
  const match = kPath.exec(pathname);
  if (!match) return undefined;
  return {
    bookId: match[1],
    threadId: match[2],
    commentId: match[4],
    action: (match[3] ?? match[5])?.toLowerCase(),
  };
}
