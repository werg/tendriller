-- What an assistant that nobody registered here calls itself (accounts/oauth-open-clients.ts). NULL: a registered client.
ALTER TABLE integration_oauth_grants ADD COLUMN client_name TEXT CHECK (client_name IS NULL OR length(client_name) BETWEEN 1 AND 253);
