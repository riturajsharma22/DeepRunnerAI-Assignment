const Redis = require('ioredis');

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  // Reconnect with exponential backoff, cap at 30s
  retryStrategy: (times) => Math.min(times * 200, 30000),
});

redis.on('error', (err) => {
  // Log but don't crash — the app degrades gracefully without cache
  console.error('Redis error:', err.message);
});

redis.on('connect', () => console.log('Redis connected'));
redis.on('reconnecting', () => console.warn('Redis reconnecting...'));

module.exports = redis;
