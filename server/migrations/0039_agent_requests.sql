-- Short-lived, one-use owner decisions. No bearer credentials or invite links.
CREATE TABLE agent_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  intent TEXT NOT NULL,
  expires INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  receipt TEXT
);
CREATE INDEX agent_requests_expiry ON agent_requests(expires);
CREATE INDEX agent_requests_agent ON agent_requests(agent_id, state);
