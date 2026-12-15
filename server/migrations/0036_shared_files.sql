-- The host's one copy of each publication file (server/src/shared-files.ts): R2 holds it once under
-- `shared/files/v1/<sha256>` however many pages publish it, and each page that refers to it has a
-- row here beside its own `stored_files` row. D1 orders a page taking a reference against the last
-- page letting go, so no page takes bytes that are being deleted.
CREATE TABLE shared_files (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  risk_score INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('writing', 'ready', 'deleting')),
  created_at INTEGER NOT NULL
);
CREATE TABLE shared_file_refs (
  hash TEXT NOT NULL,
  page_id TEXT NOT NULL,
  PRIMARY KEY (hash, page_id)
);
CREATE INDEX shared_file_refs_page ON shared_file_refs(page_id);
