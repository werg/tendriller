-- Page lifecycle (issue #168): unlimited pages per account, an active-page limit, and
-- archived pages whose host data may be deleted while a small tombstone stays.
--
-- tendrils.state: 'active' | 'archived' | 'held'. An archived page with
-- host_data_deleted_at set has had its Durable Object log, envelopes, CAS and R2
-- publication files freed; an admitted peer re-seeds them on restore.
-- The existing account_tendril_cap_* triggers already count only state = 'active',
-- so page_cap / resident_cap are the active-page limits and archiving frees a slot.
-- Existing pages stay 'active' with their current activity times.

ALTER TABLE tendrils ADD COLUMN name TEXT;
ALTER TABLE tendrils ADD COLUMN slug TEXT;
ALTER TABLE tendrils ADD COLUMN application_id TEXT;
ALTER TABLE tendrils ADD COLUMN last_active_at INTEGER;
ALTER TABLE tendrils ADD COLUMN archived_at INTEGER;
ALTER TABLE tendrils ADD COLUMN archive_reason TEXT CHECK (archive_reason IS NULL OR archive_reason IN ('owner', 'agent', 'idle', 'headroom'));
ALTER TABLE tendrils ADD COLUMN host_data_deleted_at INTEGER;
ALTER TABLE tendrils ADD COLUMN restored_at INTEGER;
ALTER TABLE tendrils ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
-- Tombstone size: bytes the host held when the page was archived (R2 + DO SQLite).
ALTER TABLE tendrils ADD COLUMN host_bytes INTEGER NOT NULL DEFAULT 0 CHECK (host_bytes >= 0);

UPDATE tendrils SET last_active_at = COALESCE(claimed_at, created_at) WHERE last_active_at IS NULL;

CREATE INDEX tendrils_owner_lifecycle ON tendrils(owner_account, state, last_active_at);
CREATE INDEX tendrils_owner_archived ON tendrils(owner_account, archived_at) WHERE state = 'archived';

-- Account settings: auto-delete archived host data when over the storage quota (default on).
ALTER TABLE accounts ADD COLUMN auto_delete_archived INTEGER NOT NULL DEFAULT 1 CHECK (auto_delete_archived IN (0, 1));
-- The daily quota check processes accounts whose last check is older than a day.
ALTER TABLE accounts ADD COLUMN lifecycle_checked_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX accounts_lifecycle_checked ON accounts(lifecycle_checked_at);
