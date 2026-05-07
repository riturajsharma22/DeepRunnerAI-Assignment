const express = require('express');
const router = express.Router();
const db = require('../db');
const redis = require('../redis');
const { requireTenant } = require('../middleware/tenant');

const CACHE_TTL = parseInt(process.env.CACHE_TTL, 10) || 300;

// POST /documents — index a new document for the tenant
router.post('/', requireTenant, async (req, res) => {
  const { title, content, metadata = {} } = req.body;
  const { tenantId } = req;

  if (!title || typeof title !== 'string' || title.trim() === '') {
    return res.status(400).json({ error: 'title is required and must be a non-empty string' });
  }
  if (!content || typeof content !== 'string' || content.trim() === '') {
    return res.status(400).json({ error: 'content is required and must be a non-empty string' });
  }

  try {
    const result = await db.query(
      `INSERT INTO documents (tenant_id, title, content, metadata)
       VALUES ($1, $2, $3, $4)
       RETURNING id, tenant_id, title, content, metadata, created_at, updated_at`,
      [tenantId, title.trim(), content.trim(), JSON.stringify(metadata)]
    );

    // Bust cached search results so the new document appears immediately
    await invalidateTenantCache(tenantId);

    res.status(201).json({ document: result.rows[0] });
  } catch (err) {
    console.error('POST /documents error:', err.message);
    res.status(500).json({ error: 'Failed to create document' });
  }
});

// GET /documents/:id — fetch a single document (tenant-scoped)
router.get('/:id', requireTenant, async (req, res) => {
  const { id } = req.params;
  const { tenantId } = req;

  if (!isValidUUID(id)) {
    return res.status(400).json({ error: 'Invalid document ID — must be a UUID' });
  }

  try {
    const result = await db.query(
      `SELECT id, tenant_id, title, content, metadata, created_at, updated_at
       FROM documents
       WHERE id = $1 AND tenant_id = $2`,
      [id, tenantId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Document not found' });
    }

    res.json({ document: result.rows[0] });
  } catch (err) {
    console.error('GET /documents/:id error:', err.message);
    res.status(500).json({ error: 'Failed to fetch document' });
  }
});

// DELETE /documents/:id — remove a document (tenant-scoped)
router.delete('/:id', requireTenant, async (req, res) => {
  const { id } = req.params;
  const { tenantId } = req;

  if (!isValidUUID(id)) {
    return res.status(400).json({ error: 'Invalid document ID — must be a UUID' });
  }

  try {
    const result = await db.query(
      `DELETE FROM documents
       WHERE id = $1 AND tenant_id = $2
       RETURNING id`,
      [id, tenantId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // Bust cache so deleted document stops appearing in search results
    await invalidateTenantCache(tenantId);

    res.json({ message: 'Document deleted', id });
  } catch (err) {
    console.error('DELETE /documents/:id error:', err.message);
    res.status(500).json({ error: 'Failed to delete document' });
  }
});

// Deletes all Redis keys matching the tenant's search namespace
async function invalidateTenantCache(tenantId) {
  try {
    const keys = await redis.keys(`search:${tenantId}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  } catch (err) {
    // Non-fatal — a stale cache will expire on its own via TTL
    console.warn('Cache invalidation failed (non-fatal):', err.message);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isValidUUID(str) {
  return UUID_RE.test(str);
}

module.exports = router;
