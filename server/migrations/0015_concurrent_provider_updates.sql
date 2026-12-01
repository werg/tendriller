ALTER TABLE subscriptions ADD COLUMN provider_event_at INTEGER;
ALTER TABLE subscriptions ADD COLUMN provider_event_id TEXT;
ALTER TABLE outbound_connections ADD COLUMN refresh_lease TEXT;
ALTER TABLE outbound_connections ADD COLUMN refresh_lease_until INTEGER;
