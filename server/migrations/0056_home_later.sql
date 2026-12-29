-- How the account's Home opens on a new device, chosen before Home was made: the page they came for
-- opened first, and Home finishes its setup with this choice the next time it opens (accounts/access.ts).
ALTER TABLE accounts ADD COLUMN home_later TEXT CHECK (home_later IN ('hosted'));
