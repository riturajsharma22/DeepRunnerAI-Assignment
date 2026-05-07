# Architecture — Distributed Document Search Service

## System Diagram

```
                          ┌─────────────────────────────────────────────┐
                          │               Docker Network                 │
                          │                                              │
  HTTP Client             │  ┌────────────────────────────────────────┐ │
  (curl / browser)        │  │            Node.js / Express            │ │
       │                  │  │                                         │ │
       │  :3000           │  │  Middleware stack (per request):        │ │
       └─────────────────►│  │  1. rateLimiter  (in-memory, per       │ │
                          │  │                   tenant)               │ │
                          │  │  2. requireTenant (reads X-Tenant-ID)  │ │
                          │  │  3. Route handler                       │ │
                          │  │                                         │ │
                          │  │  Routes:                                │ │
                          │  │  POST   /documents                      │ │
                          │  │  GET    /documents/:id                  │ │
                          │  │  DELETE /documents/:id                  │ │
                          │  │  GET    /search                         │ │
                          │  │  GET    /health                         │ │
                          │  └────────┬────────────────┬──────────────┘ │
                          │           │                │                 │
                          │    pg pool│                │ ioredis         │
                          │           ▼                ▼                 │
                          │  ┌──────────────┐  ┌─────────────────┐     │
                          │  │  PostgreSQL  │  │     Redis 7     │     │
                          │  │  16-alpine   │  │    (alpine)     │     │
                          │  │              │  │                 │     │
                          │  │  documents   │  │  Key pattern:   │     │
                          │  │  table with  │  │  search:<tid>   │     │
                          │  │  tsvector +  │  │    :<query>     │     │
                          │  │  GIN index   │  │  TTL: 300 s     │     │
                          │  └──────────────┘  └─────────────────┘     │
                          └─────────────────────────────────────────────┘
```

---

## Why PostgreSQL FTS Instead of Elasticsearch

| Concern | PostgreSQL FTS | Elasticsearch |
|---|---|---|
| Infrastructure | Already in the stack | Extra service, extra ops |
| Operational complexity | Single DB to manage | Cluster management, index mappings, heap tuning |
| Consistency | ACID — writes are immediately searchable | Near-real-time (index refresh lag) |
| Ranking | `ts_rank` / `ts_rank_cd` built in | BM25 built in, more tunable |
| Scaling ceiling | Vertical + read replicas cover most OLTP loads | Horizontal sharding for very high write/query throughput |
| Cold start | Zero — DB is already running | Extra container, warm-up time |

**Decision:** PostgreSQL FTS handles the throughput and relevance requirements of this prototype without introducing a third stateful service. For a production search product with billions of documents, sub-second latency SLAs, or fuzzy/semantic search requirements, Elasticsearch or a dedicated search engine becomes justified.

---

## Data Flow

### Indexing (POST /documents)

```
Client
  │  POST /documents
  │  X-Tenant-ID: acme
  │  { title, content, metadata }
  ▼
rateLimiter ──► requireTenant ──► documents route
                                       │
                                       │  INSERT INTO documents
                                       │  (tenant_id, title, content, metadata)
                                       ▼
                                  PostgreSQL
                                       │
                                       │  BEFORE INSERT trigger fires:
                                       │  search_vector :=
                                       │    setweight(to_tsvector('english', title), 'A')
                                       │    || setweight(to_tsvector('english', content), 'B')
                                       ▼
                                  Row stored with pre-built tsvector
                                       │
                                       │  Invalidate Redis keys:
                                       │  DEL search:acme:*
                                       ▼
                                    Redis
                                       │
                              201 + document JSON
                                       │
                                       ▼
                                    Client
```

### Search (GET /search)

```
Client
  │  GET /search?q=full+text
  │  X-Tenant-ID: acme
  ▼
rateLimiter ──► search route
                    │
                    │  Build cache key:
                    │  search:acme:full+text
                    ▼
                  Redis
                    │
          ┌─────────┴──────────┐
         HIT                  MISS
          │                    │
          │                    │  SELECT ... FROM documents
          │                    │  WHERE tenant_id = 'acme'
          │                    │    AND search_vector @@
          │                    │        to_tsquery('english', 'full & text')
          │                    │  ORDER BY ts_rank DESC LIMIT 20
          │                    ▼
          │               PostgreSQL
          │                    │  GIN index seek → fetch matching rows
          │                    │  ts_rank computed per row
          │                    │
          │                    │  SETEX cache key 300
          │                    ▼
          │                  Redis
          │                    │
          └────────┬───────────┘
                   ▼
             { results, cached: true/false }
                   │
                   ▼
                 Client
```

---

## Message Queue — Asynchronous Operations

The prototype handles document indexing synchronously (the HTTP response returns only after the DB write and cache invalidation complete). This is fine at low volume but becomes a bottleneck at scale. In production, a **message queue** decouples the write path from downstream processing.

### Where a Queue Fits

