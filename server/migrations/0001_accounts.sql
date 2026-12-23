-- The accounts database: accounts, sign-in, teams, page ownership, billing and what the service keeps about pages.
-- A schema change is a new migration beside this file; a deployment applies those it has not recorded.

-- Accounts and sign-in

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  email TEXT,
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  suspended_at INTEGER,
  deleting_at INTEGER,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team', 'unlimited')),
  page_cap INTEGER CHECK (page_cap IS NULL OR page_cap >= 0),
  resident_cap INTEGER CHECK (resident_cap IS NULL OR resident_cap >= 0),
  storage_cap INTEGER CHECK (storage_cap IS NULL OR storage_cap >= 0),
  agent_cap INTEGER CHECK (agent_cap IS NULL OR agent_cap >= 0),
  guest_cap INTEGER CHECK (guest_cap IS NULL OR guest_cap >= 0),
  version_retention_cap INTEGER CHECK (version_retention_cap IS NULL OR version_retention_cap >= 1),
  mcp_page_cap INTEGER CHECK (mcp_page_cap IS NULL OR mcp_page_cap >= 0),
  mcp_call_cap INTEGER CHECK (mcp_call_cap IS NULL OR mcp_call_cap >= 0),
  mcp_store_cap INTEGER CHECK (mcp_store_cap IS NULL OR mcp_store_cap >= 0),
  media_bytes_cap INTEGER CHECK (media_bytes_cap IS NULL OR media_bytes_cap >= 0),
  payg_enabled INTEGER NOT NULL DEFAULT 0 CHECK (payg_enabled IN (0, 1)),
  payg_spend_cap_cents INTEGER DEFAULT 2500 CHECK (payg_spend_cap_cents IS NULL OR payg_spend_cap_cents >= 0),
  subdomain_cap INTEGER,
  auto_delete_archived INTEGER NOT NULL DEFAULT 1 CHECK (auto_delete_archived IN (0, 1)),
  -- The daily quota check takes accounts whose last check is older than a day.
  lifecycle_checked_at INTEGER NOT NULL DEFAULT 0,
  -- New pages must be paranoid while it is on (docs/design/PARANOID_MODE.md).
  default_paranoid INTEGER NOT NULL DEFAULT 0 CHECK (default_paranoid IN (0, 1)),
  access_mode TEXT CHECK (access_mode IN ('separate', 'setting-up', 'unified')),
  home_setup_lease INTEGER,
  -- The name the person confirmed last, anywhere; NULL until they confirm one (docs/MEMBERSHIP.md, Names).
  display_name TEXT
);
CREATE INDEX accounts_lifecycle_checked ON accounts(lifecycle_checked_at);

CREATE TABLE identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  login TEXT NOT NULL,
  email TEXT,
  created_at INTEGER NOT NULL,
  -- The provider profile's name, which pre-fills the name line before the person confirms.
  profile_name TEXT,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_account ON identities(account_id);

CREATE TABLE identity_emails (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT NOT NULL,
  PRIMARY KEY (provider, subject, email),
  FOREIGN KEY (provider, subject) REFERENCES identities(provider, subject) ON DELETE CASCADE
);

CREATE TABLE sessions (
  hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_account ON sessions(account_id);

CREATE TABLE oauth_states (
  hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  verifier TEXT NOT NULL,
  return_to TEXT NOT NULL,
  link_account TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE page_codes (
  hash TEXT PRIMARY KEY,
  tendril_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A withdrawal commits with directory membership and reaches page objects at once or on their next
-- authenticated request.
CREATE TABLE page_session_revocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  UNIQUE (page_id, account_id)
);

CREATE TABLE account_notices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  tendril_id TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX account_notices_owner ON account_notices(account_id, created_at DESC);

CREATE TABLE account_appeals (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution TEXT
);
CREATE INDEX account_appeals_open ON account_appeals(resolved_at, created_at);

-- What waits for a person across their pages ("Needs you" on Home): an ask, a mention or a reply, by
-- page. Content-free: the kind and a count. Cleared when the person opens the page's conversation.
CREATE TABLE account_attention (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ask', 'mention', 'reply')),
  count INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, page_id)
);
CREATE INDEX account_attention_recent ON account_attention(account_id, updated_at);

-- Pages

-- One row per page. `state` is active, archived or held; the account_tendril_cap_* triggers count only
-- active rows, so archiving frees a slot. An ephemeral page is an ad_hoc row with `expires_at` set.
CREATE TABLE tendrils (
  id TEXT PRIMARY KEY,
  owner_account TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  intended_owner TEXT,
  creator_ip TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  state TEXT NOT NULL DEFAULT 'active',
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  lifetime TEXT NOT NULL DEFAULT 'ad_hoc' CHECK (lifetime IN ('ad_hoc', 'resident')),
  name TEXT,
  slug TEXT,
  -- Recorded on allocation, so an allocation retried after a lost reply finds its page.
  application_id TEXT,
  last_active_at INTEGER,
  archived_at INTEGER,
  archive_reason TEXT CHECK (archive_reason IS NULL OR archive_reason IN ('owner', 'agent', 'idle', 'headroom')),
  -- The page object's log, CAS and publication files were freed; an admitted peer seeds them on restore.
  host_data_deleted_at INTEGER,
  restored_at INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  -- Bytes the host held when the page was archived.
  host_bytes INTEGER NOT NULL DEFAULT 0 CHECK (host_bytes >= 0),
  -- As the page's log last said it, for the dashboard; NULL: not known yet.
  paranoid INTEGER CHECK (paranoid IS NULL OR paranoid IN (0, 1)),
  -- Lets the Worker serve public content without waking the page object.
  open_readers INTEGER NOT NULL DEFAULT 0 CHECK (open_readers IN (0, 1)),
  private_log INTEGER NOT NULL DEFAULT 1 CHECK (private_log IN (0, 1)),
  expires_at INTEGER,
  owner_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  subdomain TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  log_id TEXT,
  encrypted_release INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  open_writers INTEGER NOT NULL DEFAULT 0,
  theme_color TEXT,
  icon TEXT,
  primary_agent_id TEXT,
  last_activity_ts INTEGER,
  last_activity_summary TEXT,
  summary_json TEXT,
  summary_synced_at INTEGER,
  signal_listeners_until INTEGER,
  authority_mark TEXT,
  -- While in the future, a committed write tells the page object: an assistant waits for messages
  -- (server/src/mcp-events.ts).
  event_watch_until INTEGER
);
CREATE INDEX tendrils_owner ON tendrils(owner_account);
CREATE INDEX tendrils_owner_lifecycle ON tendrils(owner_account, state, last_active_at);
CREATE INDEX tendrils_owner_archived ON tendrils(owner_account, archived_at) WHERE state = 'archived';
CREATE INDEX tendrils_owner_application ON tendrils(owner_account, application_id);
CREATE INDEX idx_tendrils_owner_team ON tendrils(owner_team_id);

-- Pages an account takes part in without owning them, mirrored from each page object ("Shared with you").
CREATE TABLE page_participants (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, page_id)
);
CREATE INDEX page_participants_page ON page_participants(page_id);

