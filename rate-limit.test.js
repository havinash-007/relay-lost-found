import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from './rate-limit.js';

test('allows requests up to the limit, then blocks until the window resets', () => {
  let time = 0;
  const limit = createRateLimiter({ limit: 2, windowMs: 10_000, now: () => time });
  assert.equal(limit('a').allowed, true);
  assert.equal(limit('a').allowed, true);
  const blocked = limit('a');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 10);

  assert.equal(limit('b').allowed, true, 'clients are counted separately');

  time = 10_000;
  assert.equal(limit('a').allowed, true, 'a new window starts after the reset time');
});

test('expired windows are swept once many clients have been seen', () => {
  let time = 0;
  const limit = createRateLimiter({ limit: 1, windowMs: 1_000, now: () => time });
  for (let client = 0; client <= 10_001; client += 1) limit('client-' + client);
  time = 5_000;
  assert.equal(limit('client-0').allowed, true);
});
