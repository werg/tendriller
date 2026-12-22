-- Until when a page has an assistant waiting to hear of messages (server/src/mcp-events.ts): the
-- Worker that commits to a page log tells the page's object of a write while this is in the future.
ALTER TABLE tendrils ADD COLUMN event_watch_until INTEGER;
