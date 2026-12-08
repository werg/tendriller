-- A Personal Home's inbox key: the ML-KEM-768 public key whose private key Home keeps in its
-- owner-only access group. A private page's creator seals the page's `keyring:home` secret to it, so
-- Home can open the page on a new device of the account with nobody else online.
ALTER TABLE home_tendrils ADD COLUMN inbox_key TEXT CHECK (inbox_key IS NULL OR length(inbox_key) = 2368);
