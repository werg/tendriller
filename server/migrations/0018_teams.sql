-- First-class Teams, Team Home Tendrils, Team Directory Routes (/@<team>/<path>),
-- and Canonical Official Template Directory (/templates/<name>).
-- Pre-public schema: Team lifetime is independent of its creator account.

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  home_tendril_id TEXT REFERENCES tendrils(id) ON DELETE SET NULL,
  home_log_id TEXT,
  created_by_account TEXT REFERENCES accounts(id) ON DELETE SET NULL,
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


-- Keep an enduring owner even when two managers leave concurrently. Team deletion
-- removes the parent first, so its cascade is deliberately exempt.
CREATE TRIGGER IF NOT EXISTS team_last_owner_delete
BEFORE DELETE ON team_members
WHEN OLD.role = 'owner' AND EXISTS (SELECT 1 FROM teams WHERE id = OLD.team_id)
 AND NOT EXISTS (SELECT 1 FROM team_members WHERE team_id = OLD.team_id
   AND account_id != OLD.account_id AND role = 'owner' AND expires_at IS NULL)
BEGIN
 SELECT RAISE(ABORT, 'last_team_owner');
END;

CREATE TRIGGER IF NOT EXISTS team_last_owner_update
BEFORE UPDATE OF role, expires_at ON team_members
WHEN OLD.role = 'owner' AND (NEW.role != 'owner' OR NEW.expires_at IS NOT NULL)
 AND NOT EXISTS (SELECT 1 FROM team_members WHERE team_id = OLD.team_id
   AND account_id != OLD.account_id AND role = 'owner' AND expires_at IS NULL)
BEGIN
 SELECT RAISE(ABORT, 'last_team_owner');
END;
