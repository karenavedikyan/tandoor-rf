type Bucket = { count: number; windowStart: number };

const buckets = new Map<string, Bucket>();

export function resetLkAnalystChatRateLimitForTests(): void {
  buckets.clear();
}

export function checkLkAnalystChatRateLimit(
  userId: string,
  limitPerMinute: number,
): { ok: true } | { ok: false; retryAfterSec: number } {
  const now = Date.now();
  const windowMs = 60_000;
  const bucket = buckets.get(userId);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    buckets.set(userId, { count: 1, windowStart: now });
    return { ok: true };
  }
  if (bucket.count >= limitPerMinute) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.windowStart + windowMs - now) / 1000));
    return { ok: false, retryAfterSec };
  }
  bucket.count += 1;
  return { ok: true };
}