CREATE TABLE page_versions (
  page_id TEXT PRIMARY KEY REFERENCES tendrils(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  runtime_id TEXT NOT NULL,
  runtime_version TEXT NOT NULL,
  published_at INTEGER NOT NULL
);
CREATE INDEX page_versions_runtime ON page_versions(runtime_version, runtime_id);

CREATE TABLE page_subdomains (
  subdomain TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  tendril_id TEXT NOT NULL UNIQUE REFERENCES tendrils(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX page_subdomains_account ON page_subdomains(account_id, created_at DESC);

-- A committed binding change carries its mirror repair across Worker restarts.
CREATE TABLE subdomain_mirror_queue (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  last_attempt INTEGER NOT NULL DEFAULT 0,
  tendril_id TEXT NOT NULL UNIQUE REFERENCES tendrils(id) ON DELETE CASCADE
);
CREATE INDEX subdomain_mirror_schedule ON subdomain_mirror_queue (last_attempt, revision);

CREATE TABLE custom_domains (
  hostname TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  tendril_id TEXT NOT NULL UNIQUE REFERENCES tendrils(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'error')),
  cf_hostname_id TEXT,
  verification_txt_name TEXT,
  verification_txt_value TEXT,
  ssl_status TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  verified_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX custom_domains_account ON custom_domains(account_id, created_at DESC);

-- The host's one copy of each publication file (server/src/shared-files.ts), however many pages publish
-- it. D1 orders a page taking a reference against the last page letting go.
CREATE TABLE shared_files (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  risk_score INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('writing', 'ready', 'deleting')),
  created_at INTEGER NOT NULL,
  public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1))
);

-- `principal` sent or took the file for the page. Anyone else sends the bytes, so a probe never tells a
-- page whether another account's private page holds a file.
CREATE TABLE shared_file_refs (
  hash TEXT NOT NULL,
  page_id TEXT NOT NULL,
  principal TEXT,
  PRIMARY KEY (hash, page_id)
);
CREATE INDEX shared_file_refs_page ON shared_file_refs(page_id);
CREATE INDEX shared_file_refs_principal ON shared_file_refs(hash, principal);

CREATE TABLE anonymous_creations (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  released INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX anonymous_creations_ts ON anonymous_creations(ts);
CREATE INDEX anonymous_creations_live ON anonymous_creations(id) WHERE released = 0;

CREATE TABLE creation_ip (
  ip TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (ip, day)
);

-- Service state, moderation and totals

CREATE TABLE service_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('open', 'creation_paused', 'read_only')),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  storage_cap INTEGER NOT NULL DEFAULT 10737418240,
  account_page_cap INTEGER DEFAULT 20 CHECK (account_page_cap IS NULL OR account_page_cap >= 0),
  account_resident_cap INTEGER DEFAULT 5 CHECK (account_resident_cap IS NULL OR account_resident_cap >= 0),
  account_storage_cap INTEGER DEFAULT 209715200 CHECK (account_storage_cap IS NULL OR account_storage_cap >= 0)
);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  tendril_id TEXT NOT NULL,
  account_id TEXT,
  source TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  disqualified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX reports_tendril_time ON reports(tendril_id, created_at);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_log_premium_page ON audit_log(created_at DESC, id DESC) WHERE action IN ('premium:grant', 'premium:revoke');

CREATE TABLE blocks (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  reason TEXT,
  expires_at INTEGER,
  PRIMARY KEY (kind, value)
);

