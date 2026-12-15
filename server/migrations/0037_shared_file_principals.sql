-- Who may take the host's copy of a publication file without sending its bytes
-- (server/src/shared-files.ts): a reference records the principal that sent or took the file for
-- the page (`acct:<account>`, or `agent:<agent>` for an agent no account has claimed), and a file
-- a page published openly is public. Anyone else sends the bytes, so a probe never tells a page
-- whether another account's private page holds a file.
ALTER TABLE shared_files ADD COLUMN public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1));
ALTER TABLE shared_file_refs ADD COLUMN principal TEXT;
CREATE INDEX shared_file_refs_principal ON shared_file_refs(hash, principal);
