-- Which accounts take part in a page through an organization or team they were verified in: one row
-- per page, account and group, written with the authority change that causes it (groups/org-members.ts).
-- What each gives is a level: 0 nothing, 1 read, 2 write, 3 administer. `with_group` is the account's
-- level by this group, `without_groups` its level by grants that name it otherwise, `signed_in` what
-- anyone the host lets in holds, which counts for an account `invited` in person or on the page's team.
-- `ends_at` is when the membership runs out unless a sign-in renews it; `left_at` is when GitHub said
-- the account is no longer a member.
CREATE TABLE page_org_members (
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL,
  with_group INTEGER NOT NULL,
  without_groups INTEGER NOT NULL,
  signed_in INTEGER NOT NULL,
  invited INTEGER NOT NULL DEFAULT 0 CHECK (invited IN (0, 1)),
  ends_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY (page_id, account_id, group_id)
);
CREATE INDEX page_org_members_ends ON page_org_members(page_id, ends_at);
CREATE INDEX page_org_members_account ON page_org_members(account_id, group_id);
-- The provider's own id of the organization or team, which a rename keeps, and when the account left it.
ALTER TABLE identity_groups ADD COLUMN provider_id TEXT;
ALTER TABLE identity_groups ADD COLUMN left_at INTEGER;
