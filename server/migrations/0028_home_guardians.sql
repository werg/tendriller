-- Trusted contacts for a Personal Home (docs/design/HOME_KEYRING.md "Trusted contacts").
--
-- An account that agrees to help others is a guardian: its Home derives a guardian key from a
-- secret it keeps in its owner-only access group and publishes the public halves here (the
-- ML-DSA-65 key it signs recovery shares with, the ML-KEM-768 key shares are sealed to).
CREATE TABLE IF NOT EXISTS guardian_keys (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL CHECK (length(public_key) = 3904),
  wrap_key TEXT NOT NULL CHECK (length(wrap_key) = 2368),
  updated_at INTEGER NOT NULL
);

-- A Home owner's invitation to be a trusted contact, and once accepted, the contact. Invitations
-- follow team invites: a revocable link (only its hash is kept), optionally bound to an email, and
-- the invitee's explicit consent. Which Homes an account guards is the accepted rows naming it.
-- The Home's log, not this table, decides who may answer a recovery request.
CREATE TABLE IF NOT EXISTS home_guardians (
  id TEXT PRIMARY KEY,
  owner_account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expected_email TEXT,
  label TEXT NOT NULL DEFAULT '',
  guardian_account TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  CHECK (guardian_account IS NULL OR guardian_account <> owner_account)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_home_guardians_pair ON home_guardians(owner_account, guardian_account) WHERE guardian_account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_home_guardians_owner ON home_guardians(owner_account, created_at);
CREATE INDEX IF NOT EXISTS idx_home_guardians_guardian ON home_guardians(guardian_account) WHERE guardian_account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_home_guardians_email ON home_guardians(expected_email) WHERE expected_email IS NOT NULL AND guardian_account IS NULL;
