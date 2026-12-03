-- First-class Teams, Team Home Tendrils, Team Directory Routes (/@<team>/<path>),
-- and Canonical Official Template Directory (/templates/<name>).
-- Additive, S19-compatible migration: zero breaking changes to existing accounts or pages.

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  home_tendril_id TEXT REFERENCES tendrils(id) ON DELETE SET NULL,
  home_log_id TEXT,
  created_by_account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'team')),
  external_org_scope TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_teams_slug ON teams(slug);
CREATE INDEX IF NOT EXISTS idx_teams_home ON teams(home_tendril_id);

CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'billing')),
  home_log_id TEXT,
  joined_at INTEGER NOT NULL,
  invited_by TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  expires_at INTEGER,
  PRIMARY KEY (team_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_team_members_account ON team_members(account_id);

CREATE TABLE IF NOT EXISTS team_routes (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  tendril_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'template')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, path)
);

CREATE INDEX IF NOT EXISTS idx_team_routes_tendril ON team_routes(tendril_id);

CREATE TABLE IF NOT EXISTS official_templates (
  name TEXT PRIMARY KEY,
  tendril_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  log_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

ALTER TABLE tendrils ADD COLUMN owner_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tendrils_owner_team ON tendrils(owner_team_id);