CREATE TABLE appeals (
  id TEXT PRIMARY KEY,
  tendril_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution TEXT
);
CREATE INDEX appeals_open ON appeals(resolved_at, created_at);

CREATE TABLE suspension_queue (
  tendril_id TEXT PRIMARY KEY REFERENCES tendrils(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('disable', 'restore')),
  queued_at INTEGER NOT NULL
);

-- Service-wide totals only: no account or page identifiers, request data, labels or free metadata.
-- Recorded when metering flushes, not on individual requests.
CREATE TABLE service_usage_daily (
  day TEXT PRIMARY KEY CHECK (length(day) = 10 AND day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  mcp_calls INTEGER NOT NULL DEFAULT 0 CHECK (typeof(mcp_calls) = 'integer' AND mcp_calls BETWEEN 0 AND 9007199254740991),
  relay_ms INTEGER NOT NULL DEFAULT 0 CHECK (typeof(relay_ms) = 'integer' AND relay_ms BETWEEN 0 AND 9007199254740991),
  relay_bytes INTEGER NOT NULL DEFAULT 0 CHECK (typeof(relay_bytes) = 'integer' AND relay_bytes BETWEEN 0 AND 9007199254740991),
  media_bytes INTEGER NOT NULL DEFAULT 0 CHECK (typeof(media_bytes) = 'integer' AND media_bytes BETWEEN 0 AND 9007199254740991)
);

-- One snapshot per UTC day: gauges, never summed across days. Storage is what is reserved, not bytes
-- measured on disk.
CREATE TABLE service_inventory_daily (
  day TEXT PRIMARY KEY CHECK (length(day) = 10 AND day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  captured_at INTEGER NOT NULL CHECK (typeof(captured_at) = 'integer' AND captured_at BETWEEN 0 AND 253402300799999),
  total_accounts INTEGER NOT NULL CHECK (typeof(total_accounts) = 'integer' AND total_accounts BETWEEN 0 AND 9007199254740991),
  active_accounts INTEGER NOT NULL CHECK (typeof(active_accounts) = 'integer' AND active_accounts BETWEEN 0 AND 9007199254740991),
  total_pages INTEGER NOT NULL CHECK (typeof(total_pages) = 'integer' AND total_pages BETWEEN 0 AND 9007199254740991),
  active_pages INTEGER NOT NULL CHECK (typeof(active_pages) = 'integer' AND active_pages BETWEEN 0 AND 9007199254740991),
  resident_pages INTEGER NOT NULL CHECK (typeof(resident_pages) = 'integer' AND resident_pages BETWEEN 0 AND 9007199254740991),
  total_agents INTEGER NOT NULL CHECK (typeof(total_agents) = 'integer' AND total_agents BETWEEN 0 AND 9007199254740991),
  unrevoked_agents INTEGER NOT NULL CHECK (typeof(unrevoked_agents) = 'integer' AND unrevoked_agents BETWEEN 0 AND 9007199254740991),
  reserved_bytes INTEGER NOT NULL CHECK (typeof(reserved_bytes) = 'integer' AND reserved_bytes BETWEEN 0 AND 9007199254740991),
  capacity_bytes INTEGER NOT NULL CHECK (typeof(capacity_bytes) = 'integer' AND capacity_bytes BETWEEN 0 AND 9007199254740991)
);

-- Bug and DX reports from agents and the CLI, for the admin page.
CREATE TABLE agent_feedback (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tool TEXT,
  command TEXT,
  page TEXT,
  error_code TEXT,
  repro TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  surface TEXT NOT NULL,
  author TEXT,
  context_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution_note TEXT
);
CREATE INDEX idx_agent_feedback_status_created ON agent_feedback(status, created_at DESC);
CREATE INDEX idx_agent_feedback_kind_severity ON agent_feedback(kind, severity, created_at DESC);
CREATE INDEX idx_agent_feedback_author_created ON agent_feedback(author, created_at);

-- Plans, usage and billing

CREATE TABLE subscriptions (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'polar',
  customer_id TEXT,
  subscription_id TEXT UNIQUE,
  plan_id TEXT NOT NULL CHECK (plan_id IN ('free', 'pro', 'team', 'unlimited')),
  billing_interval TEXT NOT NULL DEFAULT 'month' CHECK (billing_interval IN ('month', 'year')),
  status TEXT NOT NULL CHECK (status IN ('active', 'trialing', 'past_due', 'canceled', 'incomplete', 'revoked')),
  period_start INTEGER,
  period_end INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  grace_until INTEGER,
  updated_at INTEGER NOT NULL,
  provider_event_at INTEGER,
  provider_event_id TEXT
);
CREATE INDEX subscriptions_customer ON subscriptions(customer_id);

CREATE TABLE billing_events (
  event_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,
  account_id TEXT,
  received_at INTEGER NOT NULL
);

CREATE TABLE usage_periods (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  mcp_calls INTEGER NOT NULL DEFAULT 0 CHECK (mcp_calls >= 0),
  media_bytes INTEGER NOT NULL DEFAULT 0 CHECK (media_bytes >= 0),
  reported_media_overage_mb INTEGER NOT NULL DEFAULT 0 CHECK (reported_media_overage_mb >= 0),
  reported_mcp_overage_calls INTEGER NOT NULL DEFAULT 0 CHECK (reported_mcp_overage_calls >= 0),
  updated_at INTEGER NOT NULL,
  -- Kept after a grant ends, so a later paid plan never turns complimentary usage into charges.
  complimentary_mcp_calls INTEGER NOT NULL DEFAULT 0 CHECK (complimentary_mcp_calls >= 0),
  complimentary_media_bytes INTEGER NOT NULL DEFAULT 0 CHECK (complimentary_media_bytes >= 0),
  PRIMARY KEY (account_id, period)
);
CREATE INDEX usage_periods_period ON usage_periods(period);

-- Complimentary access is a ledger of its own: billing webhooks own accounts.plan and its caps, and a
-- grant never creates a subscription. Revocation is permanent; a change needs a new id.
CREATE TABLE premium_grants (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL CHECK (plan_id IN ('pro', 'team')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER CHECK (expires_at IS NULL OR (expires_at > created_at AND expires_at <= 253402300799999)),
  created_by TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  revoked_at INTEGER,
  revoked_by TEXT,
  revoke_reason TEXT CHECK (revoke_reason IS NULL OR length(revoke_reason) BETWEEN 1 AND 500),
  CHECK ((revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revoke_reason IS NOT NULL))
);
CREATE INDEX premium_grants_account_active ON premium_grants(account_id, revoked_at, expires_at);
CREATE INDEX premium_grants_account_history ON premium_grants(account_id, created_at DESC, id DESC);

CREATE TABLE account_daily_do_usage (
  account_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(account_id, day_utc)
);
CREATE INDEX account_daily_do_usage_day ON account_daily_do_usage(day_utc);

-- A reservation counts even when the provider fails, times out or the client disconnects. One INSERT
-- evaluates the account, page and service budgets before paid work starts.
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

-- TURN credentials the host issued (server/src/realtime.ts). Cloudflare reports egress per
-- `customIdentifier`, charged to the account that owned the page when the credential was issued.
CREATE TABLE turn_credentials (
  ident TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  usernames TEXT NOT NULL DEFAULT '[]',
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX turn_credentials_account ON turn_credentials(account_id, expires_at);
CREATE INDEX turn_credentials_expiry ON turn_credentials(expires_at);

-- Analytics are charged once: one closed window [previous, reconciled_until) per run.
CREATE TABLE turn_usage_reconciled (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reconciled_until INTEGER NOT NULL
);

-- Agents

CREATE TABLE agents (
  id TEXT PRIMARY KEY CHECK (id GLOB 'ag_*'),
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  owner_email TEXT,
  handle TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  revoked_at INTEGER,
  -- ML-KEM-768 public key (2368 lowercase hex) that page members seal epoch keys to.
  wrap_key TEXT NOT NULL DEFAULT '',
  delegation TEXT NOT NULL DEFAULT 'scoped' CHECK (delegation IN ('scoped', 'review', 'trusted')),
  -- The owner let this agent see the names and addresses of every page, and nothing in them.
  list_pages INTEGER NOT NULL DEFAULT 0 CHECK (list_pages IN (0, 1)),
  CHECK (account_id IS NOT NULL OR owner_email IS NOT NULL)
);
-- Handles are unique case-insensitively among an account's live agents; a revoked one may be reused.
CREATE UNIQUE INDEX agents_account_handle ON agents(account_id, lower(handle)) WHERE account_id IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX agents_owner_email ON agents(owner_email) WHERE account_id IS NULL;

CREATE TABLE agent_grants (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  granted_at INTEGER NOT NULL,
  granted_by TEXT NOT NULL CHECK (granted_by IN ('creator', 'owner') OR granted_by GLOB 'member:?*'),
  PRIMARY KEY (agent_id, page_id)
);
CREATE INDEX agent_grants_page ON agent_grants(page_id);

CREATE TABLE agent_join_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  page_id TEXT REFERENCES tendrils(id) ON DELETE CASCADE,
  sponsored INTEGER NOT NULL DEFAULT 0 CHECK (sponsored IN (0, 1))
);
CREATE INDEX agent_join_codes_account ON agent_join_codes(account_id, expires_at);
CREATE INDEX agent_join_codes_page ON agent_join_codes(page_id) WHERE page_id IS NOT NULL;

-- An agent asks for access and the account's owner approves in a browser (server/src/agent-access.ts).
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

-- What an agent asked to do (`review`) or did (`trusted`) under its delegation tier.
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

CREATE TABLE agent_versions (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  core_version TEXT,
  tools_version TEXT,
  chronolog_version TEXT,
  authority_version TEXT,
  node_version TEXT,
  kit_id TEXT,
  packages_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX agent_versions_updated ON agent_versions(updated_at DESC);

-- Broadcasts

CREATE TABLE system_broadcasts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE CHECK (id GLOB 'bc_*'),
  kind TEXT NOT NULL CHECK (kind IN ('upgrade', 'security', 'maintenance', 'deprecation', 'announcement')),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'recommended', 'urgent', 'critical')),
  audiences TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  docs_url TEXT,
  action_json TEXT,
  match_json TEXT,
  dismissible INTEGER NOT NULL DEFAULT 1,
  issuer TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  signature_alg TEXT NOT NULL CHECK (signature_alg = 'ML-DSA-65'),
  signature_kid TEXT NOT NULL,
  signature_b64 TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  superseded_by TEXT
);
CREATE INDEX system_broadcasts_active ON system_broadcasts(revoked_at, expires_at, seq DESC);

CREATE TABLE broadcast_keys (
  kid TEXT PRIMARY KEY,
  public_key_json TEXT NOT NULL,
  private_key_json TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  retired_at INTEGER
);

-- OAuth for the hosted MCP endpoint

CREATE TABLE integration_oauth_intents (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('authorize', 'revoke')),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX integration_oauth_intents_account ON integration_oauth_intents(account_id, expires_at);
CREATE INDEX integration_oauth_intents_expiry ON integration_oauth_intents(expires_at);

CREATE TABLE integration_oauth_grants (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  wrap_public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  delegation TEXT NOT NULL DEFAULT 'scoped' CHECK (delegation IN ('scoped', 'review', 'trusted'))
);
CREATE INDEX integration_oauth_grants_account ON integration_oauth_grants(account_id, expires_at);
CREATE INDEX integration_oauth_grants_expiry ON integration_oauth_grants(expires_at);
CREATE INDEX integration_oauth_grants_revoked ON integration_oauth_grants(revoked_at);

CREATE TABLE integration_oauth_codes (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES integration_oauth_grants(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  sealed_wrap_key TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX integration_oauth_codes_grant ON integration_oauth_codes(grant_id);

CREATE TABLE integration_oauth_refresh (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES integration_oauth_grants(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  replacement_hash TEXT
);
CREATE INDEX integration_oauth_refresh_grant ON integration_oauth_refresh(grant_id);

CREATE TABLE integration_oauth_access (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES integration_oauth_grants(id) ON DELETE CASCADE,
  jti TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX integration_oauth_access_grant ON integration_oauth_access(grant_id);
CREATE INDEX integration_oauth_access_expiry ON integration_oauth_access(expires_at);

CREATE TABLE mcp_connections (
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES integration_oauth_grants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  public_key TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, grant_id)
);
CREATE INDEX mcp_connections_account ON mcp_connections(account_id, page_id);
CREATE INDEX mcp_connections_app ON mcp_connections(account_id, application_id);

-- Connections to other services, and groups they vouch for

CREATE TABLE oauth_custom_providers (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  authorize_url TEXT NOT NULL,
  token_url TEXT NOT NULL,
  revoke_url TEXT,
  client_id TEXT NOT NULL,
  client_secret TEXT,
  default_scopes TEXT NOT NULL DEFAULT '[]',
  allowed_hosts TEXT NOT NULL DEFAULT '[]',
  pkce INTEGER NOT NULL DEFAULT 1 CHECK (pkce IN (0, 1)),
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, slug)
);
CREATE INDEX oauth_custom_providers_account ON oauth_custom_providers(account_id);

CREATE TABLE outbound_oauth_states (
  hash TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('agent-held', 'host-brokered')),
  custody TEXT NOT NULL DEFAULT 'personal' CHECK (custody IN ('personal', 'page')),
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  agent_wrap_key TEXT,
  page_id TEXT REFERENCES tendrils(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '[]',
  actions TEXT NOT NULL DEFAULT '[]',
  verifier TEXT NOT NULL,
  return_to TEXT NOT NULL DEFAULT '/connections',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX outbound_oauth_states_expires ON outbound_oauth_states(expires_at);

-- No third-party token is ever stored in plain text.
CREATE TABLE outbound_connections (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL CHECK (tier IN ('agent-held', 'host-brokered')),
  custody TEXT NOT NULL DEFAULT 'personal' CHECK (custody IN ('personal', 'page')),
  page_id TEXT REFERENCES tendrils(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  actions TEXT NOT NULL DEFAULT '[]',
  -- Host-brokered: AES-256-GCM ciphertext under a key the client holds. NULL when agent-held.
  wrapped_tokens TEXT,
  -- Agent-held: an ML-KEM-768 envelope for the agent, wiped when it acknowledges. NULL when host-brokered.
  sealed_handoff TEXT,
  external_subject TEXT,
  external_label TEXT,
  webhook_secret_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  refresh_lease TEXT,
  refresh_lease_until INTEGER
);
CREATE INDEX outbound_connections_account ON outbound_connections(account_id, revoked_at);
CREATE INDEX outbound_connections_agent ON outbound_connections(agent_id, revoked_at);
CREATE INDEX outbound_connections_page ON outbound_connections(page_id, revoked_at);

CREATE TABLE outbound_page_grants (
  connection_id TEXT NOT NULL REFERENCES outbound_connections(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  custody TEXT NOT NULL DEFAULT 'personal' CHECK (custody IN ('personal', 'page')),
  actions TEXT NOT NULL DEFAULT '[]',
  granted_by TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, page_id)
);
CREATE INDEX outbound_page_grants_page ON outbound_page_grants(page_id);

CREATE TABLE identity_groups (
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  verified_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject, group_id),
  FOREIGN KEY (provider, subject) REFERENCES identities(provider, subject) ON DELETE CASCADE
);
CREATE INDEX identity_groups_account ON identity_groups(account_id, group_id);
CREATE INDEX identity_groups_group ON identity_groups(group_id, expires_at);

-- Index of admin-signed page group rules, for organization webhooks and departures.
CREATE TABLE page_group_rules (
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('reader', 'writer', 'admin')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, rule_id)
);
CREATE INDEX page_group_rules_group ON page_group_rules(group_id);

-- Homes and teams

CREATE TABLE home_tendrils (
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('account', 'org')),
  scope_id TEXT NOT NULL,
  tendril_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  set_by_account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL,
  -- The ML-KEM-768 key a private page's creator seals the page's `keyring:home` secret to, so Home opens
  -- the page on a new device with nobody else online.
  inbox_key TEXT CHECK (inbox_key IS NULL OR length(inbox_key) = 2368),
  PRIMARY KEY (scope_kind, scope_id)
);
CREATE INDEX home_tendrils_page ON home_tendrils(tendril_id);

-- The identity provider proves membership; the service operator delegates managing the Home.
CREATE TABLE org_home_managers (
  scope_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (scope_id, account_id)
);

-- A team lives independently of the account that created it. While `roster_revision` differs from what
-- the team Home's latest roster cut carries, the change is retried (server/src/team-roster.ts).
CREATE TABLE teams (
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
  updated_at INTEGER NOT NULL,
  roster_revision INTEGER NOT NULL DEFAULT 0 CHECK (roster_revision >= 0),
  roster_published_revision INTEGER NOT NULL DEFAULT 0 CHECK (roster_published_revision >= 0),
  roster_retry_at INTEGER,
  roster_retries INTEGER NOT NULL DEFAULT 0 CHECK (roster_retries >= 0)
);
CREATE INDEX idx_teams_slug ON teams(slug);
CREATE INDEX idx_teams_home ON teams(home_tendril_id);
CREATE INDEX teams_roster_retry ON teams(roster_retry_at) WHERE roster_retry_at IS NOT NULL;

CREATE TABLE team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'billing')),
  home_log_id TEXT,
  joined_at INTEGER NOT NULL,
  invited_by TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  expires_at INTEGER,
  PRIMARY KEY (team_id, account_id)
);
CREATE INDEX idx_team_members_account ON team_members(account_id);

