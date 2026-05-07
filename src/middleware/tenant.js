/**
 * Extracts and validates the X-Tenant-ID header.
 * Attaches req.tenantId for downstream handlers.
 *
 * Assumption: tenant identity is trusted from the header (no JWT).
 * In production this would verify a signed token instead.
 */
function requireTenant(req, res, next) {
  const tenantId = req.headers['x-tenant-id'];

  if (!tenantId || tenantId.trim() === '') {
    return res.status(400).json({
      error: 'X-Tenant-ID header is required',
    });
  }

  req.tenantId = tenantId.trim();
  next();
}

module.exports = { requireTenant };
