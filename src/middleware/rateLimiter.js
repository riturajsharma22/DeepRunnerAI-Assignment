/**
 * Simple in-memory rate limiter — one sliding window per tenant (or IP as fallback).
 *
 * Trade-off: state is lost on restart and not shared across multiple app instances.
 * For production, move counters to Redis (e.g. via sliding window with INCR + EXPIRE).
 */

const MAX_REQUESTS = parseInt(process.env.RATE_LIMIT_MAX, 10) || 100;
const WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60_000; // 1 minute

// Map<tenantId, { count: number, windowStart: number }>
const counters = new Map();

function rateLimiter(req, res, next) {
  const key = req.headers['x-tenant-id'] || req.ip;
  const now = Date.now();
  const entry = counters.get(key);

  if (!entry || now - entry.windowStart > WINDOW_MS) {
    // First request in a fresh window
    counters.set(key, { count: 1, windowStart: now });
    return next();
  }

  entry.count += 1;

  if (entry.count > MAX_REQUESTS) {
    const retryAfterSec = Math.ceil((entry.windowStart + WINDOW_MS - now) / 1000);
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      error: 'Rate limit exceeded',
      retryAfterSeconds: retryAfterSec,
    });
  }

  next();
}

module.exports = { rateLimiter };
