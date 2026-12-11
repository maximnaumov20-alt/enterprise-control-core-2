export interface LoginRateLimiterOptions {
  maxEntries?: number;
  sweepEvery?: number;
  windowSeconds: number;
  maxAttempts: number;
  now?: () => number;
}

interface RateLimitBucket {
  attempts: number;
  resetAt: number;
}

export function createLoginRateLimiter(options: LoginRateLimiterOptions) {
  const maxEntries = options.maxEntries ?? 10_000;
  const sweepEvery = options.sweepEvery ?? 256;
  const now = options.now ?? Date.now;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be a positive integer');
  if (!Number.isInteger(sweepEvery) || sweepEvery < 1) throw new Error('sweepEvery must be a positive integer');
  if (!Number.isInteger(options.windowSeconds) || options.windowSeconds < 1) throw new Error('windowSeconds must be a positive integer');
  if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) throw new Error('maxAttempts must be a positive integer');

  const buckets = new Map<string, RateLimitBucket>();
  let checks = 0;

  function removeExpired(currentTime: number) {
    for (const [key, bucket] of buckets) {
      if (currentTime >= bucket.resetAt) buckets.delete(key);
    }
  }

  return {
    check(key: string): number | null {
      const currentTime = now();
      checks += 1;
      if (checks >= sweepEvery) {
        removeExpired(currentTime);
        checks = 0;
      }

      let bucket = buckets.get(key);
      if (bucket && currentTime >= bucket.resetAt) {
        buckets.delete(key);
        bucket = undefined;
      }

      if (!bucket) {
        // Never evict active identities: doing so would let an attacker reset
        // another client's failure counter by filling the map with new IPs.
        if (buckets.size >= maxEntries) return options.windowSeconds;
        bucket = { attempts: 0, resetAt: currentTime + options.windowSeconds * 1000 };
      }

      bucket.attempts += 1;
      buckets.set(key, bucket);
      if (bucket.attempts > options.maxAttempts) {
        return Math.max(Math.ceil((bucket.resetAt - currentTime) / 1000), 1);
      }
      return null;
    },
    get size() {
      return buckets.size;
    }
  };
}
