const express = require('express');
const router = express.Router();
const db = require('../db');
const redis = require('../redis');

// GET /health — checks liveness of the app, PostgreSQL, and Redis
router.get('/', async (req, res) => {
  const health = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    services: {
      app: 'ok',
      postgres: 'unknown',
      redis: 'unknown',
    },
  };

  // Check PostgreSQL with a lightweight query
  try {
    await db.query('SELECT 1');
    health.services.postgres = 'ok';
  } catch (err) {
    health.services.postgres = 'error';
    health.status = 'degraded';
  }

  // Check Redis with PING
  try {
    const pong = await redis.ping();
    health.services.redis = pong === 'PONG' ? 'ok' : 'error';
  } catch (err) {
    health.services.redis = 'error';
    health.status = 'degraded';
  }

  res.status(health.status === 'ok' ? 200 : 503).json(health);
});

module.exports = router;
