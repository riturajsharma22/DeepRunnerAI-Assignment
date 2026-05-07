const express = require('express');
const router = express.Router();
const db = require('../db');
const redis = require('../redis');

const CACHE_TTL = parseInt(process.env.CACHE_TTL, 10) || 300;

// Minimum pg_trgm similarity score to count as a fuzzy match (0–1 scale)
const SIMILARITY_THRESHOLD = 0.2;

/**
 * GET /search?q={query}&tenant={tenantId}
 *
 * Two-stage matching per result:
 *   1. Full-text search via tsvector @@ websearch_to_tsquery  (precise, stemmed)
 *   2. Fuzzy fallback via pg_trgm similarity()               (catches typos)
 * Results from both stages are returned together, ranked so FTS matches
 * (ts_rank > 0) appear above pure similarity matches.
 *
 * Each result includes a `highlight` snippet with matched terms wrapped
 * in <mark>…</mark> tags, and a `match_type` field ("fts" or "fuzzy").
 *
 * Tenant: X-Tenant-ID header (preferred) or ?tenant= query param.
 */
router.get('/', async (req, res) => {
  const { q, tenant } = req.query;
  const tenantId = (req.headers['x-tenant-id'] || tenant || '').trim();

  if (!tenantId) {
    return res.status(400).json({
      error: 'Tenant is required — send X-Tenant-ID header or ?tenant= param',
    });
  }
  if (!q || q.trim() === '') {
    return res.status(400).json({ error: 'Search query ?q= is required' });
  }

  const query = q.trim();
  const cacheKey = `search:${tenantId}:${query.toLowerCase()}`;

  // --- Cache read ---
  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      const results = JSON.parse(cached);
      return res.json({ results, count: results.length, cached: true });
    }
  } catch (err) {
    console.warn('Cache read failed, querying DB directly:', err.message);
  }

  // --- Combined FTS + fuzzy search ---
  // websearch_to_tsquery is used instead of to_tsquery because:
  //   - it never throws a syntax error on arbitrary user input
  //   - it supports natural operators ("quoted phrase", -exclusion)
  //   - it returns an empty tsquery for stop-word-only input (graceful, not an error)
  try {
    const result = await db.query(
      `SELECT
          id,
          tenant_id,
          title,
          content,
          metadata,
          created_at,
          updated_at,
          -- FTS rank: > 0 for exact matches, 0 for fuzzy-only matches
          ts_rank(search_vector, websearch_to_tsquery('english', $2)) AS ts_rank_score,
          -- Trigram similarity against full body text
          similarity(title || ' ' || content, $2) AS similarity_score,
          -- Snippet with matched terms highlighted; falls back to first N words
          -- when only a fuzzy match (no lexeme overlap with tsquery)
          ts_headline(
            'english',
            content,
            websearch_to_tsquery('english', $2),
            'MaxWords=35, MinWords=15, StartSel=<mark>, StopSel=</mark>, HighlightAll=false'
          ) AS highlight,
          -- Convenience flag so callers know how the row was matched
          CASE
            WHEN search_vector @@ websearch_to_tsquery('english', $2) THEN 'fts'
            ELSE 'fuzzy'
          END AS match_type
       FROM documents
       WHERE
           tenant_id = $1
           AND (
             -- Leg 1: full-text match (precise, uses GIN tsvector index)
             search_vector @@ websearch_to_tsquery('english', $2)
             -- Leg 2: fuzzy fallback (uses GIN trigram index)
             OR similarity(title || ' ' || content, $2) > $3
           )
       ORDER BY
           -- FTS matches (ts_rank > 0) sort before fuzzy-only (ts_rank = 0)
           ts_rank(search_vector, websearch_to_tsquery('english', $2)) DESC,
           similarity(title || ' ' || content, $2) DESC
       LIMIT 20`,
      [tenantId, query, SIMILARITY_THRESHOLD]
    );

    const results = result.rows;

    // --- Cache write ---
    try {
      await redis.setex(cacheKey, CACHE_TTL, JSON.stringify(results));
    } catch (err) {
      console.warn('Cache write failed (non-fatal):', err.message);
    }

    res.json({ results, count: results.length, cached: false });
  } catch (err) {
    console.error('Search query error:', err.message);
    res.status(500).json({ error: 'Search failed' });
  }
});

module.exports = router;
