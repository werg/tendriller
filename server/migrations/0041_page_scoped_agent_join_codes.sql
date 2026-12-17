-- Allow one-time agent join codes to target a specific page so redemption grants that page atomically.
ALTER TABLE agent_join_codes ADD COLUMN page_id TEXT REFERENCES tendrils(id) ON DELETE CASCADE;
ALTER TABLE agent_join_codes ADD COLUMN sponsored INTEGER NOT NULL DEFAULT 0 CHECK (sponsored IN (0, 1));
CREATE INDEX agent_join_codes_page ON agent_join_codes(page_id) WHERE page_id IS NOT NULL;
