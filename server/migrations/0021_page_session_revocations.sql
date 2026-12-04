-- Commit withdrawal with directory membership; deliver it to page objects on
-- the fast path or on their next authenticated request.
CREATE TABLE page_session_revocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  UNIQUE (page_id, account_id)
);
