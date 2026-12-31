-- Restored verbatim from the production schema applied 2026-08-14. The source was
-- omitted from a later release; the filename must stay as recorded in d1_migrations.
CREATE TABLE issuer_admin_passkeys (
  credential_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0 CHECK (counter >= 0),
  transports TEXT NOT NULL DEFAULT '[]',
  device_type TEXT NOT NULL,
  backed_up INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
  label TEXT NOT NULL DEFAULT 'Passkey',
  created_by_email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE issuer_admin_passkey_challenges (
  challenge_id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('registration', 'authentication')),
  authorized_email TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_issuer_admin_passkey_challenges_expiry
  ON issuer_admin_passkey_challenges(expires_at);

CREATE TABLE issuer_admin_sessions (
  session_hash TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  admin_email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  FOREIGN KEY (credential_id) REFERENCES issuer_admin_passkeys(credential_id) ON DELETE CASCADE
);

CREATE INDEX idx_issuer_admin_sessions_expiry
  ON issuer_admin_sessions(expires_at);