```
Client
  │  POST /documents
  ▼
API Layer
  │  1. Validate request
  │  2. Write raw document to primary store (fast, < 5 ms)
  │  3. Publish "document.indexed" event to queue
  │  4. Return 202 Accepted immediately
  ▼
Message Queue (e.g. AWS SQS, Kafka, RabbitMQ)
  │
  ├──► Search Indexer Worker
  │      Builds tsvector, writes to PostgreSQL search index
  │      (or syncs to Elasticsearch for large-scale deployments)
  │
  ├──► Cache Invalidation Worker
  │      Deletes stale Redis keys for the affected tenant
  │
  └──► Audit / Analytics Worker
         Writes to append-only event log for compliance and analytics
```

### Why This Matters at Scale

| Concern | Synchronous (current) | Queue-backed |
|---|---|---|
| Write latency | Blocks until index updated | Returns immediately (202) |
| Burst ingestion | DB contention under spike | Queue absorbs burst; workers drain at their own rate |
| Failed indexing | Request fails visibly | Worker retries with backoff; dead-letter queue for forensics |
| Multiple consumers | Not possible | Fan-out to search, audit, ML pipelines from one event |

### Technology Choice

- **AWS SQS + Lambda** — simplest operational model for moderate throughput (< 10 k msg/s)
- **Apache Kafka** — preferred when ordering guarantees, replay, or > 100 k msg/s are needed
- **RabbitMQ** — good middle ground with flexible routing and priority queues

### Consistency Model

The queue introduces **eventual consistency** between the write confirmation and the search index. A document POSTed at time T may not be searchable until T + Δ (typically < 1 s for a healthy worker). This is acceptable for a search service — clients can be informed of the lag via a `indexed_at` timestamp field returned in the document response. For use cases requiring immediate searchability, the synchronous path can be preserved as a fast-path option behind a feature flag.

---

## Caching Strategy

| Property | Detail |
|---|---|
| Store | Redis 7 |
| Key format | `search:<tenant_id>:<lowercase query>` |
| TTL | 300 seconds (configurable via `CACHE_TTL`) |
| Invalidation trigger | Any write (POST or DELETE) for that tenant deletes all `search:<tenant_id>:*` keys |
| Failure mode | Cache errors are caught and logged; the app falls through to PostgreSQL and continues |

**What is NOT cached:** individual document fetches (`GET /documents/:id`). These are direct primary-key lookups (UUID) that PostgreSQL resolves in microseconds via the heap, so caching them adds complexity without meaningful latency savings at this scale.

**TTL choice rationale:** 300 s (5 min) balances freshness against DB load. In practice, the write-triggered invalidation means search results reflect the latest state almost immediately for tenants with active writes.

---

## Multi-Tenancy Approach

**Mechanism:** Shared database, shared schema, `tenant_id` column on every row.

```
┌────────────────────────────────────────────────────┐
│                   documents table                  │
├────────────────┬───────────────────────────────────┤
│  tenant_id     │  id  │  title  │  content  │ ...  │
├────────────────┼───────────────────────────────────┤
│  acme          │  ... │  ...    │  ...      │ ...  │
│  acme          │  ... │  ...    │  ...      │ ...  │
│  globex        │  ... │  ...    │  ...      │ ...  │
└────────────────┴───────────────────────────────────┘
```

Every query includes `WHERE tenant_id = $1` (parameterised). The B-tree index on `tenant_id` and the composite index on `(tenant_id, created_at DESC)` keep these filters fast.

**Isolation guarantee:** A tenant can only access documents where their `tenant_id` matches. There is no cross-tenant query path in the codebase.

**Assumption:** The `X-Tenant-ID` header value is trusted. In a real system, this would be derived from a verified JWT or session token, not passed directly by the client.

---

## Blue-Green Deployment

Blue-green deployment keeps two identical production environments ("blue" and "green") live at all times. Only one environment receives real traffic; the other is idle and used for the next release. Switching traffic between them takes seconds and is instantly reversible.

### How It Works for This Service

```
                        ┌─────────────────────┐
                        │   Load Balancer /   │
   Users ──────────────►│   API Gateway       │
                        └────────┬────────────┘
                                 │
                    ┌────────────┴────────────┐
                    │   Route 100% to BLUE    │  ← current live
                    └────────────┬────────────┘
                                 │
              ┌──────────────────▼──────────────────┐
              │           BLUE environment           │
              │   Node.js v1.4  ──►  PostgreSQL      │
              │   (3 replicas)       (shared, HA)    │
              │                 ──►  Redis            │
              └─────────────────────────────────────┘

              ┌─────────────────────────────────────┐
              │           GREEN environment          │
              │   Node.js v1.5  ──►  PostgreSQL      │ ← new version
              │   (3 replicas)       (same DB)       │   being validated
              │                 ──►  Redis            │
              └─────────────────────────────────────┘
```

**Shared state:** PostgreSQL and Redis are shared between both environments (they are not duplicated). Only the stateless application layer is doubled. This means:
- Database schema changes must be **backwards-compatible** — the blue environment must still work against the updated schema while the cutover is in progress.
- A failed deploy can be rolled back by switching the load balancer back to blue; no data migration is needed.

### Deployment Sequence

