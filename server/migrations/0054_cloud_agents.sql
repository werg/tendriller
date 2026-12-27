-- Account-owned cross-tendril configurable Cloud Agents (`pi-durable` Durable Objects)
-- + encrypted BYOK LLM provider keys + monthly hosted-turn metering.

CREATE TABLE account_llm_keys (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  key_hint TEXT NOT NULL DEFAULT '',
  base_url TEXT,
  sealed_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, provider)
) WITHOUT ROWID;

CREATE TABLE cloud_agents (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  thinking_level TEXT NOT NULL DEFAULT 'off' CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium', 'high')),
  instructions TEXT NOT NULL DEFAULT '',
  max_turns INTEGER NOT NULL DEFAULT 12 CHECK (max_turns BETWEEN 1 AND 30),
  daily_turn_cap INTEGER NOT NULL DEFAULT 50 CHECK (daily_turn_cap >= 1),
  public_key TEXT NOT NULL,
  wrap_key TEXT NOT NULL,
  sealed_keys TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, handle)
);
CREATE INDEX idx_cloud_agents_account ON cloud_agents(account_id, created_at);

CREATE TABLE cloud_agent_attachments (
  agent_id TEXT NOT NULL REFERENCES cloud_agents(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  capabilities_json TEXT NOT NULL,
  trigger_policy TEXT NOT NULL DEFAULT 'members' CHECK (trigger_policy IN ('members', 'owner_only', 'public_demo')),
  auto_reply INTEGER NOT NULL DEFAULT 1 CHECK (auto_reply IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, page_id)
) WITHOUT ROWID;
CREATE INDEX idx_cloud_agent_attachments_page ON cloud_agent_attachments(page_id);
CREATE INDEX idx_cloud_agent_attachments_account ON cloud_agent_attachments(account_id);

CREATE TABLE cloud_agent_turns (
  agent_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  triggered_by TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  is_byok INTEGER NOT NULL DEFAULT 0 CHECK (is_byok IN (0, 1)),
  day_utc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  prompt_sha256 TEXT NOT NULL,
  result_json TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, request_id)
);
CREATE INDEX idx_cloud_agent_turns_day ON cloud_agent_turns(agent_id, day_utc);
CREATE INDEX idx_cloud_agent_turns_created ON cloud_agent_turns(created_at);

ALTER TABLE accounts ADD COLUMN cloud_agent_cap INTEGER CHECK (cloud_agent_cap IS NULL OR cloud_agent_cap >= 0);
ALTER TABLE accounts ADD COLUMN cloud_agent_turn_cap INTEGER CHECK (cloud_agent_turn_cap IS NULL OR cloud_agent_turn_cap >= 0);

ALTER TABLE usage_periods ADD COLUMN cloud_agent_turns INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_periods ADD COLUMN complimentary_cloud_agent_turns INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_periods ADD COLUMN reported_cloud_agent_overage_turns INTEGER NOT NULL DEFAULT 0;
