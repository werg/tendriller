-- Reservations count even when the provider fails, times out, or the client disconnects.
-- One atomic INSERT evaluates account, page and service budgets before paid work starts.
CREATE TABLE cloud_agent_requests (
  account_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  day INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  result TEXT CHECK (result IS NULL OR length(CAST(result AS BLOB)) <= 14336),
  CHECK ((status = 'completed') = (result IS NOT NULL)),
  PRIMARY KEY (account_id, request_id)
) WITHOUT ROWID;

CREATE INDEX cloud_agent_account_day ON cloud_agent_requests (account_id, day);
CREATE INDEX cloud_agent_page_day ON cloud_agent_requests (page_id, day);
CREATE INDEX cloud_agent_service_day ON cloud_agent_requests (day);
CREATE INDEX cloud_agent_active_account ON cloud_agent_requests (account_id, created_at) WHERE status = 'pending';
CREATE INDEX cloud_agent_active_page ON cloud_agent_requests (page_id, created_at) WHERE status = 'pending';
CREATE INDEX cloud_agent_created ON cloud_agent_requests (created_at);
