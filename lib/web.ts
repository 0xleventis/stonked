import { NextRequest } from "next/server";
import { corsJson } from "./cors";
import { tryRateLimit } from "./store";

// Shared plumbing for the website's own (non-cron, non-Telegram) API routes.

export const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function clientIp(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
}

/** Returns a 429 response if this IP is over its budget for `bucket`, otherwise null. A Redis outage
 * fails open — rate limiting is abuse protection, not something worth taking the whole feature down for. */
export async function rateLimited(req: NextRequest, bucket: string, limit: number, windowSeconds: number): Promise<Response | null> {
  try {
    if (await tryRateLimit(bucket, clientIp(req), limit, windowSeconds)) return null;
  } catch {
    return null;
  }
  return corsJson({ error: "Slow down a little — too many requests. Try again in a minute." }, 429);
}

export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}
