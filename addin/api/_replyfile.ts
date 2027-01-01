/**
 * Reply files for Outlook versions that can't put a file into a reply directly (Outlook on Mac
 * doesn't support Mailbox 1.15, which added Base64 attachments to reply forms).
 *
 * Those versions can still open a reply with an attachment fetched from a URL. So the panel encrypts
 * the file (AES-256-GCM, a fresh key per file), uploads only the ciphertext, and hands Outlook a link
 * that carries the key. This server keeps the ciphertext under a random id for REPLY_TTL seconds at
 * most and never stores the key; it decrypts only while answering a request for that link. The file
 * is deleted after MAX_DOWNLOADS fetches or when it expires.
 */

export const REPLY_TTL = 10 * 60; // seconds
export const MAX_DOWNLOADS = 4; // Outlook may fetch more than once (a check, then the download)
export const MAX_FILE_BYTES = 4 * 1024 * 1024; // ciphertext; under Vercel's 4.5 MB request/response limit
const UPLOADS_PER_HOUR_PER_IP = 60;

export interface ReplyStore {
  set(key: string, value: string, ttlSeconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, ttlSeconds: number): Promise<unknown>;
}

const ID = /^[A-Za-z0-9_-]{22,64}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url without padding
const TYPES: Record<string, string> = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg" };

const keys = {
  file: (id: string) => `rf:${id}`,
  count: (id: string) => `rf:${id}:n`,
  rate: (ip: string) => `rf:rate:${ip}:${Math.floor(Date.now() / 3_600_000)}`,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (status: number, error: string) => json({ error }, status);

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const fromB64url = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

function clientIp(request: Request) {
  return (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
}

/** A safe download name: letters, digits, spaces and a few marks; .pdf or .jpg only. */
function safeName(raw: string | null) {
  const name = (raw ?? "").replace(/[^\w .()\-]+/g, "_").trim().slice(0, 120);
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return TYPES[ext] ? name : "Scan.pdf";
}

export async function handleReplyFile(request: Request, store: ReplyStore): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "POST") {
    const rate = keys.rate(clientIp(request));
    const n = await store.incr(rate);
    if (n === 1) await store.expire(rate, 3600);
    if (n > UPLOADS_PER_HOUR_PER_IP) return fail(429, "Too many files in an hour. Try again later.");

    const body = new Uint8Array(await request.arrayBuffer());
    if (body.length < 12 + 16 + 1) return fail(400, "The file is empty.");
    if (body.length > MAX_FILE_BYTES) return fail(413, "The file is too big to add to a reply this way (4 MB at most).");
    const id = b64url(crypto.getRandomValues(new Uint8Array(24)));
    await store.set(keys.file(id), Buffer.from(body).toString("base64"), REPLY_TTL);
    return json({ id, expiresIn: REPLY_TTL });
  }

  if (request.method === "GET" || request.method === "HEAD") {
    const id = url.searchParams.get("id") ?? "";
    const key = url.searchParams.get("k") ?? "";
    if (!ID.test(id) || !KEY.test(key)) return fail(400, "This link isn't valid.");
    const stored = await store.get(keys.file(id));
    if (!stored) return fail(404, "This file has expired. Scan again and reply from Scan 2 PDF.");
    const count = await store.incr(keys.count(id));
    if (count === 1) await store.expire(keys.count(id), REPLY_TTL);
    if (count > MAX_DOWNLOADS) {
      await store.del(keys.file(id), keys.count(id));
      return fail(404, "This file has expired. Scan again and reply from Scan 2 PDF.");
    }
    if (count === MAX_DOWNLOADS) await store.del(keys.file(id), keys.count(id));

    const data = new Uint8Array(Buffer.from(stored, "base64"));
    let plain: ArrayBuffer;
    try {
      const cryptoKey = await crypto.subtle.importKey("raw", fromB64url(key), "AES-GCM", false, ["decrypt"]);
      plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12) }, cryptoKey, data.slice(12));
    } catch {
      return fail(400, "This link isn't valid.");
    }
    const name = safeName(url.searchParams.get("name"));
    const type = TYPES[name.split(".").pop()!.toLowerCase()];
    const headers = {
      "content-type": type,
      "content-length": String(plain.byteLength),
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    return new Response(request.method === "HEAD" ? null : plain, { status: 200, headers });
  }

  return fail(405, "Method not allowed.");
}
