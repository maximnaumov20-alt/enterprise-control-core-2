import assert from 'node:assert/strict';
import { createLoginRateLimiter } from '../server/login-rate-limiter';

let currentTime = 1_000;
const limiter = createLoginRateLimiter({
  maxAttempts: 1,
  windowSeconds: 10,
  maxEntries: 2,
  sweepEvery: 2,
  now: () => currentTime
});

assert.equal(limiter.check('client-a'), null);
assert.equal(limiter.check('client-a'), 10);
assert.equal(limiter.check('client-b'), null);
assert.equal(limiter.size, 2);

// Active entries are not evicted to make room for attacker-controlled new IPs.
assert.equal(limiter.check('client-c'), 10);
assert.equal(limiter.size, 2);

// Expired entries are reclaimed on the bounded periodic sweep.
currentTime += 10_000;
assert.equal(limiter.check('client-c'), 10); // sweep runs on the next scheduled check
assert.equal(limiter.check('client-c'), null);
assert.equal(limiter.size, 1);
assert.equal(limiter.check('client-c'), 10);

console.log('✓ Bounded login rate limiter caps memory, preserves active buckets and reclaims expired entries');