CREATE TABLE team_routes (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  tendril_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'template')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, path)
);
CREATE INDEX idx_team_routes_tendril ON team_routes(tendril_id);

-- Explicit consent of the recipient, revocable links, and no way to probe which emails have an account.
CREATE TABLE team_invites (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'billing')),
  expected_email TEXT,
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_by TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  redeemed_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX idx_team_invites_team ON team_invites(team_id, created_at DESC);
CREATE INDEX idx_team_invites_email ON team_invites(expected_email) WHERE expected_email IS NOT NULL AND redeemed_at IS NULL AND revoked_at IS NULL;

-- A deleted team whose Home has not published its roster log's last, empty cut yet. Removed once it has.
CREATE TABLE team_roster_tombstones (
  team_id TEXT PRIMARY KEY,
  home_tendril_id TEXT NOT NULL,
  retry_at INTEGER NOT NULL,
  retries INTEGER NOT NULL DEFAULT 0 CHECK (retries >= 0)
);
CREATE INDEX team_roster_tombstones_retry ON team_roster_tombstones(retry_at);

CREATE TABLE official_templates (
  name TEXT PRIMARY KEY,
  tendril_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  log_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- The public keys of an account that agrees to help others recover their Home
-- (docs/design/HOME_KEYRING.md, trusted contacts).
CREATE TABLE guardian_keys (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL CHECK (length(public_key) = 3904),
  wrap_key TEXT NOT NULL CHECK (length(wrap_key) = 2368),
  updated_at INTEGER NOT NULL
);

-- A Home owner's invitation to a trusted contact and, once accepted, the contact. The Home's log, not
-- this table, decides who may answer a recovery request.
CREATE TABLE home_guardians (
  id TEXT PRIMARY KEY,
  owner_account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expected_email TEXT,
  label TEXT NOT NULL DEFAULT '',
  guardian_account TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  CHECK (guardian_account IS NULL OR guardian_account <> owner_account)
);
CREATE UNIQUE INDEX idx_home_guardians_pair ON home_guardians(owner_account, guardian_account) WHERE guardian_account IS NOT NULL;
CREATE INDEX idx_home_guardians_owner ON home_guardians(owner_account, created_at);
CREATE INDEX idx_home_guardians_guardian ON home_guardians(guardian_account) WHERE guardian_account IS NOT NULL;
CREATE INDEX idx_home_guardians_email ON home_guardians(expected_email) WHERE expected_email IS NOT NULL AND guardian_account IS NULL;

-- Limits and triggers

-- The three limits SQL enforces see the same grants as the application's checks, so an expiry needs no
-- job. The constants mirror the Pro and Team plans (premium-grants.public.test.ts guards it).
CREATE VIEW effective_account_limits AS
SELECT a.id AS account_id,
  CASE WHEN s.account_page_cap IS NULL OR a.plan = 'unlimited' THEN NULL ELSE
    MAX(COALESCE(a.page_cap, s.account_page_cap), COALESCE((
      SELECT MAX(CASE g.plan_id WHEN 'team' THEN 1000 ELSE 100 END)
      FROM premium_grants g WHERE g.account_id = a.id AND g.revoked_at IS NULL
        AND g.created_at <= unixepoch('subsec') * 1000 AND (g.expires_at IS NULL OR g.expires_at > unixepoch('subsec') * 1000)
        AND a.suspended_at IS NULL AND a.deleting_at IS NULL
    ), 0)) END AS page_cap,
  CASE WHEN s.account_resident_cap IS NULL OR a.plan = 'unlimited' THEN NULL ELSE
    MAX(COALESCE(a.resident_cap, s.account_resident_cap), COALESCE((
      SELECT MAX(CASE g.plan_id WHEN 'team' THEN 1000 ELSE 100 END)
      FROM premium_grants g WHERE g.account_id = a.id AND g.revoked_at IS NULL
        AND g.created_at <= unixepoch('subsec') * 1000 AND (g.expires_at IS NULL OR g.expires_at > unixepoch('subsec') * 1000)
        AND a.suspended_at IS NULL AND a.deleting_at IS NULL
    ), 0)) END AS resident_cap,
  CASE WHEN s.account_storage_cap IS NULL OR a.plan = 'unlimited' THEN NULL ELSE
    MAX(COALESCE(a.storage_cap, s.account_storage_cap), COALESCE((
      SELECT MAX(CASE g.plan_id WHEN 'team' THEN 107374182400 ELSE 21474836480 END)
      FROM premium_grants g WHERE g.account_id = a.id AND g.revoked_at IS NULL
        AND g.created_at <= unixepoch('subsec') * 1000 AND (g.expires_at IS NULL OR g.expires_at > unixepoch('subsec') * 1000)
        AND a.suspended_at IS NULL AND a.deleting_at IS NULL
    ), 0)) END AS storage_cap
FROM accounts a CROSS JOIN service_state s WHERE s.id = 1;

CREATE TRIGGER tendril_reservation_delete AFTER DELETE ON tendrils
BEGIN
  UPDATE service_state SET reserved = reserved - OLD.reserved WHERE id = 1;
  UPDATE accounts SET reserved = reserved - OLD.reserved WHERE id = OLD.owner_account;
END;

CREATE TRIGGER queue_suspended_account_pages
AFTER UPDATE OF suspended_at ON accounts
WHEN OLD.suspended_at IS NULL AND NEW.suspended_at IS NOT NULL
BEGIN
  INSERT INTO suspension_queue (tendril_id, action, queued_at)
  SELECT id, 'disable', NEW.suspended_at FROM tendrils WHERE owner_account = NEW.id
  ON CONFLICT(tendril_id) DO UPDATE SET action = 'disable', queued_at = excluded.queued_at;
END;

CREATE TRIGGER queue_restored_account_pages
AFTER UPDATE OF suspended_at ON accounts
WHEN OLD.suspended_at IS NOT NULL AND NEW.suspended_at IS NULL
BEGIN
  INSERT INTO suspension_queue (tendril_id, action, queued_at)
  SELECT id, 'restore', CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM tendrils WHERE owner_account = NEW.id AND state = 'active'
  ON CONFLICT(tendril_id) DO UPDATE SET action = 'restore', queued_at = excluded.queued_at;
END;

CREATE TRIGGER premium_grant_created AFTER INSERT ON premium_grants
BEGIN
  INSERT INTO audit_log(id, actor, action, subject, reason, created_at)
    VALUES ('premium:grant:' || NEW.id, NEW.created_by, 'premium:grant', NEW.account_id,
      json_object('grantId', NEW.id, 'plan', NEW.plan_id, 'expiresAt', NEW.expires_at, 'reason', NEW.reason), NEW.created_at);
END;

CREATE TRIGGER premium_grant_immutable BEFORE UPDATE ON premium_grants
WHEN OLD.id IS NOT NEW.id OR OLD.account_id IS NOT NEW.account_id
  OR OLD.plan_id IS NOT NEW.plan_id OR OLD.created_at IS NOT NEW.created_at
  OR OLD.expires_at IS NOT NEW.expires_at OR OLD.created_by IS NOT NEW.created_by
  OR OLD.reason IS NOT NEW.reason OR OLD.revoked_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'premium_grant_immutable');
