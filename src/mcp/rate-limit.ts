import { MCP_RATE_LIMIT_PER_MINUTE } from "./constants";

type Bucket = { count: number; windowStart: number };

const buckets = new Map<string, Bucket>();

export function resetMcpRateLimitForTests(): void {
  buckets.clear();
}

export function checkMcpRateLimit(tokenId: string): { ok: true } | { ok: false; retryAfterSec: number } {
  const now = Date.now();
  const windowMs = 60_000;
  const bucket = buckets.get(tokenId);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    buckets.set(tokenId, { count: 1, windowStart: now });
    return { ok: true };
  }
  if (bucket.count >= MCP_RATE_LIMIT_PER_MINUTE) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.windowStart + windowMs - now) / 1000));
    return { ok: false, retryAfterSec };
  }
  bucket.count += 1;
  return { ok: true };
}