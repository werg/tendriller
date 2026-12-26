-- Plan recut & storage/custom-domain enforcement gaps:
-- 1. Track Chronolog R2 log bytes per page (`tendrils.log_bytes`) in the same account/service storage
--    reservation accounting as published files (`tendrils.reserved`).
-- 2. Add per-account custom domain cap (`accounts.custom_domain_cap`) for Pro (3), Team (25), Unlimited (NULL).
-- 3. Align `service_state.account_storage_cap` (1 GB -> 2 GB on hosted default, leaving NULL/custom untouched)
--    and `effective_account_limits` SQL view constants with the recut Pro (25 GB) and Team (150 GB) plans.

ALTER TABLE accounts ADD COLUMN custom_domain_cap INTEGER CHECK (custom_domain_cap IS NULL OR custom_domain_cap >= 0);

ALTER TABLE tendrils ADD COLUMN log_bytes INTEGER NOT NULL DEFAULT 0 CHECK (log_bytes >= 0);

-- Bump the default hosted Free account storage cap from 1 GB to 2 GB (preserving NULL unlimited self-hosted caps
-- and any explicit operator customization).
UPDATE service_state SET account_storage_cap = 2147483648
WHERE id = 1 AND account_storage_cap = 1073741824;

-- Recreate effective_account_limits with Pro = 25 GB (26843545600) and Team = 150 GB (161061273600).
DROP VIEW IF EXISTS effective_account_limits;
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
      SELECT MAX(CASE g.plan_id WHEN 'team' THEN 161061273600 ELSE 26843545600 END)
      FROM premium_grants g WHERE g.account_id = a.id AND g.revoked_at IS NULL
        AND g.created_at <= unixepoch('subsec') * 1000 AND (g.expires_at IS NULL OR g.expires_at > unixepoch('subsec') * 1000)
        AND a.suspended_at IS NULL AND a.deleting_at IS NULL
    ), 0)) END AS storage_cap
FROM accounts a CROSS JOIN service_state s WHERE s.id = 1;

-- Recreate storage reservation triggers so both published files (`reserved`) and Chronolog log storage (`log_bytes`)
-- are accounted for atomically in `accounts.reserved` and `service_state.reserved`.
DROP TRIGGER IF EXISTS tendril_reservation_delete;
CREATE TRIGGER tendril_reservation_delete AFTER DELETE ON tendrils
BEGIN
  UPDATE service_state SET reserved = MAX(0, reserved - (OLD.reserved + OLD.log_bytes)) WHERE id = 1;
  UPDATE accounts SET reserved = MAX(0, reserved - (OLD.reserved + OLD.log_bytes)) WHERE id = OLD.owner_account;
END;

DROP TRIGGER IF EXISTS tendril_reservation;
CREATE TRIGGER tendril_reservation AFTER UPDATE OF reserved, log_bytes, owner_account ON tendrils
BEGIN
  UPDATE service_state SET reserved = reserved + (NEW.reserved + NEW.log_bytes) - (OLD.reserved + OLD.log_bytes)
    WHERE id = 1 AND reserved + (NEW.reserved + NEW.log_bytes) - (OLD.reserved + OLD.log_bytes) BETWEEN 0 AND storage_cap;
  SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT, 'service_full') END;
  UPDATE accounts SET reserved = MAX(0, reserved - (OLD.reserved + OLD.log_bytes)) WHERE id = OLD.owner_account;
  UPDATE accounts SET reserved = reserved + (NEW.reserved + NEW.log_bytes)
    WHERE id = NEW.owner_account AND (
      (SELECT storage_cap FROM effective_account_limits WHERE account_id = NEW.owner_account) IS NULL
      OR (NEW.owner_account = OLD.owner_account AND (NEW.reserved + NEW.log_bytes) <= (OLD.reserved + OLD.log_bytes))
      OR reserved + (NEW.reserved + NEW.log_bytes) <= (SELECT storage_cap FROM effective_account_limits WHERE account_id = NEW.owner_account));
  SELECT CASE WHEN NEW.owner_account IS NOT NULL AND changes() != 1 THEN RAISE(ABORT, 'account_full') END;
END;

-- Missing D1 cleanup indexes (eliminate full-table scans on daily sign-in/OAuth/ephemeral sweeps).
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at ON oauth_states(expires_at);
CREATE INDEX IF NOT EXISTS idx_page_codes_expires_at ON page_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_integration_oauth_codes_expires_at ON integration_oauth_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_tendrils_expires_at ON tendrils(expires_at) WHERE expires_at IS NOT NULL;
