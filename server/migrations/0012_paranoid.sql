-- Paranoid mode (docs/design/PARANOID_MODE.md).
--
-- accounts.default_paranoid: the account default for new pages. The host refuses a new page's
-- genesis (create, first publish, claim) that is not paranoid while it is on.
-- tendrils.paranoid: the page's mode as its blind replica of public `$admission` last saw it,
-- mirrored for the dashboard (NULL: not known yet, e.g. before the genesis).
-- page_participants: pages an account takes part in without owning them (attested
-- memberships, invite redemptions, guest links), mirrored from each page object, for the
-- dashboard's "Shared with you" list.

ALTER TABLE accounts ADD COLUMN default_paranoid INTEGER NOT NULL DEFAULT 0 CHECK (default_paranoid IN (0, 1));
ALTER TABLE tendrils ADD COLUMN paranoid INTEGER CHECK (paranoid IS NULL OR paranoid IN (0, 1));

CREATE TABLE page_participants (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, page_id)
);
CREATE INDEX page_participants_page ON page_participants(page_id);
