-- The name a person appears under on pages (docs/MEMBERSHIP.md "Names").
--
-- `accounts.display_name` is the name the person confirmed last, anywhere (a page's name line,
-- Home settings, `tendril admission name`): every device of the account carries it into the pages
-- it joins. NULL until they confirm one. `identities.profile_name` is the provider profile's name
-- (GitHub's `name`, Google's `name`), which pre-fills the name line before they confirm.
ALTER TABLE accounts ADD COLUMN display_name TEXT;
ALTER TABLE identities ADD COLUMN profile_name TEXT;
