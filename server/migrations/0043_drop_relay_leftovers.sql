-- Leftovers of storage revisions the server no longer reads or writes: the host relay's
-- per-account caps and leases (the relay is gone; pages relay nothing through the host), the
-- pre-claim intent table (claims go through the page object) and the control mirror revision
-- (the page log is the control state). Nothing in the Worker, the session, the CLI or
-- tendriller-contrib refers to them.
DROP INDEX IF EXISTS active_relay_leases_account;
DROP TABLE IF EXISTS active_relay_leases;
DROP TABLE IF EXISTS claim_intents;
ALTER TABLE accounts DROP COLUMN relay_ms_cap;
ALTER TABLE accounts DROP COLUMN relay_concurrent_cap;
ALTER TABLE tendrils DROP COLUMN control_mirror_revision;
