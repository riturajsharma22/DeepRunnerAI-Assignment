# Production Readiness Analysis

This document covers what would need to change before this prototype handles real production traffic.

---

## Scalability

### Application Layer

The Node.js service is stateless (except for the in-memory rate-limiter counter, which must be externalised — see below). It can be horizontally scaled by running multiple replicas behind a load balancer (AWS ALB, nginx, etc.) with no code changes.

A process manager such as **PM2** in cluster mode, or Kubernetes `Deployment` with `replicas: N`, handles this in practice.

### Database Layer

**Read scaling:** Add one or more **PostgreSQL read replicas** (streaming replication). Route `SELECT` queries (search, fetch) to replicas; route `INSERT` / `DELETE` to the primary. The `pg` pool can be split into a write pool and a read pool, or a connection proxy such as **PgBouncer** or **RDS Proxy** can handle this transparently.

**Write scaling:** At very high document ingestion rates (> ~5 k writes/s sustained), consider:
- Partitioning the `documents` table by `tenant_id` (hash or range) to reduce index contention.
- Batching inserts where the write path allows it.
- Moving to a distributed OLTP database (CockroachDB, Aurora) if single-primary becomes a bottleneck.

**Full-text search scaling ceiling:** PostgreSQL GIN indexes are efficient for read-heavy workloads but rebuilding the index on write is more expensive than Elasticsearch's inverted index updates. At tens of millions of documents per tenant, a dedicated search engine (Elasticsearch, OpenSearch, Typesense) should be evaluated. PostgreSQL FTS is sufficient through the mid-scale range.

### Cache Layer

Redis is already a natural scaling point. For higher throughput: use **Redis Cluster** or **ElastiCache** (managed, with automatic failover). Cache key structure (`search:<tenant_id>:<query>`) already partitions cleanly by tenant, which is cache-cluster friendly.

---

## Resilience

### Retry and Circuit Breaking

Currently the app makes a single attempt to reach PostgreSQL and Redis. Under transient network blips this causes unnecessary 500 errors. Production hardening:

- Wrap DB queries with an exponential backoff retry for transient errors (connection reset, too many connections).
- Use a **circuit breaker** (e.g. `opossum` library) around the Redis client so a Redis outage doesn't cascade into DB overload. The app already degrades gracefully when Redis is down (logs a warning and falls through to the DB), but without a breaker it will attempt a Redis connection on every request during an outage.

### Health Checks and Readiness Probes

The `/health` endpoint is suitable for **liveness** probes (is the process alive?). A separate `/ready` endpoint should be added for **readiness** probes — it should return non-200 while the DB pool is warming up or during a rolling deploy, so the load balancer stops sending traffic to the instance before it is ready.

### Graceful Shutdown

The current app exits immediately on `SIGTERM`. In production, the process should:
1. Stop accepting new connections.
2. Drain in-flight requests (with a timeout, e.g. 30 s).
3. Close the PostgreSQL pool and Redis connection cleanly.

Node.js's `server.close()` plus explicit `pool.end()` and `redis.quit()` handles this.

### Database Connection Limits

`pg.Pool` is configured with `max: 20`. With 10 app replicas that's 200 connections to PostgreSQL, which approaches the default limit (100). Use **PgBouncer** in transaction-pooling mode to multiplex application connections onto a smaller number of real PostgreSQL connections.

---

## Security

### Authentication and Authorisation

**Current state:** The `X-Tenant-ID` header is trusted with no verification. Any client can impersonate any tenant.

**Production requirement:** Authenticate every request with a signed token (**JWT** via `jsonwebtoken`, or **OAuth2** via an identity provider). Extract `tenant_id` from the verified token claims rather than from a user-supplied header. Reject any request without a valid token with `401 Unauthorized`.

### Transport Security

All traffic must be over **HTTPS/TLS**. Terminate TLS at the load balancer or API gateway; internal traffic between services can remain plain TCP within a private VPC.

### Input Validation

The current implementation validates that `title` and `content` are non-empty strings. Production should add:
- Maximum length limits on all string fields (e.g. title ≤ 500 chars, content ≤ 1 MB).
- Schema validation middleware (e.g. `zod`, `joi`) applied at the route level to reject malformed payloads before they reach the DB.

### SQL Injection

All queries use parameterised statements (`$1`, `$2`, …). No raw string interpolation into SQL. The `toTsQuery()` helper additionally strips non-alphanumeric characters before constructing the `tsquery` string, so query input cannot break out of the tsquery context.

### Secrets Management

Database credentials and Redis URLs must never be baked into Docker images or committed to source control. Use:
- **AWS Secrets Manager** / **Vault** for runtime secret injection.
- Kubernetes `Secret` objects mounted as environment variables.
- Rotate credentials on a schedule without redeploying the application.

### Rate Limiting

The in-memory rate limiter must be replaced with a **Redis-backed sliding window** (e.g. using `INCR` + `EXPIRE`, or the `rate-limit-redis` library with `express-rate-limit`). This ensures limits are enforced consistently across all app replicas and survive restarts.

---

## Observability

### Structured Logging

