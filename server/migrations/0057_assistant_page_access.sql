-- Which of the account's pages a connected assistant may use without being connected to each one
-- (assistant-access.ts). `picked`: the pages its owner connects it to; `all`: every page of theirs.
-- What people connected before this stays as they left it. Whatever the choice, a page an assistant
-- made is open to every assistant of its owner's account.
ALTER TABLE integration_oauth_grants ADD COLUMN page_access TEXT NOT NULL DEFAULT 'picked' CHECK (page_access IN ('all', 'picked'));
-- When it was given more pages, and what Home had let it in on: Home has yet to look while `let_in_at` is not after `access_at`.
ALTER TABLE integration_oauth_grants ADD COLUMN access_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE integration_oauth_grants ADD COLUMN let_in_at INTEGER;

ALTER TABLE tendrils ADD COLUMN made_by_assistant INTEGER NOT NULL DEFAULT 0 CHECK (made_by_assistant IN (0, 1));

-- 1: the owner connected the assistant to this page. 0: it came with the choice above.
ALTER TABLE mcp_connections ADD COLUMN picked INTEGER NOT NULL DEFAULT 1 CHECK (picked IN (0, 1));

-- Pages the owner took an assistant off: it stays off, whatever it may use otherwise.
CREATE TABLE mcp_page_opt_outs (
  page_id TEXT NOT NULL REFERENCES tendrils(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES integration_oauth_grants(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, grant_id)
) WITHOUT ROWID;

-- The next owner of a page chooses for their own assistants.
CREATE TRIGGER reset_made_by_assistant AFTER UPDATE OF owner_account ON tendrils
WHEN OLD.owner_account IS NOT NULL AND OLD.owner_account IS NOT NEW.owner_account AND NEW.made_by_assistant = 1 BEGIN
  UPDATE tendrils SET made_by_assistant = 0 WHERE id = NEW.id;
END;
