-- Each permission covers the reviewed, normalized operation on one immutable team.
CREATE TABLE agent_team_permissions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  intent TEXT NOT NULL,
  expires INTEGER NOT NULL,
  FOREIGN KEY(team_id,account_id) REFERENCES team_members(team_id,account_id) ON DELETE CASCADE,
  UNIQUE(agent_id, account_id, team_id, intent)
);
CREATE INDEX agent_team_permissions_owner ON agent_team_permissions(account_id, expires);

CREATE TRIGGER agent_permissions_lost_ownership
AFTER UPDATE OF role, expires_at ON team_members
WHEN OLD.role = 'owner' AND (NEW.role <> 'owner' OR NEW.expires_at IS NOT OLD.expires_at)
BEGIN
  DELETE FROM agent_team_permissions WHERE team_id = OLD.team_id AND account_id = OLD.account_id;
END;