Replace `console.log` / `console.error` with a structured logger (**pino** or **winston**) that emits JSON with consistent fields: `timestamp`, `level`, `requestId`, `tenantId`, `durationMs`, `error`. This makes logs queryable in Datadog, CloudWatch Logs Insights, or Grafana Loki.

Every request should be tagged with a unique `requestId` (generated at the edge or using the `X-Request-ID` header), propagated through all log lines for that request.

### Metrics

Expose a `/metrics` endpoint (Prometheus format via `prom-client`) with at minimum:
- `http_requests_total{method, route, status_code}` — request counter
- `http_request_duration_seconds{method, route}` — latency histogram
- `search_cache_hits_total` / `search_cache_misses_total` — cache effectiveness
- `db_query_duration_seconds` — PostgreSQL latency
- `rate_limit_exceeded_total{tenant_id}` — abuse signal

### Distributed Tracing

Instrument with **OpenTelemetry** to trace request flow across app → PostgreSQL → Redis. This is essential for diagnosing latency in production — it shows exactly which layer is slow on a given request.

### Alerting

Set up alerts on:
- Error rate > 1 % over 5 minutes.
- p99 latency > 500 ms for `/search`.
- PostgreSQL connection pool saturation.
- Redis memory > 80 % of `maxmemory`.
- Health check returning non-200.

---

## Performance

### Index Coverage

The current schema has three indexes on `documents`:
1. `GIN` on `search_vector` — powers FTS queries.
2. `B-tree` on `tenant_id` — powers the equality filter in all queries.
3. Composite `(tenant_id, created_at DESC)` — powers future pagination queries.

For production, add `EXPLAIN ANALYZE` to the actual search query under load to verify the planner uses the GIN index with the tenant filter. If not, consider a partial GIN index filtered by frequently queried tenants, or a composite GIN.

### Connection Pooling

For high-concurrency scenarios, **PgBouncer** in `transaction` mode reduces overhead of per-query connection acquisition and allows the database to serve more concurrent application instances.

### Cache Tuning

- Set Redis `maxmemory` and `maxmemory-policy allkeys-lru` so the cache evicts old entries under memory pressure rather than rejecting writes.
- Consider per-tenant TTL: high-activity tenants benefit from shorter TTLs (more frequent invalidation already happens via writes); low-activity tenants could use longer TTLs.

### Pagination

The current `LIMIT 20` hard cap should become cursor-based or keyset pagination for production use (`WHERE rank < $cursor AND tenant_id = $1 ORDER BY rank DESC LIMIT 20`), which performs better than `OFFSET` at large page numbers.

---

## Operations

### Deployment Strategy

**Zero-downtime deploys** are achieved via **blue-green deployment** (detailed in ARCHITECTURE.md). In summary: a new version is deployed to an idle environment, smoke-tested, then traffic is switched at the load balancer in under 30 seconds. The old environment is kept warm for 15 minutes as an instant rollback target.

For day-to-day patch releases that don't require a full environment swap, **rolling deploys** across Kubernetes pods with readiness probes are used — the scheduler waits for the new pod to pass `/health` before terminating the old one.

### Backup and Recovery

| Layer | Backup mechanism | Recovery |
|---|---|---|
| PostgreSQL | Automated daily snapshots + continuous WAL archiving (RDS) | Point-in-time restore to any second within the retention window (35 days) |
| Redis | RDB snapshot every 60 s + AOF for durability | Restore from RDB on restart; for ElastiCache, automatic failover to replica |
| Application config | Stored in version control + Secrets Manager | Re-deploy from Git; secrets fetched at runtime |

**RTO target:** < 5 minutes for app-layer failures (automated failover); < 30 minutes for full DB restore from snapshot.
**RPO target:** < 1 minute (WAL archiving captures near-continuous changes).

### Runbooks

Documented runbooks must exist for the top failure modes before going to production:

1. **Primary DB failover** — trigger manual failover in RDS console; verify replica promoted; confirm app reconnects
2. **Redis OOM** — identify largest key namespace via `redis-cli --bigkeys`; scale memory or adjust eviction policy
3. **App crash loop** — check pod logs for OOM or uncaught exception; roll back deployment if triggered by recent deploy
4. **Disk full on DB host** — extend EBS volume online; purge WAL segments older than retention window
5. **Bad deploy (elevated error rate)** — flip load balancer back to blue environment; post-mortem within 24 h

### Scheduled Maintenance

- Index `VACUUM ANALYZE` runs automatically via PostgreSQL autovacuum. Tune `autovacuum_vacuum_scale_factor` for the `documents` table given its high write rate.
- Redis key expiry is handled passively (TTL) and actively (background eviction). No manual maintenance required.
- Dependency upgrades (Node.js, PostgreSQL minor versions) are applied during off-peak windows with a tested rollback plan.

---

## SLA Targets

| Metric | Prototype | Production Target |
|---|---|---|
| Search p50 latency | < 50 ms (warm cache) | < 20 ms |
| Search p95 latency | < 200 ms (cache miss) | < 500 ms |
| Search p99 latency | < 500 ms | < 1 000 ms |
| Availability | Single container (no HA) | **99.95 %** (four and a half nines) |
| Data durability | Docker volume | 99.999 999 % (Multi-AZ RDS + S3 WAL archive) |
| Recovery time (RTO) | Manual restart | < 5 min (automated failover) |
| Recovery point (RPO) | Up to restart lag | < 1 min (continuous WAL archiving) |

