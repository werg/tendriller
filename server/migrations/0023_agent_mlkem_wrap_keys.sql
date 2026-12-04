-- Keep the agents table and its foreign-key relationships in place. Earlier
-- installations constrain wrap_key to X25519 or X-Wing. Copy those public keys
-- intact while permitting new ML-KEM-768 registrations.
ALTER TABLE agents ADD COLUMN wrap_key_next TEXT NOT NULL DEFAULT '';
UPDATE agents SET wrap_key_next = wrap_key;
ALTER TABLE agents DROP COLUMN wrap_key;
ALTER TABLE agents RENAME COLUMN wrap_key_next TO wrap_key;

CREATE TRIGGER agents_wrap_key_on_insert
BEFORE INSERT ON agents
WHEN length(NEW.wrap_key) NOT IN (64, 2368, 2432)
BEGIN
  SELECT RAISE(ABORT, 'invalid agents.wrap_key length');
END;

CREATE TRIGGER agents_wrap_key_on_update
BEFORE UPDATE OF wrap_key ON agents
WHEN length(NEW.wrap_key) NOT IN (64, 2368, 2432)
BEGIN
  SELECT RAISE(ABORT, 'invalid agents.wrap_key length');
END;
