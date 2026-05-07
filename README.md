# Distributed Document Search Service

A minimal but fully functional multi-tenant document search service built with:
- **Node.js + Express** — HTTP API
- **PostgreSQL** — storage and full-text search via `tsvector` / `tsquery`
- **Redis** — search result caching with TTL-based invalidation
- **Docker Compose** — one-command local setup

---

## Quick Start

### Prerequisites
- [Docker](https://docs.docker.com/get-docker/) and Docker Compose

### Run

```bash
docker-compose up --build
```

The app will be available at `http://localhost:3000` once all three services are healthy (≈ 15–20 s on first run).

### Run locally (without Docker)

```bash
# Copy and edit environment variables
cp .env.example .env

npm install
npm start
```

> Requires PostgreSQL and Redis running locally on their default ports. Run `init.sql` against your local PostgreSQL instance first.

---

## Running Tests

Tests use **Jest** + **supertest** and mock PostgreSQL and Redis — no Docker or running services needed.

```bash
# Install dependencies (first time only)
npm install

# Run the full test suite
npm test
```

Expected output:

```
PASS tests/app.test.js
  POST /documents
    ✓ creates and returns a document with status 201
    ✓ returns 400 when title is missing
    ✓ returns 400 when X-Tenant-ID header is absent
  GET /search
    ✓ queries the DB and returns cached: false on a cache miss
    ✓ skips the DB and returns cached: true on a cache hit
    ✓ returns 400 when the q param is missing
    ✓ accepts tenant from ?tenant= query param when header is absent
  GET /documents/:id
    ✓ returns 404 for an ID that does not exist
    ✓ returns 400 for a malformed (non-UUID) ID
  DELETE /documents/:id
    ✓ deletes a document and a subsequent GET returns 404
    ✓ returns 404 when the target document does not exist
  GET /health
    ✓ returns status ok when both postgres and redis are healthy
    ✓ returns 503 degraded when postgres is unreachable
    ✓ returns 503 degraded when redis is unreachable

Tests: 14 passed, 14 total
```

### What is tested

| Endpoint | Scenario |
|---|---|
| `POST /documents` | Happy path (201 + document body), missing title (400), missing tenant header (400) |
| `GET /search` | Cache miss → DB queried + result cached, cache hit → DB skipped, missing `?q=` (400), tenant via query param |
| `GET /documents/:id` | Unknown ID returns 404, malformed UUID returns 400 before touching the DB |
| `DELETE /documents/:id` | Successful delete confirmed by follow-up 404, deleting non-existent ID returns 404 |
| `GET /health` | All services healthy (200), postgres down (503 degraded), redis down (503 degraded) |

### How the mocks work

`jest.mock('../src/db')` and `jest.mock('../src/redis')` replace the real `pg.Pool` and `ioredis` instances with Jest spy functions before the app loads. Each test configures the return values it needs via `mockResolvedValue` / `mockResolvedValueOnce`. All mocks are reset between tests with `beforeEach(() => jest.clearAllMocks())` so tests are fully independent.

---

## API Reference

All endpoints that touch tenant data require the `X-Tenant-ID` header.

### POST /documents — Index a document

```bash
curl -s -X POST http://localhost:3000/documents \
  -H "Content-Type: application/json" \
  -H "X-Tenant-ID: acme" \
  -d '{
    "title": "Introduction to PostgreSQL Full-Text Search",
    "content": "PostgreSQL provides powerful full-text search capabilities using tsvector and tsquery. It supports ranking, stemming, and stop words out of the box.",
    "metadata": { "author": "Alice", "tags": ["postgres", "search"] }
  }'
```

**Response 201:**
```json
{
  "document": {
    "id": "3f2d1e4a-...",
    "tenant_id": "acme",
    "title": "Introduction to PostgreSQL Full-Text Search",
    "content": "...",
    "metadata": { "author": "Alice", "tags": ["postgres", "search"] },
    "created_at": "2026-05-07T10:00:00.000Z",
    "updated_at": "2026-05-07T10:00:00.000Z"
  }
}
```

---

### GET /search — Full-text search

Tenant can be specified via header (preferred) or `?tenant=` query param.

```bash
curl -s "http://localhost:3000/search?q=postgresql+search" \
  -H "X-Tenant-ID: acme"
```

```bash
# Query param fallback (useful for browser testing)
curl -s "http://localhost:3000/search?q=full+text&tenant=acme"
```

**Response 200:**
```json
{
  "results": [
    {
      "id": "3f2d1e4a-...",
      "tenant_id": "acme",
      "title": "Introduction to PostgreSQL Full-Text Search",
      "content": "...",
      "metadata": {},
      "created_at": "...",
      "updated_at": "...",
      "ts_rank_score": 0.0759906,
      "similarity_score": 0.42,
      "highlight": "PostgreSQL provides powerful <mark>full-text</mark> <mark>search</mark> capabilities...",
      "match_type": "fts"
    }
  ],
  "count": 1,
  "cached": false
}
```

- `match_type` is `"fts"` for precise full-text matches and `"fuzzy"` for typo-tolerant similarity matches.
- `highlight` is an HTML snippet with matched terms wrapped in `<mark>` tags.
- Run the same query a second time — `"cached": true` confirms the Redis hit.

---

### GET /documents/:id — Fetch by ID

```bash
curl -s http://localhost:3000/documents/3f2d1e4a-0000-0000-0000-000000000000 \
  -H "X-Tenant-ID: acme"
```

**Response 200:**
```json
{ "document": { "id": "...", "tenant_id": "acme", ... } }
```

**Response 404** if the ID doesn't exist or belongs to a different tenant.

---

### DELETE /documents/:id — Remove a document

```bash
curl -s -X DELETE http://localhost:3000/documents/3f2d1e4a-0000-0000-0000-000000000000 \
  -H "X-Tenant-ID: acme"
```

**Response 200:**
```json
{ "message": "Document deleted", "id": "3f2d1e4a-..." }
```

---

### GET /health — Service health

```bash
curl -s http://localhost:3000/health
```

**Response 200 (all healthy):**
```json
{
  "status": "ok",
  "timestamp": "2026-05-07T10:00:00.000Z",
  "services": {
    "app": "ok",
    "postgres": "ok",
    "redis": "ok"
  }
}
```

**Response 503** when one or more services are unreachable (`"status": "degraded"`).

---

## Multi-Tenant Isolation Demo

Two tenants storing documents with the same keyword — search results are always scoped:

```bash
# Tenant A
curl -s -X POST http://localhost:3000/documents \
  -H "Content-Type: application/json" \
  -H "X-Tenant-ID: tenant-a" \
  -d '{"title": "Secret Plan", "content": "Alpha team confidential notes"}'

# Tenant B
curl -s -X POST http://localhost:3000/documents \
  -H "Content-Type: application/json" \
  -H "X-Tenant-ID: tenant-b" \
  -d '{"title": "Secret Plan", "content": "Beta team confidential notes"}'

# Tenant A search — returns only tenant-a document
curl -s "http://localhost:3000/search?q=confidential" \
  -H "X-Tenant-ID: tenant-a"

# Tenant B search — returns only tenant-b document
curl -s "http://localhost:3000/search?q=confidential" \
  -H "X-Tenant-ID: tenant-b"
```

---

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | — | PostgreSQL connection string |
| `REDIS_URL` | — | Redis connection string |
| `RATE_LIMIT_MAX` | `100` | Max requests per tenant per window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window in milliseconds |
| `CACHE_TTL` | `300` | Redis cache TTL in seconds |