END;

CREATE TRIGGER premium_grant_revoked AFTER UPDATE OF revoked_at ON premium_grants
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  INSERT INTO audit_log(id, actor, action, subject, reason, created_at)
    VALUES ('premium:revoke:' || NEW.id, NEW.revoked_by, 'premium:revoke', NEW.account_id,
      json_object('grantId', NEW.id, 'reason', NEW.revoke_reason), NEW.revoked_at);
END;

CREATE TRIGGER tendril_reservation AFTER UPDATE OF reserved, owner_account ON tendrils
BEGIN
  UPDATE service_state SET reserved = reserved + NEW.reserved - OLD.reserved
    WHERE id = 1 AND reserved + NEW.reserved - OLD.reserved BETWEEN 0 AND storage_cap;
  SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT, 'service_full') END;
  UPDATE accounts SET reserved = MAX(0, reserved - OLD.reserved) WHERE id = OLD.owner_account;
  UPDATE accounts SET reserved = reserved + NEW.reserved
    WHERE id = NEW.owner_account AND (
      (SELECT storage_cap FROM effective_account_limits WHERE account_id = NEW.owner_account) IS NULL
      OR (NEW.owner_account = OLD.owner_account AND NEW.reserved <= OLD.reserved)
      OR reserved + NEW.reserved <= (SELECT storage_cap FROM effective_account_limits WHERE account_id = NEW.owner_account));
  SELECT CASE WHEN NEW.owner_account IS NOT NULL AND changes() != 1 THEN RAISE(ABORT, 'account_full') END;
