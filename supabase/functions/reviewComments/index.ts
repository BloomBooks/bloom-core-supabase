import { handleReviewCommentsRequest } from "./handler.ts";

// Comments on the pages of a book, made while reading it in bloom-player.
// Example use: https://<project>.supabase.co/functions/v1/reviewComments/ZWI7FUQnDd
// This is not wrapped in workerOnly; kFunctionsOpenToOthers says why.
Deno.serve(handleReviewCommentsRequest);
