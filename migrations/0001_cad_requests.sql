-- A preview contains no lead data. Confirmation attaches one email to that request.
CREATE TABLE cad_requests (
  request_hash TEXT PRIMARY KEY,
  sku TEXT NOT NULL,
  model_sha256 TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  email TEXT,
  confirmed_at INTEGER,
  consent_version TEXT,
  grant_hash TEXT UNIQUE,
  first_served_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX cad_preview_expiry ON cad_requests(expires_at) WHERE confirmed_at IS NULL;
