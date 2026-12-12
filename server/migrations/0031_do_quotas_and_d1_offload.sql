CREATE TABLE anonymous_creations (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, released INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX anonymous_creations_ts ON anonymous_creations(ts);
CREATE INDEX anonymous_creations_live ON anonymous_creations(id) WHERE released = 0;
-- Retain admission pressure from pages allocated before the gate moved to D1.
INSERT INTO anonymous_creations SELECT id, created_at, owner_account IS NOT NULL FROM tendrils
  WHERE owner_account IS NULL OR created_at > (unixepoch() - 172800) * 1000;

CREATE TABLE account_daily_do_usage (
  account_id TEXT NOT NULL, day_utc TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0, rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  PRIMARY KEY(account_id, day_utc)
);
CREATE INDEX account_daily_do_usage_day ON account_daily_do_usage(day_utc);

-- lifetime is already the authoritative slot-accounting column.
ALTER TABLE tendrils ADD COLUMN subdomain TEXT;
ALTER TABLE tendrils ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tendrils ADD COLUMN log_id TEXT;
ALTER TABLE tendrils ADD COLUMN encrypted_release INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tendrils ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tendrils ADD COLUMN open_writers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tendrils ADD COLUMN theme_color TEXT;
ALTER TABLE tendrils ADD COLUMN icon TEXT;
ALTER TABLE tendrils ADD COLUMN primary_agent_id TEXT;
ALTER TABLE tendrils ADD COLUMN last_activity_ts INTEGER;
ALTER TABLE tendrils ADD COLUMN last_activity_summary TEXT;
ALTER TABLE tendrils ADD COLUMN summary_json TEXT;
ALTER TABLE tendrils ADD COLUMN summary_synced_at INTEGER;
-- A former owner's cached capabilities must never cross an ownership transfer.
CREATE TRIGGER invalidate_owner_summary AFTER UPDATE OF owner_account ON tendrils
WHEN OLD.owner_account IS NOT NEW.owner_account BEGIN
  UPDATE tendrils SET summary_json=NULL, summary_synced_at=NULL WHERE id=NEW.id;
END;
