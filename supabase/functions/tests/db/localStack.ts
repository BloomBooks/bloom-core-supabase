// How to reach the local Supabase stack, for the tests in this folder.

export const kLocalUrl = `http://127.0.0.1:${Deno.env.get("SUPABASE_API_PORT") ?? 54321}`;
// Every local stack has this secret. It opens nothing else, so these tests cannot reach a project.
const kLocalJwtSecret = "super-secret-jwt-token-with-at-least-32-characters-long";
export const kLocalKey = await makeKey("service_role");
export const kLocalPublicKey = await makeKey("anon");

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function makeKey(role: string): Promise<string> {
  const encode = (text: string) => new TextEncoder().encode(text);
  const part = (value: unknown) => base64Url(encode(JSON.stringify(value)));
  const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${
    part({ role, exp: Math.floor(Date.now() / 1000) + 3600 })
  }`;
  const key = await crypto.subtle.importKey(
    "raw",
    encode(kLocalJwtSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encode(unsigned));
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}
