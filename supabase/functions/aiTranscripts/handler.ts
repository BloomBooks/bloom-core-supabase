import { sha256Hex } from "../_shared/utils.ts";

// Takes a transcript of a conversation in Bloom's AI Helper:
//   PUT /aiTranscripts/{conversationId} - keep this zip, in place of what was sent before
// Bloom makes up both the conversation's id (a UUID) and its secret (32 random bytes, as 64
// lowercase hex digits), which it sends in the X-Bloom-Transcript-Secret header each time.
// There is no way to read a transcript here.
// Installed copies of Bloom rely on this request and its answers: 204 when done, and otherwise a
// status of 400 or more with a sentence for the log.
export async function handleAiTranscriptsRequest(
  req: Request
): Promise<Response> {
  const id = kPath.exec(new URL(req.url).pathname)?.[1].toLowerCase();
  if (!id) return refuse(404, "Not found");
  if (req.method !== "PUT") return refuse(405, "Method not allowed");
  const secret = req.headers.get("X-Bloom-Transcript-Secret") ?? "";
  if (!/^[0-9a-f]{64}$/.test(secret)) {
    return refuse(400, "X-Bloom-Transcript-Secret must be 64 hex digits");
  }
  const zip = await readAtMost(req, kMaxBytes);
  if (!zip) return refuse(413, "The zip must be at most 10 MB");
  if ((await zip.slice(0, 4).text()) !== "PK\x03\x04") {
    return refuse(400, "The body must be a zip");
  }
  try {
    await save(await fileNameFor(id, secret), zip);
  } catch (error) {
    console.error(error);
    return refuse(500, "Something went wrong");
  }
  return new Response(null, { status: 204 });
}

// The same limit as the bucket's. A function has 256 MB of memory, for all the zips that it is taking
// at one time, and 150 seconds to answer, in which a slow connection must have sent the zip.
const kMaxBytes = 10 * 1024 * 1024;
const kPath =
  /\/aiTranscripts\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

function refuse(status: number, message: string): Response {
  return new Response(message, { status });
}

// The body, or undefined as soon as it turns out to be longer than `maxBytes`, so that a huge one
// does not fill our memory.
async function readAtMost(
  req: Request,
  maxBytes: number
): Promise<Blob | undefined> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  for await (const chunk of req.body ?? []) {
    length += chunk.length;
    if (length > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return new Blob(chunks);
}

// The file's name holds a hash of the conversation's secret. So whoever knows a conversation's id but
// not its secret can only make another file, and cannot replace this one. Everyone who may look at
// the database can see the names, and the hash does not tell them the secret.
async function fileNameFor(
  conversationId: string,
  secret: string
): Promise<string> {
  return `${conversationId}_${await sha256Hex(secret)}.zip`;
}

// Puts the zip in the private Storage bucket that the ai_transcripts migration makes, replacing the
// file of that name if there is one. Supabase gives every function the two variables used here.
async function save(fileName: string, zip: Blob): Promise<void> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const response = await fetch(
    `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/ai-transcripts/${fileName}`,
    {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/zip",
        "x-upsert": "true",
      },
      body: zip,
    }
  );
  const answer = await response.text();
  if (!response.ok) {
    throw new Error(`Saving failed: ${response.status} ${answer}`);
  }
}
