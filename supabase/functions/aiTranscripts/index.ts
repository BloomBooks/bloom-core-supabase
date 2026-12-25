import { workerOnly } from "../_shared/workerOnly.ts";
import { handleAiTranscriptsRequest } from "./handler.ts";

// Takes transcripts of AI Helper conversations from Bloom, when the person has turned that on.
// Example use: https://api.bloomlibrary.org/v1/aiTranscripts/<conversation id>
Deno.serve(workerOnly(handleAiTranscriptsRequest));
