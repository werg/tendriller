-- Who had an address last: one row for a page name, a verified custom domain or a page's own ID
-- once it is given up, written by the statement that gives it up, whichever that is (cleared,
-- renamed, moved, the page or its account deleted). For a year the address goes back only to that
-- account or page (server/src/released-names.ts), and the row is read only when somebody chooses
-- a name. A name bound again keeps its row, which the next release replaces.
CREATE TABLE released_names (
  name TEXT PRIMARY KEY,
  account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  page_id TEXT NOT NULL,
  released_at INTEGER NOT NULL
);
CREATE INDEX released_names_account ON released_names(account_id);

-- The account is looked up: when its deletion is what gives the name up, it is gone already.
CREATE TRIGGER page_subdomain_released AFTER DELETE ON page_subdomains BEGIN
  INSERT OR REPLACE INTO released_names (name, account_id, page_id, released_at)
  VALUES (OLD.subdomain, (SELECT id FROM accounts WHERE id = OLD.account_id), OLD.tendril_id, unixepoch() * 1000);
END;

CREATE TRIGGER page_subdomain_renamed AFTER UPDATE OF subdomain ON page_subdomains WHEN OLD.subdomain != NEW.subdomain BEGIN
  INSERT OR REPLACE INTO released_names (name, account_id, page_id, released_at)
  VALUES (OLD.subdomain, OLD.account_id, OLD.tendril_id, unixepoch() * 1000);
END;

-- A name moved onto a page that has one replaces that row, which fires no delete trigger.
CREATE TRIGGER page_subdomain_replaced BEFORE UPDATE OF tendril_id ON page_subdomains WHEN OLD.tendril_id != NEW.tendril_id BEGIN
  INSERT OR REPLACE INTO released_names (name, account_id, page_id, released_at)
  SELECT subdomain, account_id, tendril_id, unixepoch() * 1000 FROM page_subdomains
  WHERE tendril_id = NEW.tendril_id AND subdomain != NEW.subdomain;
END;

-- A domain nobody proved to be theirs never served a page, so it stays free.
CREATE TRIGGER custom_domain_released AFTER DELETE ON custom_domains WHEN OLD.verified_at IS NOT NULL BEGIN
  INSERT OR REPLACE INTO released_names (name, account_id, page_id, released_at)
  VALUES (OLD.hostname, (SELECT id FROM accounts WHERE id = OLD.account_id), OLD.tendril_id, unixepoch() * 1000);
END;

-- A page's ID is an address too, and a chosen name can be spelled like one.
CREATE TRIGGER page_id_released AFTER DELETE ON tendrils BEGIN
  INSERT OR REPLACE INTO released_names (name, account_id, page_id, released_at)
  VALUES (OLD.id, (SELECT id FROM accounts WHERE id = OLD.owner_account), OLD.id, unixepoch() * 1000);
END;

-- A page that passes to another owner takes its names along.
CREATE TRIGGER page_names_follow_owner AFTER UPDATE OF owner_account ON tendrils
WHEN OLD.owner_account IS NOT NULL AND NEW.owner_account IS NOT NULL AND OLD.owner_account != NEW.owner_account BEGIN
  UPDATE page_subdomains SET account_id = NEW.owner_account WHERE tendril_id = NEW.id AND account_id = OLD.owner_account;
  UPDATE custom_domains SET account_id = NEW.owner_account WHERE tendril_id = NEW.id AND account_id = OLD.owner_account;
END;
