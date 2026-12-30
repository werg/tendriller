-- A connection that may change a page may publish it, and the scope that named this apart is gone. One made before the
-- sign-in screen said so, or that holds the scope, connects again.
UPDATE integration_oauth_grants SET revoked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
  WHERE revoked_at IS NULL AND (' ' || scope || ' ' LIKE '% pages:publish %'
    OR may_publish = 0 AND ' ' || scope || ' ' LIKE '% applications:write %');
ALTER TABLE integration_oauth_grants DROP COLUMN may_publish;
