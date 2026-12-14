-- A member's own agent ("bring your own agent") is granted by that member: `granted_by` names
-- `member:<account>` beside the creator and the owner. SQLite cannot change a CHECK in place, so
-- the routing table is rebuilt with the same rows.
PRAGMA defer_foreign_keys = true;
CREATE TABLE agent_grants_next (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  granted_at INTEGER NOT NULL,
  granted_by TEXT NOT NULL CHECK (granted_by IN ('creator', 'owner') OR granted_by GLOB 'member:?*'),
  PRIMARY KEY (agent_id, page_id)
);
INSERT INTO agent_grants_next (agent_id, page_id, scopes, revision, granted_at, granted_by)
  SELECT agent_id, page_id, scopes, revision, granted_at, granted_by FROM agent_grants;
DROP TABLE agent_grants;
ALTER TABLE agent_grants_next RENAME TO agent_grants;
CREATE INDEX agent_grants_page ON agent_grants(page_id);