END;

CREATE TRIGGER account_tendril_cap_insert BEFORE INSERT ON tendrils
WHEN NEW.owner_account IS NOT NULL AND NEW.state = 'active'
BEGIN
  SELECT CASE WHEN (SELECT COUNT(*) FROM tendrils WHERE owner_account = NEW.owner_account AND state = 'active')
    >= (SELECT page_cap FROM effective_account_limits WHERE account_id = NEW.owner_account)
    THEN RAISE(ABORT, 'account_tendrils_full') END;
  SELECT CASE WHEN NEW.lifetime = 'resident'
    AND (SELECT COUNT(*) FROM tendrils WHERE owner_account = NEW.owner_account AND lifetime = 'resident' AND state = 'active')
      >= (SELECT resident_cap FROM effective_account_limits WHERE account_id = NEW.owner_account)
    THEN RAISE(ABORT, 'account_residents_full') END;
END;

CREATE TRIGGER account_tendril_cap_update BEFORE UPDATE OF owner_account, lifetime, state ON tendrils
WHEN NEW.owner_account IS NOT NULL AND NEW.state = 'active'
BEGIN
  SELECT CASE WHEN (OLD.owner_account IS NOT NEW.owner_account OR OLD.state != 'active')
    AND (SELECT COUNT(*) FROM tendrils WHERE owner_account = NEW.owner_account AND state = 'active' AND id != NEW.id)
      >= (SELECT page_cap FROM effective_account_limits WHERE account_id = NEW.owner_account)
    THEN RAISE(ABORT, 'account_tendrils_full') END;
  SELECT CASE WHEN NEW.lifetime = 'resident'
    AND (OLD.owner_account IS NOT NEW.owner_account OR OLD.lifetime != 'resident' OR OLD.state != 'active')
    AND (SELECT COUNT(*) FROM tendrils WHERE owner_account = NEW.owner_account AND lifetime = 'resident' AND state = 'active' AND id != NEW.id)
      >= (SELECT resident_cap FROM effective_account_limits WHERE account_id = NEW.owner_account)
    THEN RAISE(ABORT, 'account_residents_full') END;