### Path to 99.95 %

99.95 % allows ≈ 4.4 hours of downtime per year — roughly half of three-nines. The additional 0.05 % requires eliminating the failure modes that three-nines tolerates:

1. **Redundancy at every layer** — minimum 3 app replicas across 2 AZs; RDS Multi-AZ with synchronous standby; Redis cluster with 1 replica per shard.
2. **Sub-60-second automated failover** — RDS Multi-AZ promotes the standby in ~30–45 s; ElastiCache automatic failover < 60 s. App connection pools must handle the brief disconnect with retry logic.
3. **Proactive capacity management** — autoscaling triggers at 60 % CPU (not 80 %) to absorb traffic spikes before latency degrades; database connections managed via PgBouncer to prevent exhaustion under load.
4. **Canary releases** — route 5 % of traffic to new version first; auto-rollback if error rate exceeds threshold within 10 minutes. This prevents bad deploys from causing incidents that count against the SLA.
5. **Dependency SLA alignment** — verify that AWS RDS (99.95 %), ElastiCache (99.99 %), and ALB (99.99 %) SLAs compose to support the 99.95 % target. A service's SLA cannot exceed the weakest mandatory dependency.
6. **Runbooks + on-call** — 99.95 % requires incidents to be detected and mitigated in < 15 minutes. Alerting must page within 2 minutes of a threshold breach; on-call engineers must be able to execute the relevant runbook without escalation.

---

## Cost Optimization

### Compute — App Layer

| Strategy | Saving | Trade-off |
|---|---|---|
| **Reserved Instances** (1- or 3-year) | 30–60 % vs on-demand | Upfront commitment; right-size before reserving |
| **Spot / Preemptible Instances** for non-critical replicas | Up to 90 % | Instances can be reclaimed; only safe for stateless app pods behind a load balancer |
| **Rightsizing** | 20–40 % | Requires load testing to know actual CPU/memory ceiling; over-provisioned instances are common |
| **ARM instances** (AWS Graviton, Azure Ampere) | 20 % cheaper, often faster | Verify Node.js native modules build correctly for arm64 |

Run at least two on-demand app instances for availability, then fill out horizontal scaling with spot/preemptible to keep costs low under high load.

### Database — PostgreSQL

**Reserved RDS instances** cut costs by 40–60 % over on-demand for a steady-state primary. For a Multi-AZ deployment:
- Reserve the primary; use on-demand for the standby (standby is rarely active).
- **Read replicas** can be smaller instance types than the primary (they handle only SELECTs and have no write overhead). Scale them independently.

**Storage cost:** PostgreSQL stores both the row data and all GIN indexes. The `search_vector` column and GIN index add roughly 30–50 % to raw data size. Use **gp3 storage** (AWS) which decouples IOPS from capacity, avoiding paying for over-provisioned IOPS.

**Archival:** For tenants whose documents are rarely searched (> 90 days old), move rows to a separate `documents_archive` table on cheaper storage and exclude it from default search. This keeps the hot table small and indexes fast.

### Cache — Redis

**Cache hit ratio is the single biggest cost lever.** Each cache miss causes a PostgreSQL query that consumes CPU and I/O on the database instance. Target > 80 % cache hit ratio for search queries.

Strategies to improve hit ratio:
- **Normalise cache keys** — lowercase and trim the query string before hashing (already done). Consider stripping stopwords too so "the postgresql" and "postgresql" hit the same key.
- **Increase TTL for read-heavy tenants** — tenants with low write rates can safely use a 10–30 min TTL instead of 5 min. Implement per-tenant TTL configured at the API layer.
- **Warm the cache on startup** — after a deploy, pre-populate the top-N queries per tenant from query logs so the first real requests are cache hits.
- **Use ElastiCache Reserved Nodes** — same 30–60 % saving as RDS reserved instances for steady-state Redis usage.
- **Right-size Redis memory** — set `maxmemory` to match actual working set size. An over-sized Redis node wastes money; an under-sized one evicts too aggressively and hurts hit ratio.

### Egress and Networking

- Keep the app, database, and Redis in the **same Availability Zone** for the majority of traffic to eliminate cross-AZ data transfer charges (typically $0.01–0.02/GB but adds up at scale).
- Use **VPC endpoints** for managed services (S3, Secrets Manager) to avoid NAT gateway egress costs.
- Enable **HTTP compression** (gzip) on the API for large search result payloads — reduces client egress and can meaningfully lower data transfer bills if results include full document content.

### Cost Monitoring

- Tag all resources with `tenant`, `env`, and `service` to enable per-tenant cost attribution.
- Set **AWS Cost Anomaly Detection** (or equivalent) alerts to catch unexpected spikes within hours.
- Review **Trusted Advisor / Cost Explorer** recommendations monthly; reserved instance coverage and rightsizing suggestions update as usage patterns change.
