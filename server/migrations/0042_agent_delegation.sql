-- Replace team-only agent requests & 7-day repeat permissions with one unified
-- delegation tier per agent/MCP grant ('scoped' | 'review' | 'trusted') and one
-- unified agent_actions table for singular owner approval or approval-free audit.
DROP TRIGGER IF EXISTS agent_permissions_lost_ownership;
DROP TABLE IF EXISTS agent_team_permissions;
DROP TABLE IF EXISTS agent_requests;

ALTER TABLE agents ADD COLUMN delegation TEXT NOT NULL DEFAULT 'scoped'
  CHECK (delegation IN ('scoped', 'review', 'trusted'));

ALTER TABLE integration_oauth_grants ADD COLUMN delegation TEXT NOT NULL DEFAULT 'scoped'
  CHECK (delegation IN ('scoped', 'review', 'trusted'));

CREATE TABLE agent_actions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  principal TEXT NOT NULL,
  label TEXT NOT NULL,
  intent TEXT NOT NULL,
  expires INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  receipt TEXT
);
CREATE INDEX agent_actions_expiry ON agent_actions(expires);
CREATE INDEX agent_actions_principal ON agent_actions(principal, state);
CREATE INDEX agent_actions_account_state ON agent_actions(account_id, state, expires);
