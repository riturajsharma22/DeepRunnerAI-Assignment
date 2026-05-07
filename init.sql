-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Enable trigram operators for fuzzy / similarity search
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Main documents table
CREATE TABLE IF NOT EXISTS documents (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id   VARCHAR(255) NOT NULL,
    title       TEXT NOT NULL,
    content     TEXT NOT NULL,
    metadata    JSONB DEFAULT '{}',
    -- Weighted tsvector: title carries weight A (highest), content weight B
    search_vector TSVECTOR,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    updated_at  TIMESTAMPTZ DEFAULT NOW()
);

-- GIN index enables fast full-text search over tsvector
CREATE INDEX IF NOT EXISTS idx_documents_search_vector
    ON documents USING GIN(search_vector);

-- B-tree index for tenant isolation in all queries
CREATE INDEX IF NOT EXISTS idx_documents_tenant_id
    ON documents(tenant_id);

-- Composite index for paginated tenant queries ordered by time
CREATE INDEX IF NOT EXISTS idx_documents_tenant_created
    ON documents(tenant_id, created_at DESC);

-- GIN trigram index on the concatenated body — enables similarity() to use the index
-- for fuzzy search fallback when full-text search yields no results
CREATE INDEX IF NOT EXISTS idx_documents_body_trgm
    ON documents USING GIN((title || ' ' || content) gin_trgm_ops);

-- Automatically rebuild search_vector whenever title or content changes
CREATE OR REPLACE FUNCTION update_search_vector()
RETURNS TRIGGER AS $$
BEGIN
    NEW.search_vector :=
        setweight(to_tsvector('english', COALESCE(NEW.title, '')), 'A') ||
        setweight(to_tsvector('english', COALESCE(NEW.content, '')), 'B');
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_update_search_vector
    BEFORE INSERT OR UPDATE ON documents
    FOR EACH ROW
    EXECUTE FUNCTION update_search_vector();
