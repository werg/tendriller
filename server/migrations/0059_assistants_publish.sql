-- 1: its owner was told that an assistant that may change a page may publish it too (accounts/oauth-authorization.ts).
-- 0: connected before that was so, or it only reads. It publishes nothing until they allow it at /oauth/connections.
ALTER TABLE integration_oauth_grants ADD COLUMN may_publish INTEGER NOT NULL DEFAULT 0 CHECK (may_publish IN (0, 1));