1. **Deploy to green** — build and start the new app version in the green environment. Green is not receiving traffic yet.
2. **Smoke test green** — run automated health checks and acceptance tests directly against green's private endpoint (bypassing the load balancer).
3. **Shift traffic** — update the load balancer rule to send 100 % of requests to green. Blue remains running.
4. **Monitor** — watch error rate, latency, and DB query patterns for 5–15 minutes. Any spike triggers immediate rollback.
5. **Rollback (if needed)** — one load balancer rule change sends traffic back to blue. Mean time to rollback < 30 seconds.
6. **Decommission blue** — once green is confirmed stable, stop the blue instances to free resources. Blue becomes the staging slot for the next release.

### Schema Migration Rules Under Blue-Green

Because both environments share the database, schema changes require a two-phase approach:
- **Phase 1 (additive):** add new columns as nullable, add new indexes, create new functions. Both old (blue) and new (green) code can run against this schema.
- **Phase 2 (cleanup):** after green is stable and blue is decommissioned, drop old columns / rename columns in a follow-up deploy.

Never run a destructive migration (`DROP COLUMN`, `ALTER COLUMN ... NOT NULL`) while blue is still live.

### Why Blue-Green Over Rolling Deploys

| Concern | Rolling Deploy | Blue-Green |
|---|---|---|
| Rollback speed | Re-deploy old version (minutes) | Load balancer switch (< 30 s) |
| Mixed versions serving traffic | Yes — briefly during rollout | No — instant cutover |
| Resource cost | No extra capacity needed | Doubles app-layer capacity during cutover |
| Schema migration complexity | Low | Higher — requires additive-only migrations |

Blue-green is the right choice when rollback speed and zero mixed-version windows are priorities — typical for a search service where a bad deploy could corrupt cache state or return wrong results at scale.

---

## Security (Production Assumptions)

This prototype omits authentication to keep the scope minimal. Before any production exposure, three controls must be in place:

**Authentication and authorisation**
Every endpoint would be gated by a verified credential — either a signed **JWT** (verified with a public key at the API layer, `tenant_id` extracted from claims) or a **static API key** checked against a secrets store. The `X-Tenant-ID` header would no longer be accepted at face value from the client; it would be derived server-side from the verified token. Unauthenticated requests return `401`; requests for resources outside the caller's tenant return `403`.

**Transport encryption (TLS)**
All client-to-service and service-to-service traffic would run over **TLS 1.2+**. TLS termination happens at the load balancer or API gateway; internal traffic stays within a private VPC where network-layer encryption is enforced by the cloud provider. Plain HTTP would be rejected or redirected at the perimeter.

**Secrets management**
No credentials are hardcoded or committed to source control. In this prototype they are passed as environment variables (acceptable for local dev). In production:
- Use **AWS Secrets Manager**, **HashiCorp Vault**, or equivalent to store the database password, Redis auth token, and any API keys.
- Inject secrets at runtime via the orchestrator (Kubernetes `Secret`, ECS task definition secrets reference).
- Rotate credentials on a schedule; the app reads the secret at startup (or via a sidecar agent) and never bakes it into the image.

---

## Trade-offs and Assumptions

| Topic | Decision | Rationale |
|---|---|---|
| Authentication | Not implemented — header is trusted | JWT/OAuth adds complexity outside the prototype's scope; noted as a required addition before production |
| Rate limiting | In-memory per-process | Simple and zero-dependency; resets on restart and doesn't work across multiple instances. Redis-backed sliding window needed for production. |
| Search result limit | Hard-coded `LIMIT 20` | Prevents runaway queries; pagination not in scope |
| Search query parsing | `websearch_to_tsquery` + pg_trgm similarity fallback | Handles typos and natural-language input; similarity threshold (0.2) tunable |
| Metadata | Stored as JSONB, not indexed | No metadata-based filtering required; a `GIN` index on metadata can be added when needed |
| Schema migrations | Handled by `init.sql` at container start | A proper migration tool (Flyway, golang-migrate) is the right choice for production |
| Error detail | Messages intentional kept generic toward clients | Avoids leaking internal SQL errors; full errors logged server-side |
| Docker networking | Default bridge network | Sufficient for single-host dev; Kubernetes / ECS networking needed for production |

---

## AI Tool Usage

**Claude (Anthropic)** was used throughout this assessment as a pair-programming assistant:

- **Code generation** — scaffolding the Express app structure, route handlers, PostgreSQL FTS queries, Redis caching logic, Jest test mocks, and Docker Compose configuration.
- **Design review** — evaluating trade-offs (PostgreSQL FTS vs Elasticsearch, shared-schema vs schema-per-tenant multi-tenancy, synchronous vs queue-backed indexing).
- **Documentation** — drafting and structuring ARCHITECTURE.md, PRODUCTION_READINESS.md, and README.md sections.

All generated code and documentation was reviewed, validated against the requirements, and corrected where needed (e.g. PostgreSQL version mismatch fix, supertest version upgrade, fuzzy search threshold tuning). The architectural decisions, reasoning, and production readiness analysis reflect genuine engineering judgment — AI was used to accelerate writing, not to substitute for it.
