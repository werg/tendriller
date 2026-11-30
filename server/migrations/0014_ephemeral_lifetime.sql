-- Ephemeral pages (24h tryout forks) are a page lifetime, not a separate field.
--
-- tendrils.lifetime keeps its slot-accounting values ('ad_hoc' | 'resident'); an ephemeral
-- page is an 'ad_hoc' row with tendrils.expires_at set. `listedPage` reports it as lifetime
-- 'ephemeral'. The page object deletes itself at expires_at, archived or not. Keeping the page
-- (the lifecycle `keep` action) clears expires_at in place: it keeps the active slot the page
-- already holds. Pinning an ephemeral page keeps it.
--
-- application_id is recorded when a page is allocated (not only when it is archived), so an
-- allocation retried after a lost reply finds its page by (owner, application id) directly.

ALTER TABLE tendrils ADD COLUMN expires_at INTEGER;
CREATE INDEX tendrils_owner_application ON tendrils(owner_account, application_id);
