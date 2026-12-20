-- The host relay's usage counters: nothing has written or read them since the relay was removed.
ALTER TABLE usage_periods DROP COLUMN relay_ms;
ALTER TABLE usage_periods DROP COLUMN relay_bytes;
