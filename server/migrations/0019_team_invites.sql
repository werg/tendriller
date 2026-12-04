-- Team invitations: zero email-enumeration, explicit recipient consent, revocable links.
CREATE TABLE IF NOT EXISTS team_invites (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'billing')),
  expected_email TEXT,
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_by TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  redeemed_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_team_invites_team ON team_invites(team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_team_invites_email ON team_invites(expected_email) WHERE expected_email IS NOT NULL AND redeemed_at IS NULL AND revoked_at IS NULL;
