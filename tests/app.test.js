'use strict';

// jest.mock() calls are hoisted before any require(), so the mocks are in
// place before src/app.js (and its route modules) load db.js / redis.js.

jest.mock('../src/db', () => ({
  query: jest.fn(),
}));

jest.mock('../src/redis', () => ({
  get: jest.fn(),
  setex: jest.fn(),
  keys: jest.fn(),
  del: jest.fn(),
  ping: jest.fn(),
  on: jest.fn(), // swallows the event-listener registrations in redis.js
}));

const request = require('supertest');
const app = require('../src/app');
const db = require('../src/db');
const redis = require('../src/redis');

// A valid UUID used as a stable fixture ID throughout these tests
const FAKE_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const TENANT = 'test-tenant';

const FAKE_DOC = {
  id: FAKE_ID,
  tenant_id: TENANT,
  title: 'Test Document',
  content: 'PostgreSQL full-text search is very powerful',
  metadata: {},
  created_at: '2026-05-07T10:00:00.000Z',
  updated_at: '2026-05-07T10:00:00.000Z',
};

// Reset all mocks and restore safe defaults before each test so tests are
// fully independent regardless of execution order.
beforeEach(() => {
  jest.clearAllMocks();
  redis.get.mockResolvedValue(null);     // cache miss by default
  redis.setex.mockResolvedValue('OK');
  redis.keys.mockResolvedValue([]);
  redis.del.mockResolvedValue(1);
  redis.ping.mockResolvedValue('PONG');
});

// ---------------------------------------------------------------------------
// POST /documents
// ---------------------------------------------------------------------------
describe('POST /documents', () => {
  it('creates and returns a document with status 201', async () => {
    db.query.mockResolvedValue({ rows: [FAKE_DOC] });

    const res = await request(app)
      .post('/documents')
      .set('X-Tenant-ID', TENANT)
      .send({ title: 'Test Document', content: 'PostgreSQL full-text search is very powerful' });

    expect(res.status).toBe(201);
    expect(res.body.document).toMatchObject({
      id: FAKE_ID,
      tenant_id: TENANT,
      title: 'Test Document',
    });
    // One INSERT query, no extra DB calls
    expect(db.query).toHaveBeenCalledTimes(1);
    // Cache for this tenant should be invalidated after a write
    expect(redis.keys).toHaveBeenCalledWith(`search:${TENANT}:*`);
  });

  it('returns 400 when title is missing', async () => {
    const res = await request(app)
      .post('/documents')
      .set('X-Tenant-ID', TENANT)
      .send({ content: 'No title here' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/title/);
  });

  it('returns 400 when X-Tenant-ID header is absent', async () => {
    const res = await request(app)
      .post('/documents')
      .send({ title: 'T', content: 'C' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/X-Tenant-ID/);
  });
});

// ---------------------------------------------------------------------------
// GET /search
// ---------------------------------------------------------------------------
describe('GET /search', () => {
  const SEARCH_ROW = {
    ...FAKE_DOC,
    ts_rank_score: 0.07,
    similarity_score: 0.15,
    highlight: 'PostgreSQL <mark>full-text</mark> search...',
    match_type: 'fts',
  };

  it('queries the DB and returns cached: false on a cache miss', async () => {
    redis.get.mockResolvedValue(null);
    db.query.mockResolvedValue({ rows: [SEARCH_ROW] });

    const res = await request(app)
      .get('/search?q=postgresql')
      .set('X-Tenant-ID', TENANT);

    expect(res.status).toBe(200);
    expect(res.body.cached).toBe(false);
    expect(res.body.count).toBe(1);
    expect(res.body.results[0]).toMatchObject({ id: FAKE_ID, match_type: 'fts' });
    // Result should be written into Redis after the DB hit
    expect(redis.setex).toHaveBeenCalledTimes(1);
  });

  it('skips the DB and returns cached: true on a cache hit', async () => {
    redis.get.mockResolvedValue(JSON.stringify([SEARCH_ROW]));

    const res = await request(app)
      .get('/search?q=postgresql')
      .set('X-Tenant-ID', TENANT);

    expect(res.status).toBe(200);
    expect(res.body.cached).toBe(true);
    expect(res.body.count).toBe(1);
    // DB must not be touched when the cache holds the answer
    expect(db.query).not.toHaveBeenCalled();
  });

  it('returns 400 when the q param is missing', async () => {
    const res = await request(app)
      .get('/search')
      .set('X-Tenant-ID', TENANT);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/q/i);
  });

  it('accepts tenant from ?tenant= query param when header is absent', async () => {
    db.query.mockResolvedValue({ rows: [] });

    const res = await request(app).get('/search?q=test&tenant=acme');

    expect(res.status).toBe(200);
    expect(res.body.count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// GET /documents/:id
// ---------------------------------------------------------------------------
describe('GET /documents/:id', () => {
  it('returns 404 for an ID that does not exist', async () => {
    db.query.mockResolvedValue({ rows: [] });

    const res = await request(app)
      .get(`/documents/${FAKE_ID}`)
      .set('X-Tenant-ID', TENANT);

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found/i);
  });

  it('returns 400 for a malformed (non-UUID) ID', async () => {
    const res = await request(app)
      .get('/documents/not-a-valid-uuid')
      .set('X-Tenant-ID', TENANT);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/UUID/i);
    // Validation happens before any DB call
    expect(db.query).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DELETE /documents/:id
// ---------------------------------------------------------------------------
describe('DELETE /documents/:id', () => {
  it('deletes a document and a subsequent GET returns 404', async () => {
    // First call: DELETE returns the removed row
    db.query.mockResolvedValueOnce({ rows: [{ id: FAKE_ID }] });

    const deleteRes = await request(app)
      .delete(`/documents/${FAKE_ID}`)
      .set('X-Tenant-ID', TENANT);

    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body).toMatchObject({ message: 'Document deleted', id: FAKE_ID });
    expect(redis.keys).toHaveBeenCalledWith(`search:${TENANT}:*`);

    // Second call: SELECT returns nothing — document is gone
    db.query.mockResolvedValueOnce({ rows: [] });

    const getRes = await request(app)
      .get(`/documents/${FAKE_ID}`)
      .set('X-Tenant-ID', TENANT);

    expect(getRes.status).toBe(404);
  });

  it('returns 404 when the target document does not exist', async () => {
    db.query.mockResolvedValue({ rows: [] });

    const res = await request(app)
      .delete(`/documents/${FAKE_ID}`)
      .set('X-Tenant-ID', TENANT);

    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET /health
// ---------------------------------------------------------------------------
describe('GET /health', () => {
  it('returns status ok when both postgres and redis are healthy', async () => {
    db.query.mockResolvedValue({ rows: [] }); // SELECT 1
    redis.ping.mockResolvedValue('PONG');

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      services: { app: 'ok', postgres: 'ok', redis: 'ok' },
    });
  });

  it('returns 503 degraded when postgres is unreachable', async () => {
    db.query.mockRejectedValue(new Error('connection refused'));
    redis.ping.mockResolvedValue('PONG');

    const res = await request(app).get('/health');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.services.postgres).toBe('error');
    expect(res.body.services.redis).toBe('ok');
  });

  it('returns 503 degraded when redis is unreachable', async () => {
    db.query.mockResolvedValue({ rows: [] });
    redis.ping.mockRejectedValue(new Error('ECONNREFUSED'));

    const res = await request(app).get('/health');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.services.postgres).toBe('ok');
    expect(res.body.services.redis).toBe('error');
  });
});
