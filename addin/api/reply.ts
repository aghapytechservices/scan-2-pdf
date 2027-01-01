import { Redis } from "@upstash/redis";
import { handleReplyFile, type ReplyStore } from "./_replyfile.js";

// Same Upstash Redis as the phone relay (see phone.ts).
let redis: Redis | null = null;
function store(): ReplyStore {
  if (!redis) {
    const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) throw new Error("Storage isn't connected (no Redis variables).");
    redis = new Redis({ url, token, automaticDeserialization: false });
  }
  const r = redis;
  return {
    set: (key, value, ttl) => r.set(key, value, { ex: ttl }),
    get: (key) => r.get<string>(key),
    del: (...keys) => r.del(...keys),
    incr: (key) => r.incr(key),
    expire: (key, ttl) => r.expire(key, ttl),
  };
}

async function route(request: Request): Promise<Response> {
  let s: ReplyStore;
  try {
    s = store();
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({ error: "Replies from Mac aren't set up on this server yet." }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
  return handleReplyFile(request, s);
}

export const GET = route;
export const HEAD = route;
export const POST = route;
