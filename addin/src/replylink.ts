// For Outlook versions without Base64 attachments in reply forms (Outlook on Mac: no Mailbox 1.15).
// The file is encrypted here with a fresh AES-256-GCM key, only the ciphertext is uploaded, and Outlook
// gets a short-lived link carrying the key, which it fetches to attach the file to the reply.
// See api/_replyfile.ts for what the server keeps (ciphertext only, 10 minutes at most).

/** The biggest file (before encryption) that can go through a link. */
export const MAX_LINK_FILE_BYTES = 4 * 1024 * 1024 - 64;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function fromBase64(b64: string) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Uploads one file and returns the link Outlook should fetch it from. */
export async function replyLink(base64: string, name: string): Promise<string> {
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, fromBase64(base64)));
  const body = new Uint8Array(iv.length + cipher.length);
  body.set(iv);
  body.set(cipher, iv.length);

  const base = new URL("/api/reply", location.href);
  const res = await fetch(base, { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
  const data = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!res.ok || !data.id) throw new Error(data.error ?? `The file couldn't be prepared for the reply (HTTP ${res.status}).`);
  base.search = new URLSearchParams({ id: data.id, k: b64url(keyBytes), name }).toString();
  return base.toString();
}
