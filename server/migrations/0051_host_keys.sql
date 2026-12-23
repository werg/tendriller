-- Whether the host may keep keys to the account's Home and private pages (host-keys.ts): kept,
-- leaving (Home is taking them away) or none.
ALTER TABLE accounts ADD COLUMN host_keys TEXT NOT NULL DEFAULT 'kept' CHECK (host_keys IN ('kept', 'leaving', 'none'));
-- While leaving: the inbox key pages were sealed to and the host could read, so Home knows which of
-- its keys to replace.
ALTER TABLE home_tendrils ADD COLUMN earlier_inbox_key TEXT;
