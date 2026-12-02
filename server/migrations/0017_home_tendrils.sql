-- Canonical Personal and Organization Home Tendril pointers (template libraries & E2EE workspace portals).
CREATE TABLE IF NOT EXISTS home_tendrils (
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('account', 'org')),
  scope_id TEXT NOT NULL,
  tendril_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  set_by_account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_kind, scope_id)
);

CREATE INDEX IF NOT EXISTS home_tendrils_page ON home_tendrils(tendril_id);

-- The identity provider proves membership. The service operator delegates Home management separately.
CREATE TABLE org_home_managers (
  scope_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (scope_id, account_id)
);
