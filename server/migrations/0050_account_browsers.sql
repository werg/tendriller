-- The browsers an account signed in with. `browser_id` is random and only for this account: it stays the
-- same when the browser signs in again, so a person who removes a device can end that browser's sign-ins
-- everywhere (`ended_at`) and find what it holds on their pages (accounts/browsers.ts).
CREATE TABLE account_browsers (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  browser_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY (account_id, browser_id)
) WITHOUT ROWID;
ALTER TABLE sessions ADD COLUMN browser_id TEXT;
ALTER TABLE page_codes ADD COLUMN browser_id TEXT;
UPDATE sessions SET browser_id = lower(hex(randomblob(16)));
INSERT INTO account_browsers (account_id, browser_id, seen_at) SELECT account_id, browser_id, created_at FROM sessions;