END;

CREATE TRIGGER page_subdomain_mirror_insert AFTER INSERT ON page_subdomains BEGIN
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id) VALUES (NEW.tendril_id);
END;

CREATE TRIGGER page_subdomain_mirror_delete AFTER DELETE ON page_subdomains BEGIN
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id)
  SELECT id FROM tendrils WHERE id = OLD.tendril_id;
END;

CREATE TRIGGER page_subdomain_mirror_update AFTER UPDATE ON page_subdomains BEGIN
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id) VALUES (OLD.tendril_id);
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id) VALUES (NEW.tendril_id);
END;

-- A team keeps an owner even when two managers leave at once. Deleting the team removes the parent
-- first, so its cascade is exempt.
CREATE TRIGGER team_last_owner_delete
BEFORE DELETE ON team_members
WHEN OLD.role = 'owner' AND EXISTS (SELECT 1 FROM teams WHERE id = OLD.team_id)
 AND NOT EXISTS (SELECT 1 FROM team_members WHERE team_id = OLD.team_id
   AND account_id != OLD.account_id AND role = 'owner' AND expires_at IS NULL)
BEGIN
 SELECT RAISE(ABORT, 'last_team_owner');
END;

CREATE TRIGGER team_last_owner_update
BEFORE UPDATE OF role, expires_at ON team_members
WHEN OLD.role = 'owner' AND (NEW.role != 'owner' OR NEW.expires_at IS NOT NULL)
 AND NOT EXISTS (SELECT 1 FROM team_members WHERE team_id = OLD.team_id
   AND account_id != OLD.account_id AND role = 'owner' AND expires_at IS NULL)
