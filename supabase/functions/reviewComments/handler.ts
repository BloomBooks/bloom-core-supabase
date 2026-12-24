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
    if (error instanceof Refusal) {
      return new Response(error.message, { status: error.status, headers });
    }
    // Without our CORS headers, a browser would not even let the player see that this was a 500.
    console.error(error);
    return new Response("Something went wrong", { status: 500, headers });
  }
}

// bloom-player runs inside apps as well as on Bloom Library, so its pages have many origins. That is
// safe here: a request gets nothing without a session token, which no browser adds by itself.
// workerOnly would answer OPTIONS for just our own sites, so it needs these headers too if this
// function is ever wrapped in it.
function getAnyOriginCorsHeaders(req: Request): Record<string, string> {
  return {
    ...getCorsHeaders(req),
    "Access-Control-Allow-Origin": "*",
    // An open comments panel asks every minute; without this, each time would be two requests.
    "Access-Control-Max-Age": "7200",
  };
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
  const [user, books] = await Promise.all([
    token ? parseServer.getLoggedInUserInfo(token) : null,
    token ? findBooks(path.bookId, parseServer) : [],
  ]);
  if (!user) throw new Refusal(401, "Sign in to Bloom Library to see comments");
  const book = chooseBook(books, user);
  if (!(await mayReview(user, book, parseServer))) {
    throw new Refusal(
      403,
      "Only the uploader, invited reviewers and staff can comment on a book that is not a draft"
    );
  }

  const author = authorOf(user);
  const getThread = (id: string) =>
    store.getThread(environment, book.objectId, author.id, id);

  if (!threadId) {
    if (isRead) {
      const threads = await store.getThreads(
        environment,
        book.objectId,
        author.id
      );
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
    return Response.json(await getThread(newId), { headers });
  }

  // Check that the thread is this book's, since that is the book we checked permission for.
  const thread = await getThread(threadId);
  if (!thread) throw new Refusal(404, "No such thread");
  if (isRead) return await answerScreenshot(thread, commentId!, headers);
  await changeThread(thread, commentId, action, req, author);
  return Response.json((await getThread(threadId)) ?? null, { headers });
}

async function answerScreenshot(
  thread: store.Thread,
  commentId: string,
  headers: Record<string, string>
): Promise<Response> {
  const comment = findComment(thread, commentId);
  const screenshot = comment.hasScreenshot
    ? await store.getScreenshot(commentId)
    : undefined;
  if (!screenshot) throw new Refusal(404, "No such screenshot");
  return new Response(screenshot as BodyInit, {
    headers: {
      ...headers,
      "Content-Type": "image/jpeg",
      // A comment's screenshot never changes. The browser may keep it for the same login only.
      "Cache-Control": "private, max-age=86400",
      Vary: `${headers.Vary}, Authentication-Token`,
    },
  });
}

// Does what a POST about an existing thread asks for.
async function changeThread(
  thread: store.Thread,
  commentId: string | undefined,
  action: string | undefined,
  req: Request,
  author: store.Author
): Promise<void> {
  if (!commentId) {
    if (action === "resolve") return await store.setResolved(thread.id, author.name);
    if (action === "reopen") return await store.setResolved(thread.id, null);
    const content = parseContent(await readInput(req));
    return await store.addReply(thread.id, content, author);
  }
  if (!findComment(thread, commentId).isMine) {
    throw new Refusal(403, "Only the person who wrote a comment can change it");
  }
  if (action === "edit") {
    const body = parseBody(await readInput(req));
    return await store.editComment(commentId, body);
  }
  if (commentId === thread.id && thread.comments.length > 1) {
    throw new Refusal(409, "A comment that has replies cannot be deleted");
  }
  await store.deleteComment(commentId);
}

function findComment(thread: store.Thread, commentId: string): store.Comment {
  const comment = thread.comments.find((c) => c.id === commentId);
  if (!comment) throw new Refusal(404, "No such comment");
  return comment;
}

// The books that `id` names, which is either kind of id that kPath accepts.
async function findBooks(
  id: string,
  parseServer: BloomParseServer
): Promise<Book[]> {
  const where = id.length === 10 ? { objectId: id } : { bookInstanceId: id };
  const { books } = await parseServer.getBooks(JSON.stringify(where), [], {
    keys: "draft,uploader,lastUploaded,tags",
  });
  return books;
}

// Different people can upload the same book, and each upload is a book of its own on Bloom Library
// with the same bookInstanceId. The user's own is then the one they mean.
function chooseBook(books: Book[], user: User): Book {
  if (books.length === 0) throw new Refusal(404, "No such book");
  if (books.length === 1) return books[0];
  const own = books.find((b) => BloomParseServer.isUploader(user, b));
  if (!own) {
    throw new Refusal(
      409,
      "Several people uploaded this book; give its Bloom Library id"
    );
  }
  return own;
}

// Anyone signed in may comment on a draft. On any other book, only its uploader, staff and the
// people who have been invited to review it may.
async function mayReview(
  user: User,
  book: Book,
  parseServer: BloomParseServer
): Promise<boolean> {
  return (
    book.draft === true ||
    BloomParseServer.isUploader(user, book) ||
    (await parseServer.isModerator(user)) ||
    (await isInvited(user, book, parseServer))
  );
}

// The invited_reviewers table invites an email address to review the books that have a tag.
async function isInvited(
  user: User,
  book: Book,
  parseServer: BloomParseServer
): Promise<boolean> {
  if (!book.tags?.length) return false;
  const email = await parseServer.getVerifiedEmail(user);
  if (!email) return false;
  const invitedTags = await store.getInvitedTags(
    parseServer.getEnvironment(),
    email
  );
  return book.tags.some((tag) => invitedTags.includes(tag));
}

// Parse has no name for a person, only an email address. Other people see just the part before
// the @, because on a draft they can be anyone who has signed up.
function authorOf(user: User): store.Author {
  const email = user.email || user.username;
  return { id: user.objectId, name: email.split("@")[0], email };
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
  return {
    body: parseBody(input),
    screenshot: parseScreenshot(input.screenshot),
  };
}

function parseBody(input: Input): string {
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (body === "" || body.length > kMaxBodyLength) {
    throw new Refusal(400, `body must have 1 to ${kMaxBodyLength} characters`);
  }
  return body;
}

function parseScreenshot(dataUrl: unknown): Uint8Array | null {
  if (dataUrl === undefined || dataUrl === null) return null;
  const prefix = "data:image/jpeg;base64,";
  let bytes = new Uint8Array();
  if (typeof dataUrl === "string" && dataUrl.startsWith(prefix)) {
    try {
      const binary = atob(dataUrl.slice(prefix.length));
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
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

function parsePath(pathname: string): Path | undefined {
  const match = kPath.exec(pathname);
  if (!match) return undefined;
  return {
    bookId: match[1],
    // As the database writes them, since we compare them with its answers.
    threadId: match[2]?.toLowerCase(),
    commentId: match[4]?.toLowerCase(),
    action: (match[3] ?? match[5])?.toLowerCase(),
  };
}
