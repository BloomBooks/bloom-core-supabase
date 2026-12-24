export type SignIn = {
  verifiedEmail?: string | null; // null when Parse has none for the account
  authProvider?: string;
};

// The part of Parse that the reviewComments function uses, for tests to answer its requests with.
// The people are named by their session tokens, and "staff" is a moderator. The last parameter says how
// the person signed in, when that was not through Bloom Library with the email address of their account.
// Returns undefined for a request that is not to Parse.
export function answerAsParse(
  url: URL,
  init: RequestInit | undefined,
  books: { objectId: string; draft: boolean; uploader: string; tags?: string[] }[],
  { verifiedEmail, authProvider = "bloom" }: SignIn = {}
): Response | undefined {
  if (url.pathname.endsWith("/users/me")) {
    const objectId = new Headers(init?.headers).get("X-Parse-Session-Token");
    const email = `${objectId}@example.com`;
    return Response.json({
      objectId,
      email,
      sessionToken: objectId,
      authData: verifiedEmail === null ? undefined : { bloom: { id: verifiedEmail ?? email } },
    });
  }
  if (url.pathname.endsWith("/sessions/me")) {
    return Response.json({ createdWith: { action: "login", authProvider } });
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
