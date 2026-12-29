-- What keeps a connected assistant off a page (assistant-access.ts).

-- The owner took an assistant off the page. A grant lasts one consent and goes when it ends, so the
-- removal names the account and the client (`client_key`): an operator-registered or document client
-- by its id, a self-registered one by where it returns to and what it calls itself.
CREATE TABLE mcp_page_removals (
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, account_id, client_key)
) WITHOUT ROWID;
INSERT OR IGNORE INTO mcp_page_removals(page_id, account_id, client_key, created_at)
  SELECT o.page_id, g.account_id,
    CASE WHEN g.client_callback IS NULL THEN g.client_id ELSE 'self ' || g.client_callback || ' ' || g.client_name END,
    o.created_at
  FROM mcp_page_opt_outs o JOIN integration_oauth_grants g ON g.id = o.grant_id;

-- The owner turned the host's key off for this page: no assistant comes to it on its own.
ALTER TABLE tendrils ADD COLUMN central_off INTEGER NOT NULL DEFAULT 0 CHECK (central_off IN (0, 1));

-- A page that was ever a Home still holds what Home held, such as the links to its owner's other
-- pages: it is never open to assistants as a whole. A page that becomes a Home loses the assistants
-- it had.
ALTER TABLE tendrils ADD COLUMN was_home INTEGER NOT NULL DEFAULT 0 CHECK (was_home IN (0, 1));
UPDATE tendrils SET was_home = 1 WHERE id IN (
  SELECT tendril_id FROM home_tendrils
  UNION SELECT home_tendril_id FROM teams WHERE home_tendril_id IS NOT NULL);

CREATE TRIGGER home_page_set AFTER INSERT ON home_tendrils BEGIN
  UPDATE tendrils SET was_home = 1 WHERE id = NEW.tendril_id;
  DELETE FROM mcp_connections WHERE page_id = NEW.tendril_id;
END;
CREATE TRIGGER home_page_moved AFTER UPDATE OF tendril_id ON home_tendrils WHEN NEW.tendril_id IS NOT OLD.tendril_id BEGIN
  UPDATE tendrils SET was_home = 1 WHERE id = NEW.tendril_id;
  DELETE FROM mcp_connections WHERE page_id = NEW.tendril_id;
END;
CREATE TRIGGER team_home_set AFTER INSERT ON teams WHEN NEW.home_tendril_id IS NOT NULL BEGIN
  UPDATE tendrils SET was_home = 1 WHERE id = NEW.home_tendril_id;
END;
CREATE TRIGGER team_home_moved AFTER UPDATE OF home_tendril_id ON teams WHEN NEW.home_tendril_id IS NOT NULL BEGIN
  UPDATE tendrils SET was_home = 1 WHERE id = NEW.home_tendril_id;
END;
