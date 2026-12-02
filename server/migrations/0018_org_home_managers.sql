-- The identity provider proves membership. The service operator delegates Home management separately.
CREATE TABLE org_home_managers (
  scope_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (scope_id, account_id)
);