BEGIN
 SELECT RAISE(ABORT, 'last_team_owner');
END;

CREATE TRIGGER agents_wrap_key_on_insert
BEFORE INSERT ON agents
WHEN length(NEW.wrap_key) != 2368
BEGIN
  SELECT RAISE(ABORT, 'invalid agents.wrap_key length');
END;

CREATE TRIGGER agents_wrap_key_on_update
BEFORE UPDATE OF wrap_key ON agents
WHEN NEW.wrap_key IS NOT OLD.wrap_key AND length(NEW.wrap_key) != 2368
BEGIN
  SELECT RAISE(ABORT, 'invalid agents.wrap_key length');
END;

-- A former owner's cached capabilities never cross a transfer of ownership.
CREATE TRIGGER invalidate_owner_summary AFTER UPDATE OF owner_account ON tendrils
WHEN OLD.owner_account IS NOT NEW.owner_account BEGIN
  UPDATE tendrils SET summary_json=NULL, summary_synced_at=NULL WHERE id=NEW.id;
END;

-- Creation starts paused: the operator opens it (scripts/open-creation.mjs).
INSERT INTO service_state (id, mode, reserved, storage_cap, account_page_cap, account_resident_cap, account_storage_cap)
  VALUES (1, 'creation_paused', 0, 10737418240, 20, 20, 1073741824);
