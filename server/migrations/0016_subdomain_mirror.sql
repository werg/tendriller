-- A committed binding change carries its mirror repair across Worker restarts.
CREATE TABLE subdomain_mirror_queue (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  last_attempt INTEGER NOT NULL DEFAULT 0,
  tendril_id TEXT NOT NULL UNIQUE REFERENCES tendrils(id) ON DELETE CASCADE
);

CREATE TRIGGER page_subdomain_mirror_insert AFTER INSERT ON page_subdomains BEGIN
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id) VALUES (NEW.tendril_id);
END;

CREATE TRIGGER page_subdomain_mirror_delete AFTER DELETE ON page_subdomains BEGIN
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id)
  SELECT id FROM tendrils WHERE id = OLD.tendril_id;
END;

CREATE TRIGGER page_subdomain_mirror_update AFTER UPDATE ON page_subdomains BEGIN
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id) VALUES (OLD.tendril_id);
  INSERT OR REPLACE INTO subdomain_mirror_queue (tendril_id) VALUES (NEW.tendril_id);
END;

-- A failed clear in an older deployment leaves no binding row. Check existing
-- active pages once so their mirrors also converge after migration.
INSERT INTO subdomain_mirror_queue (tendril_id)
SELECT id FROM tendrils WHERE state = 'active' AND owner_account IS NOT NULL;
CREATE INDEX subdomain_mirror_schedule ON subdomain_mirror_queue (last_attempt, revision);
