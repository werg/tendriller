-- Per-tendril opt-in stateless Page AI Compute API (`/_tendril/ai/*`),
-- metered under the shared account AI compute units pool (`usage_periods.cloud_agent_turns`)
-- with BYOK support (`account_llm_keys`) and per-page daily unit guardrails.

CREATE TABLE page_ai_configs (
  page_id TEXT PRIMARY KEY REFERENCES tendrils(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  provider TEXT NOT NULL DEFAULT 'workers-ai',
  default_chat_model TEXT NOT NULL DEFAULT '@cf/openai/gpt-oss-120b',
  default_decide_model TEXT NOT NULL DEFAULT '@cf/zai-org/glm-4.7-flash',
  default_image_model TEXT NOT NULL DEFAULT '@cf/black-forest-labs/flux-1-schnell',
  default_embed_model TEXT NOT NULL DEFAULT '@cf/baai/bge-m3',
  default_audio_model TEXT NOT NULL DEFAULT '@cf/openai/whisper-large-v3-turbo',
  tasks_json TEXT NOT NULL,
  caller_policy TEXT NOT NULL DEFAULT 'owner_only' CHECK (caller_policy IN ('owner_only', 'members', 'visitors')),
  daily_unit_cap INTEGER NOT NULL DEFAULT 50 CHECK (daily_unit_cap >= 1),
  allow_model_override INTEGER NOT NULL DEFAULT 1 CHECK (allow_model_override IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_page_ai_configs_account ON page_ai_configs(account_id, updated_at);

CREATE TABLE page_ai_usage_daily (
  page_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  units_used INTEGER NOT NULL DEFAULT 0,
  calls_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, day_utc)
) WITHOUT ROWID;
CREATE INDEX idx_page_ai_usage_daily_updated ON page_ai_usage_daily(updated_at);
