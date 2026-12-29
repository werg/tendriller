-- Assistants that registered themselves (accounts/oauth-registration.ts). `used_at`: when somebody last
-- signed in with it or it renewed a sign-in (to the day); NULL: nobody has yet. It holds nothing about people.
CREATE TABLE integration_oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 253),
  redirect_uris TEXT NOT NULL,
  auth_method TEXT NOT NULL CHECK (auth_method IN ('none', 'client_secret_basic', 'client_secret_post')),
  secret_hash TEXT CHECK ((auth_method = 'none') = (secret_hash IS NULL)),
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX integration_oauth_clients_use ON integration_oauth_clients(used_at, created_at);
CREATE INDEX integration_oauth_grants_client ON integration_oauth_grants(client_id);
-- Where such an assistant's sign-in returned to: a host, or 'app' for a program on the person's own computer.
ALTER TABLE integration_oauth_grants ADD COLUMN client_callback TEXT CHECK (client_callback IS NULL OR length(client_callback) BETWEEN 1 AND 260);
