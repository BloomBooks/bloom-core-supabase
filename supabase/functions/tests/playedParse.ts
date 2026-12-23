// The part of Parse that the reviewComments function uses, for tests to answer its requests with.
// The people are named by their session tokens, and "staff" is a moderator.
// Returns undefined for a request that is not to Parse.
export function answerAsParse(
  url: URL,
  init: RequestInit | undefined,
  books: { objectId: string; draft: boolean; uploader: string }[]
): Response | undefined {
  if (url.pathname.endsWith("/users/me")) {
    const objectId = new Headers(init?.headers).get("X-Parse-Session-Token");
    return Response.json({ objectId, email: `${objectId}@example.com` });
  }
  if (url.pathname.endsWith("/roles")) {
    const isStaff = url.searchParams.get("where")!.includes('"staff"');
    return Response.json({ results: isStaff ? [{}] : [] });
  }
  if (url.pathname.endsWith("/classes/books")) {
    return Response.json({
      results: books.map((book) => ({
        ...book,
        uploader: { objectId: book.uploader },
        lastUploaded: { iso: "2026-12-01T00:00:00Z" },
      })),
    });
  }
}
