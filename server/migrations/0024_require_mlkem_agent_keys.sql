-- Historical keys remain readable. Registrations and key changes must use ML-KEM-768.
DROP TRIGGER agents_wrap_key_on_insert;
DROP TRIGGER agents_wrap_key_on_update;

CREATE TRIGGER agents_wrap_key_on_insert
BEFORE INSERT ON agents
WHEN length(NEW.wrap_key) != 2368
BEGIN
  SELECT RAISE(ABORT, 'invalid agents.wrap_key length');
END;

CREATE TRIGGER agents_wrap_key_on_update
BEFORE UPDATE OF wrap_key ON agents
WHEN NEW.wrap_key IS NOT OLD.wrap_key AND length(NEW.wrap_key) != 2368
BEGIN
  SELECT RAISE(ABORT, 'invalid agents.wrap_key length');
END;
