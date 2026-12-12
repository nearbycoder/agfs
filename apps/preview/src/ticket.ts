export const previewTypes = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "application/pdf", "text/plain",
]);
export interface PreviewTicket { key: string; type: string; name: string; exp: number }

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function getKey(secret: string): Promise<CryptoKey> {
  let cached = keyCache.get(secret);
  if (!cached) {
    if (keyCache.size >= 16) keyCache.clear();
    cached = crypto.subtle.importKey("raw", textEncoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    keyCache.set(secret, cached);
  }
  return cached;
}

export async function signTicket(ticket: PreviewTicket, secret: string) {
  const data = encode(textEncoder.encode(JSON.stringify(ticket)));
  const sig = await crypto.subtle.sign("HMAC", await getKey(secret), textEncoder.encode(data));
  return `${data}.${encode(new Uint8Array(sig))}`;
}

export async function verifyTicket(token: string, secret: string): Promise<PreviewTicket | null> {
  try {
    if (token.length > 12000) return null;
    const dot = token.indexOf(".");
    if (dot <= 0 || token.indexOf(".", dot + 1) !== -1) return null;
    const data = token.slice(0, dot), sig = token.slice(dot + 1);
    if (!sig || !(await crypto.subtle.verify("HMAC", await getKey(secret), decode(sig), textEncoder.encode(data))))
      return null;
    const ticket = JSON.parse(textDecoder.decode(decode(data)));
    const now = Date.now();
    if (typeof ticket.key !== "string" || typeof ticket.name !== "string" || !previewTypes.has(ticket.type) ||
        !Number.isFinite(ticket.exp) || ticket.exp <= now || ticket.exp > now + 5 * 60_000)
      return null;
    return ticket;
  } catch { return null; }
}
