-- Cloudflare TURN credentials the host issued (server/src/realtime.ts) and the usage reconciler's
-- watermark (server/src/billing/turn-usage.ts). Every credential is minted with a random
-- `customIdentifier`; Cloudflare's TURN analytics report egress per identifier, and the
-- reconciler charges it to the account that owned the page when the credential was issued.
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
