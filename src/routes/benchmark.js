const express = require('express');
const router = express.Router();
const { performance } = require('perf_hooks');
const db = require('../db');

const RUNS = 50;

// Representative queries spread across common English words and domain terms.
// They cycle across all 50 runs so no single query dominates the benchmark.
const TEST_QUERIES = [
  'document', 'search', 'text', 'data', 'service',
  'postgresql', 'redis', 'cache', 'index', 'query',
  'full', 'content', 'title', 'tenant', 'result',
  'fast', 'distributed', 'prototype', 'api', 'cloud',
];

/**
 * GET /benchmark
 *
 * Runs RUNS sequential direct DB searches (bypasses Redis cache deliberately)
 * and returns aggregate timing statistics in milliseconds.
 *
 * Requires tenant identity so queries are scoped realistically.
 * Header: X-Tenant-ID  OR  query param: ?tenant=
 */
router.get('/', async (req, res) => {
  const tenantId = (req.headers['x-tenant-id'] || req.query.tenant || '').trim();

  if (!tenantId) {
    return res.status(400).json({
      error: 'Tenant is required — send X-Tenant-ID header or ?tenant= param',
    });
  }

  const durations = [];

  for (let i = 0; i < RUNS; i++) {
    const q = TEST_QUERIES[i % TEST_QUERIES.length];
    const t0 = performance.now();

    // Direct DB query — cache is intentionally bypassed so we measure real
    // PostgreSQL FTS latency, not Redis round-trip time.
    await db.query(
      `SELECT id
       FROM documents
       WHERE tenant_id = $1
         AND search_vector @@ websearch_to_tsquery('english', $2)
       LIMIT 20`,
      [tenantId, q]
    );

    durations.push(performance.now() - t0);
  }

  const sum = durations.reduce((a, b) => a + b, 0);
  const avg = sum / RUNS;
  const min = Math.min(...durations);
  const max = Math.max(...durations);

  // p95: sort and take the value at the 95th percentile index
  const sorted = [...durations].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(RUNS * 0.95)];

  const round2 = (n) => Math.round(n * 100) / 100;

  res.json({
    runs: RUNS,
    avgMs: round2(avg),
    minMs: round2(min),
    maxMs: round2(max),
    p95Ms: round2(p95),
    allMs: durations.map(round2),
  });
});

module.exports = router;
