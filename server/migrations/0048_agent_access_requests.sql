-- An agent asks for access; the account's owner approves it in a browser (agent-access.ts).
-- `secret_hash` becomes a one-time join code on approval, bound to the keys in `key_hash`.
CREATE TABLE agent_access_requests (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL,
  handle TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  target TEXT,
  owner_hint TEXT,
  role TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'denied')),
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  page_ids TEXT NOT NULL DEFAULT '[]',
  list_pages INTEGER NOT NULL DEFAULT 0 CHECK (list_pages IN (0, 1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX agent_access_requests_code ON agent_access_requests(user_code);
CREATE INDEX agent_access_requests_owner ON agent_access_requests(owner_hint) WHERE owner_hint IS NOT NULL;
CREATE INDEX agent_access_requests_expiry ON agent_access_requests(expires_at);
-- The owner let this agent see the names and addresses of every page in the account, and nothing in them.
ALTER TABLE agents ADD COLUMN list_pages INTEGER NOT NULL DEFAULT 0 CHECK (list_pages IN (0, 1));
