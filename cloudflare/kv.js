/**
 * Small helpers for the worker's KV namespaces, shared by the gateway (its
 * response cache and its login step) and the OPDS key check. A KV failure
 * never fails a request: reads and writes that fail are logged and otherwise
 * ignored.
 */

// The hex SHA-256 of `text`, for KV keys that must not hold what they name.
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

// Reads a key: its value, null when it is missing, or undefined when the
// namespace is missing or the read failed.
export async function readKv(kv, key) {
  try {
    return await kv.get(key);
  } catch (err) {
    console.error(`KV read failed: ${err?.message}`);
    return undefined;
  }
}

// Stores a value for `seconds` in the background, after the response has
// gone.
export function writeKvLater(kv, ctx, key, value, seconds) {
  ctx.waitUntil(
    (async () => {
      try {
        await kv.put(key, value, { expirationTtl: seconds });
      } catch (err) {
        console.error(`KV write failed: ${err?.message}`);
      }
    })()
  );
}
